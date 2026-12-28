/**
 * Checks Automerge bytes from others before Automerge reads them.
 *
 * Automerge stores its columns run-length encoded, and changes and columns
 * can be deflated on top of that. A run is written as its length and one
 * value, so a chunk's size says little about the memory it needs once it is
 * read. A document's content comes from everyone who may write it, and
 * reading must not fail for all other documents because of one of them: a
 * WebAssembly instance that runs out of memory stays unusable, and a server
 * answers nobody while it reads.
 *
 * So the rows of every column are counted first, which takes about as long as
 * reading the bytes, and a chunk that no instance could hold is refused. The
 * adapter (automerge-adapter.ts) does this for every call that takes bytes.
 *
 * The host's own, lower limit is a separate one: see `documentLoadGuard`.
 *
 * Format: https://automerge.org/automerge-binary-format-spec/
 *
 * @module automergeChunkGuard
 */
import { inflateRaw } from "./inflate";

/** A wasm instance has at most 4 GB, and applying a change needs about 500 bytes per operation. */
export const MAX_CHANGE_ROWS = 8_000_000;
/** The same for a saved document, which needs about 130 bytes per operation. */
export const MAX_DOCUMENT_ROWS = 32_000_000;
/** What one change or one column may inflate to. */
const MAX_INFLATED_BYTES = 256 * 1024 * 1024;

const MAGIC = [0x85, 0x6f, 0x4a, 0x83];
const CHUNK_DOCUMENT = 0;
const CHUNK_CHANGE = 1;
const CHUNK_COMPRESSED_CHANGE = 2;

/** Error thrown instead of handing bytes to Automerge that it could not read, or not without running out of memory. */
export class InvalidAutomergeBytesError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidAutomergeBytesError";
  }
}

/** What any record of a few fields may have, however small it is. */
const RECORD_ROWS = 10_000;
/** Text rarely deflates to less than a twentieth. */
const RECORD_RATIO = 20;

export interface AutomergeBytesOptions {
  /**
   * The bytes hold the few fields of a record that is read while others wait
   * (a server looking into `doc_create` entries): only as many rows as its size
   * explains, as text takes at least a byte per operation.
   */
  isRecord?: boolean;
}

/**
 * Throws {@link InvalidAutomergeBytesError} unless `bytes` are Automerge
 * chunks (one after the other) within the limit. Empty bytes pass.
 */
export function assertAutomergeBytes(bytes: Uint8Array, options: AutomergeBytesOptions = {}): void {
  const reader = new ChunkReader(bytes);
  while (!reader.isAtEnd()) {
    try {
      checkChunk(reader, options.isRecord === true);
    } catch (error) {
      if (error instanceof InvalidAutomergeBytesError) throw error;
      throw new InvalidAutomergeBytesError(
        `Not a valid Automerge change or document: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

function checkChunk(chunks: ChunkReader, isRecord: boolean): void {
  const magic = chunks.take(4);
  if (MAGIC.some((byte, i) => magic[i] !== byte)) throw new Error("wrong magic bytes");
  chunks.take(4); // checksum
  let type = chunks.take(1)[0];
  let body = chunks.take(chunks.unsigned());
  const storedBytes = body.length;
  if (type === CHUNK_COMPRESSED_CHANGE) {
    type = CHUNK_CHANGE;
    body = inflateRaw(body, MAX_INFLATED_BYTES);
  }
  const reader = new ChunkReader(body);
  const columns: ColumnSpec[] = [];
  if (type === CHUNK_CHANGE) {
    reader.take(32 * reader.unsigned()); // dependencies
    reader.skipBytes(); // actor
    reader.unsigned(); // seq
    reader.unsigned(); // start op
    reader.signed(); // time
    reader.skipBytes(); // message
    reader.skipAllBytes(); // other actors
    reader.columns(columns);
  } else if (type === CHUNK_DOCUMENT) {
    reader.skipAllBytes(); // actors
    reader.take(32 * reader.unsigned()); // heads
    reader.columns(columns); // changes
    reader.columns(columns); // operations
  } else {
    throw new Error(`unknown chunk type ${type}`);
  }
  const kind = type === CHUNK_CHANGE ? "change" : "document";
  const contents: Array<{ type: number; data: Uint8Array }> = [];
  for (const { spec, length } of columns) {
    const data = reader.take(length);
    // The bytes of the values have no rows; how many there are only matters for a record.
    if ((spec & 7) === COLUMN_RAW_VALUES && !isRecord) continue;
    contents.push({ type: spec & 7, data: (spec >> 3) & 1 ? inflateRaw(data, MAX_INFLATED_BYTES) : data });
  }
  let most = kind === "change" ? MAX_CHANGE_ROWS : MAX_DOCUMENT_ROWS;
  if (isRecord) {
    const inflatedBytes = contents.reduce((sum, { data }) => sum + data.length, 0);
    most = Math.min(most, RECORD_ROWS + Math.min(inflatedBytes, storedBytes * RECORD_RATIO));
  }
  for (const { type, data } of contents) {
    if (type !== COLUMN_RAW_VALUES && !hasAtMostRows(new ChunkReader(data), type, most)) {
      throw new InvalidAutomergeBytesError(`Automerge ${kind} of ${body.length} bytes has more than ${most} rows and cannot be read`);
    }
  }
}

const COLUMN_GROUP = 0;
const COLUMN_BOOLEAN = 4;
const COLUMN_STRING = 5;
const COLUMN_RAW_VALUES = 7;

function hasAtMostRows(column: ChunkReader, type: number, most: number): boolean {
  let rows = 0;
  while (!column.isAtEnd()) {
    if (type === COLUMN_BOOLEAN) {
      rows += column.unsigned();
    } else {
      // n > 0: one value n times; n < 0: -n values; 0: a number of nulls.
      const run = column.signed();
      if (run === 0) rows += column.unsigned();
      const values = run > 0 ? 1 : -run;
      const times = run > 0 ? run : 1;
      if (run !== 0) rows += times * values;
      if (rows > most) return false;
      for (let i = 0; i < values; i++) {
        if (type === COLUMN_STRING) column.skipBytes();
        // A group column says how many rows the columns that belong to it have.
        else if (type === COLUMN_GROUP) rows += times * column.unsigned();
        else column.unsigned();
      }
    }
    if (rows > most) return false;
  }
  return true;
}

interface ColumnSpec {
  spec: number;
  length: number;
}

class ChunkReader {
  private position = 0;
  constructor(private readonly bytes: Uint8Array) {}

  isAtEnd(): boolean {
    return this.position >= this.bytes.length;
  }
  take(count: number): Uint8Array {
    if (count > this.bytes.length - this.position) throw new Error("unexpected end");
    this.position += count;
    return this.bytes.subarray(this.position - count, this.position);
  }
  unsigned(): number {
    return this.leb128(false);
  }
  signed(): number {
    return this.leb128(true);
  }
  skipBytes(): void {
    this.take(this.unsigned());
  }
  skipAllBytes(): void {
    for (let i = this.unsigned(); i > 0; i--) this.skipBytes();
  }
  columns(into: ColumnSpec[]): void {
    for (let i = this.unsigned(); i > 0; i--) into.push({ spec: this.unsigned(), length: this.unsigned() });
  }
  /** Large numbers lose digits, which does not matter for limits. */
  private leb128(isSigned: boolean): number {
    let value = 0;
    for (let shift = 0; shift < 70; shift += 7) {
      if (this.position >= this.bytes.length) throw new Error("unexpected end");
      const byte = this.bytes[this.position++];
      value += (byte & 0x7f) * 2 ** shift;
      if ((byte & 0x80) === 0) return isSigned && byte & 0x40 ? value - 2 ** (shift + 7) : value;
    }
    throw new Error("number too long");
  }
}
