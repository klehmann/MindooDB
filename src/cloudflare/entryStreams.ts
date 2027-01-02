/**
 * Moving entries between clients and a database object without holding whole
 * requests or answers in memory.
 *
 * An isolate has 128 MB, and a phone may need a minute for one photo. Held
 * completely, the bodies of some twenty simultaneous transfers would fill it.
 * So the Worker reads only the header of an upload (it names the database) and
 * passes the rest on; the database object takes the entries from the stream
 * one by one, and loads the entries of an answer part by part while the client
 * takes them in. Both directions share one budget.
 */

import { BINARY_ENTRIES_CONTENT_TYPE } from "../core/appendonlystores/network/binaryEntryFraming";

/** Entry bytes all transfers of a database object may hold together. */
export const TRANSFER_BUDGET_BYTES = 24 * 1024 * 1024;
/** Uploaded attachment entries are stored in batches of about this size. */
export const UPLOAD_PART_BYTES = 1024 * 1024;
/** Answers are loaded in parts of about this size, and of at most so many entries. */
export const DOWNLOAD_PART_BYTES = 512 * 1024;
export const DOWNLOAD_PART_ENTRIES = 200;
/** The header of an upload holds its format and the database id. */
const MAX_HEADER_BYTES = 64 * 1024;
/** How long a client that neither sends nor takes in anything keeps its share of the budget. */
export const STALL_TIMEOUT_MS = 30_000;

/** The body is not a complete binary entry message (400), stopped arriving (408), or is too large (413). */
export class UploadBodyError extends Error {
  constructor(readonly status: 400 | 408 | 413, message: string) {
    super(message);
    this.name = "UploadBodyError";
  }
}

export function isBinaryEntriesRequest(request: Request): boolean {
  const type = (request.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  return type === BINARY_ENTRIES_CONTENT_TYPE;
}

/** Declared body size, or null when the client sent none. */
export function contentLength(request: Request): number | null {
  const value = request.headers.get("content-length");
  return value !== null && /^\d+$/.test(value) ? Number(value) : null;
}

/** Reads exact numbers of bytes from a stream. */
export class ByteReader {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private chunk: Uint8Array = new Uint8Array(0);
  private received = 0;

  constructor(
    stream: ReadableStream<Uint8Array>,
    private readonly limitBytes: number | null,
    private readonly stallTimeoutMs = STALL_TIMEOUT_MS,
  ) {
    this.reader = stream.getReader();
  }

  private async read(): Promise<ReadableStreamReadResult<Uint8Array>> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stalled = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new UploadBodyError(408, "Request body stopped arriving")),
        this.stallTimeoutMs,
      );
    });
    try {
      return await Promise.race([this.reader.read(), stalled]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Load the next piece if none is left; false at the end of the stream. */
  private async fill(): Promise<boolean> {
    while (this.chunk.byteLength === 0) {
      const { value, done } = await this.read();
      if (done) return false;
      this.received += value.byteLength;
      if (this.limitBytes !== null && this.received > this.limitBytes) {
        throw new UploadBodyError(413, "Request body too large");
      }
      this.chunk = value;
    }
    return true;
  }

  async atEnd(): Promise<boolean> {
    return !(await this.fill());
  }

  async exactly(length: number): Promise<Uint8Array> {
    // Before memory is set aside for a length somebody only claims.
    if (this.limitBytes !== null && length > this.limitBytes) {
      throw new UploadBodyError(413, "Request body too large");
    }
    const out = new Uint8Array(length);
    let offset = 0;
    while (offset < length) {
      if (!(await this.fill())) throw new UploadBodyError(400, "Truncated binary entry message");
      const part = this.chunk.subarray(0, length - offset);
      out.set(part, offset);
      offset += part.byteLength;
      this.chunk = this.chunk.subarray(part.byteLength);
    }
    return out;
  }

  /** Everything that is left; `length` is the declared size of the body, if any. */
  async rest(length: number | null): Promise<Uint8Array> {
    if (length !== null) return this.exactly(length);
    const parts: Uint8Array[] = [];
    while (await this.fill()) parts.push(this.takeBuffered());
    return concat(parts);
  }

  /** What was read from the stream but not asked for yet. */
  takeBuffered(): Uint8Array {
    const rest = this.chunk;
    this.chunk = new Uint8Array(0);
    return rest;
  }

  /** Let somebody else read the rest of the stream. */
  release(): void {
    this.reader.releaseLock();
  }

  /** Read and forget the rest, so that a client still sending gets its answer. */
  async discard(): Promise<void> {
    this.chunk = new Uint8Array(0);
    try {
      while (await this.fill()) this.chunk = new Uint8Array(0);
    } catch {
      await this.reader.cancel().catch(() => undefined);
    }
  }
}

function u32(bytes: Uint8Array): number {
  return new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, false);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

async function readHeader(reader: ByteReader): Promise<Uint8Array> {
  const prefix = await reader.exactly(4);
  const length = u32(prefix);
  if (length > MAX_HEADER_BYTES) throw new UploadBodyError(400, "Binary entry message header too large");
  return concat([prefix, await reader.exactly(length)]);
}

/**
 * The `dbId` in the header of a binary entry message (undefined when there is
 * none), and the same body again for the object that stores it.
 */
export async function peekUploadDbId(
  body: ReadableStream<Uint8Array>,
  length: number | null,
): Promise<{ dbId: unknown; body: ReadableStream<Uint8Array> | null }> {
  const reader = new ByteReader(body, null);
  let header: Uint8Array;
  let dbId: unknown;
  try {
    header = await readHeader(reader);
    dbId = (JSON.parse(new TextDecoder().decode(header.subarray(4))) as { dbId?: unknown } | null)?.dbId;
  } catch {
    await reader.discard();
    return { dbId: undefined, body: null };
  }
  const buffered = reader.takeBuffered();
  reader.release();

  // Workers' own identity streams move the bytes without running JavaScript
  // for each piece; the fixed-length one keeps `content-length`.
  const FixedLength = (globalThis as {
    FixedLengthStream?: new (length: number) => TransformStream<Uint8Array, Uint8Array>;
  }).FixedLengthStream;
  const { readable, writable } =
    length !== null && FixedLength ? new FixedLength(length) : new TransformStream<Uint8Array, Uint8Array>();
  void (async () => {
    const writer = writable.getWriter();
    await writer.write(header);
    if (buffered.byteLength > 0) await writer.write(buffered);
    writer.releaseLock();
    await body.pipeTo(writable);
  })().catch(() => {
    // The client went away or the object answered early; it reports the error.
  });
  return { dbId, body: readable };
}

/** Bytes that may be in memory at once. Waiting uploads get their turn in order. */
export class ByteBudget {
  private used = 0;
  private readonly waiting: { bytes: number; go: () => void }[] = [];

  constructor(private readonly total: number) {}

  /** More than the whole budget counts as the whole budget: such a request runs alone. */
  private clamp(bytes: number): number {
    return Math.min(bytes, this.total);
  }

  tryReserve(bytes: number): boolean {
    if (this.waiting.length > 0 || this.used + this.clamp(bytes) > this.total) return false;
    this.used += this.clamp(bytes);
    return true;
  }

  async reserve(bytes: number): Promise<void> {
    if (this.tryReserve(bytes)) return;
    await new Promise<void>((go) => this.waiting.push({ bytes: this.clamp(bytes), go }));
  }

  release(bytes: number): void {
    this.used -= this.clamp(bytes);
    while (this.waiting.length > 0 && this.used + this.waiting[0].bytes <= this.total) {
      const next = this.waiting.shift()!;
      this.used += next.bytes;
      next.go();
    }
  }
}

/**
 * Read a binary entry message and hand it to `store` in messages of about
 * `batchBytes`, each complete with the header. An upload that has to wait for
 * the budget stores what it holds first, so uploads never wait for each other
 * in a circle. Stops when `store` returns false.
 */
export async function storeUploadInBatches(
  reader: ByteReader,
  budget: ByteBudget,
  batchBytes: number,
  store: (message: Uint8Array) => Promise<boolean>,
): Promise<void> {
  const header = await readHeader(reader);
  let parts: Uint8Array[] = [];
  let reserved: number[] = [];
  let held = 0;
  let stored = false;

  const release = () => {
    for (const bytes of reserved) budget.release(bytes);
    parts = [];
    reserved = [];
    held = 0;
  };
  const flush = async (): Promise<boolean> => {
    const message = concat([header, ...parts]);
    parts = [];
    stored = true;
    try {
      return await store(message);
    } finally {
      release();
    }
  };

  try {
    while (!(await reader.atEnd())) {
      const metaLength = await reader.exactly(4);
      const meta = await reader.exactly(u32(metaLength));
      const payloadLength = await reader.exactly(4);
      const payloadBytes = u32(payloadLength);
      const bytes = 8 + meta.byteLength + payloadBytes;
      if (!budget.tryReserve(bytes)) {
        if (parts.length > 0 && !(await flush())) return;
        await budget.reserve(bytes);
      }
      reserved.push(bytes);
      held += bytes;
      parts.push(metaLength, meta, payloadLength, await reader.exactly(payloadBytes));
      if (held >= batchBytes && !(await flush())) return;
    }
    // A message without entries is answered like any other.
    if (parts.length > 0 || !stored) await flush();
  } finally {
    release();
  }
}

/** One part of an answer and the bytes to set aside for it; null: nothing left. */
export type NextPart = () => Promise<{ bytes: number; load: () => Promise<Uint8Array> } | null>;

/**
 * An answer made while the client takes it in. Each part is loaded when the
 * one before has left, and holds its share of the budget until then, so a slow
 * client costs one part and not the whole answer. `first` is loaded already,
 * with `firstBytes` reserved. A failure breaks the transfer off: the client
 * sees an incomplete answer and asks again.
 *
 * workerd does not call `cancel` when the client goes away. So a part that has
 * not left after `stallTimeoutMs` gives its share back; a client that is only
 * slow still gets the rest.
 */
export function streamParts(
  budget: ByteBudget,
  first: Uint8Array,
  firstBytes: number,
  next: NextPart,
  stallTimeoutMs = STALL_TIMEOUT_MS,
): ReadableStream<Uint8Array> {
  let held = firstBytes;
  let ready: Uint8Array | null = first;
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const release = () => {
    clearTimeout(timer);
    if (held > 0) budget.release(held);
    held = 0;
  };
  const send = (controller: ReadableStreamDefaultController<Uint8Array>, bytes: Uint8Array) => {
    controller.enqueue(bytes);
    timer = setTimeout(release, stallTimeoutMs);
  };
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (ready) {
          send(controller, ready);
          ready = null;
          return;
        }
        release();
        try {
          const part = await next();
          if (!part) return controller.close();
          await budget.reserve(part.bytes);
          held = part.bytes;
          const bytes = cancelled ? null : await part.load();
          // The client may have left while this part waited or was loaded.
          if (cancelled || !bytes) return release();
          send(controller, bytes);
        } catch (error) {
          release();
          controller.error(error);
        }
      },
      cancel() {
        cancelled = true;
        ready = null;
        release();
      },
    },
    { highWaterMark: 0 },
  );
}
