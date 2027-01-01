import type { FulltextTable, FulltextVectorRow } from "../../cache/FulltextTable";
import { resolveFieldPath } from "../summary/extractSummaryFields";

/** Longest vector that is indexed. */
export const MAX_VECTOR_LENGTH = 8192;

/** Default of {@link VectorSearch.limit}. */
export const DEFAULT_NEAR_LIMIT = 100;

/** At least this many vectors, and one percent of all, are compared precisely. */
const RESCORE = 1000;

/** Rows per read when the bits of a field are loaded from the table. */
const LOAD_PAGE = 5000;

/** What {@link VectorIndex.nearest} looks for. */
export interface VectorSearch {
  /** One of the configured vector fields. */
  field: string;
  vector: ArrayLike<number>;
  /** At most this many documents. Default: {@link DEFAULT_NEAR_LIMIT}. */
  limit?: number;
}

/** A document with a near vector. */
export interface VectorHit {
  docId: string;
  /** Cosine of the angle: 1 for the same direction, 0 for nothing in common. */
  nearness: number;
}

/**
 * The bytes under which a vector is best stored in a document: 32-bit
 * floating point numbers, lowest byte first. A list of numbers works as
 * well, but costs an operation per number in the document's history.
 */
export function encodeVector(vector: ArrayLike<number>): Uint8Array {
  const view = new DataView(new ArrayBuffer(vector.length * 4));
  for (let i = 0; i < vector.length; i++) view.setFloat32(i * 4, vector[i], true);
  return new Uint8Array(view.buffer);
}

/** Reads what {@link encodeVector} wrote. */
export function decodeVector(bytes: Uint8Array): Float32Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const vector = new Float32Array(bytes.byteLength >>> 2);
  for (let i = 0; i < vector.length; i++) vector[i] = view.getFloat32(i * 4, true);
  return vector;
}

/** The vector with length 1, or `null` when it has no direction or no valid size. */
function toUnit(vector: ArrayLike<number>): Float32Array | null {
  if (vector.length < 1 || vector.length > MAX_VECTOR_LENGTH) return null;
  let sum = 0;
  for (let i = 0; i < vector.length; i++) sum += vector[i] * vector[i];
  const length = Math.sqrt(sum);
  if (!Number.isFinite(length) || length < 1e-20) return null;
  const unit = new Float32Array(vector.length);
  for (let i = 0; i < unit.length; i++) unit[i] = vector[i] / length;
  return unit;
}

/** The vector stored in a document field: bytes (see {@link encodeVector}) or a list of numbers. */
function readVector(value: unknown): Float32Array | null {
  if (value instanceof Uint8Array) {
    return value.byteLength % 4 === 0 ? toUnit(decodeVector(value)) : null;
  }
  if (Array.isArray(value) && value.length <= MAX_VECTOR_LENGTH && value.every((item) => typeof item === "number")) {
    return toUnit(value as number[]);
  }
  return null;
}

/** One bit per number: whether it is above 0. */
function toBits(unit: Float32Array): Uint8Array {
  const bits = new Uint8Array(Math.ceil(unit.length / 32) * 4);
  for (let i = 0; i < unit.length; i++) {
    if (unit[i] > 0) bits[i >> 3] |= 1 << (i & 7);
  }
  return bits;
}

/** The largest number (32 bits), then each number as a fraction of it (8 bits). */
function toSmall(unit: Float32Array): Uint8Array {
  let most = 0;
  for (const x of unit) most = Math.max(most, Math.abs(x));
  const bytes = new Uint8Array(4 + unit.length);
  new DataView(bytes.buffer).setFloat32(0, most, true);
  for (let i = 0; i < unit.length; i++) bytes[4 + i] = Math.round((unit[i] / most) * 127);
  return bytes;
}

function likeness(unit: Float32Array, small: Uint8Array): number {
  const most = new DataView(small.buffer, small.byteOffset, 4).getFloat32(0, true);
  const parts = new Int8Array(small.buffer, small.byteOffset + 4, unit.length);
  let sum = 0;
  for (let i = 0; i < unit.length; i++) sum += unit[i] * parts[i];
  return (sum * most) / 127;
}

/** The vectors of a document in the form they are indexed in. */
export function extractVectorRows(data: Record<string, unknown>, fields: readonly string[]): FulltextVectorRow[] {
  const rows: FulltextVectorRow[] = [];
  for (const field of fields) {
    const unit = readVector(resolveFieldPath(data, field));
    if (unit) rows.push({ field, size: unit.length, bits: toBits(unit), small: toSmall(unit) });
  }
  return rows;
}

/** Vectors of one field and size. The bits of all of them are next to each other. */
class VectorSet {
  readonly words: number;
  bits: Uint32Array;
  /** By place; `null`: the place is free. */
  readonly docIds: Array<string | null> = [];
  readonly small: Array<Uint8Array | null> = [];
  readonly places = new Map<string, number>();
  private readonly free: number[] = [];

  constructor(readonly size: number) {
    this.words = Math.ceil(size / 32);
    this.bits = new Uint32Array(this.words * 64);
  }

  ids(): string[] {
    return [...this.places.keys()];
  }

  put(docId: string, bits: Uint8Array, small: Uint8Array | null): void {
    let place = this.places.get(docId);
    if (place === undefined) {
      place = this.free.pop() ?? this.docIds.length;
      this.places.set(docId, place);
      this.docIds[place] = docId;
    }
    const at = place * this.words;
    if (at + this.words > this.bits.length) {
      const larger = new Uint32Array(this.bits.length * 2);
      larger.set(this.bits);
      this.bits = larger;
    }
    new Uint8Array(this.bits.buffer).set(bits, at * 4);
    if (small) this.small[place] = small;
  }

  remove(docId: string): boolean {
    const place = this.places.get(docId);
    if (place === undefined) return false;
    this.places.delete(docId);
    this.docIds[place] = null;
    this.small[place] = null;
    this.free.push(place);
    return true;
  }

  /** The `count` places whose bits differ least from `wanted`. */
  closest(places: ArrayLike<number>, wanted: Uint32Array, count: number): number[] {
    const { bits, words } = this;
    const distances = new Uint16Array(places.length);
    // How often each distance occurs gives the limit without sorting.
    const occurs = new Uint32Array(words * 32 + 1);
    for (let i = 0; i < places.length; i++) {
      let at = places[i] * words;
      let distance = 0;
      for (let w = 0; w < words; w++) {
        let x = bits[at++] ^ wanted[w];
        x -= (x >>> 1) & 0x55555555;
        x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
        distance += Math.imul((x + (x >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
      }
      distances[i] = distance;
      occurs[distance]++;
    }
    let limit = 0;
    let below = 0;
    while (limit < occurs.length && below + occurs[limit] <= count) below += occurs[limit++];
    let atLimit = count - below;
    const found: number[] = [];
    for (let i = 0; i < places.length; i++) {
      if (distances[i] < limit || (distances[i] === limit && atLimit-- > 0)) found.push(places[i]);
    }
    return found;
  }
}

/** Where a {@link VectorIndex} reads the vectors that are kept in SQLite. */
export interface VectorSource {
  table: FulltextTable;
  indexKey: string;
}

/**
 * Finds the documents whose vectors are nearest to a given one: a part of
 * the full-text index (`FulltextConfig.vectors`), so vectors follow the
 * changefeed, are stored and are removed together with the words.
 *
 * Each vector is kept twice. One bit per number stays in memory (64 bytes
 * for 512 numbers) and is compared for every search; the best thousand or
 * more are then compared by 8 bits per number, which are read from SQLite
 * when the index is kept there. There is no graph to maintain, so changes
 * are cheap and a search can be restricted to any set of documents.
 */
export class VectorIndex {
  /** By size and field. */
  private sets = new Map<string, VectorSet>();
  /** Fields whose bits are in memory (of an index kept in SQLite; read at the first search). */
  private readonly loaded = new Set<string>();
  private readonly loading = new Map<string, Promise<void>>();
  /** Documents that changed while a field is read. */
  private changedMeanwhile: Array<[string, FulltextVectorRow[]]> = [];
  /** Not in the table yet, and on the way to it. */
  private pending = new Map<string, FulltextVectorRow[]>();
  private written = new Map<string, FulltextVectorRow[]>();

  constructor(
    readonly fields: readonly string[],
    private readonly inTable: boolean,
  ) {}

  /** Replaces the vectors of a document. Returns whether something changed. */
  put(docId: string, rows: FulltextVectorRow[]): boolean {
    if (this.fields.length === 0) return false;
    if (this.inTable) this.pending.set(docId, rows);
    if (this.loading.size > 0) this.changedMeanwhile.push([docId, rows]);
    return this.apply(docId, rows, (field) => !this.inTable || this.loaded.has(field)) || this.inTable;
  }

  /** The documents with vectors in memory. */
  docIds(): string[] {
    return [...new Set([...this.sets.values()].flatMap((set) => set.ids()))];
  }

  private apply(docId: string, rows: FulltextVectorRow[], wanted: (field: string) => boolean): boolean {
    let changed = false;
    for (const [key, set] of this.sets) {
      if (wanted(key.slice(key.indexOf(":") + 1)) && set.remove(docId)) changed = true;
    }
    for (const row of rows) {
      if (!wanted(row.field)) continue;
      this.setOf(row.field, row.size).put(docId, row.bits, this.inTable ? null : row.small);
      changed = true;
    }
    return changed;
  }

  private setOf(field: string, size: number): VectorSet {
    const key = `${size}:${field}`;
    let set = this.sets.get(key);
    if (!set) this.sets.set(key, (set = new VectorSet(size)));
    return set;
  }

  /** The vectors to write to the table; confirm with {@link confirmWrite} or {@link restorePending}. */
  takePending(): Map<string, FulltextVectorRow[]> {
    const taken = this.pending;
    this.pending = new Map();
    for (const [docId, rows] of taken) this.written.set(docId, rows);
    return taken;
  }

  confirmWrite(taken: Map<string, FulltextVectorRow[]>): void {
    for (const [docId, rows] of taken) {
      if (this.written.get(docId) === rows) this.written.delete(docId);
    }
  }

  restorePending(taken: Map<string, FulltextVectorRow[]>): void {
    this.confirmWrite(taken);
    this.pending = new Map([...taken, ...this.pending]);
  }

  /**
   * The nearest documents, best first; only of `among` when given. An index
   * kept in SQLite needs its `source`.
   */
  async nearest(search: VectorSearch, among: Iterable<string> | null, source: VectorSource | null): Promise<VectorHit[]> {
    const limit = Math.max(0, Math.floor(search.limit ?? DEFAULT_NEAR_LIMIT));
    const unit = toUnit(search.vector);
    if (!unit || limit === 0) return [];
    if (source) await this.load(search.field, source);
    const set = this.sets.get(`${unit.length}:${search.field}`);
    if (!set) return [];

    let places: number[] = [];
    if (among) {
      for (const docId of among) {
        const place = set.places.get(docId);
        if (place !== undefined) places.push(place);
      }
    } else {
      places = [...set.places.values()];
    }
    const precise = Math.max(RESCORE, limit * 10) + Math.floor(set.places.size / 100);
    if (places.length > precise) {
      places = set.closest(places, new Uint32Array(toBits(unit).buffer), precise);
    }

    const hits: VectorHit[] = [];
    if (source) {
      const docIds = places.map((place) => set.docIds[place]!);
      for (const [docId, small] of await source.table.readVectors!(source.indexKey, search.field, docIds)) {
        // Another size: it was replaced since its bits were compared.
        if (small.length === unit.length + 4) hits.push({ docId, nearness: likeness(unit, small) });
      }
    } else {
      for (const place of places) {
        hits.push({ docId: set.docIds[place]!, nearness: likeness(unit, set.small[place]!) });
      }
    }
    hits.sort((a, b) => b.nearness - a.nearness || (a.docId < b.docId ? -1 : a.docId > b.docId ? 1 : 0));
    return hits.slice(0, limit);
  }

  private async load(field: string, source: VectorSource): Promise<void> {
    if (this.loaded.has(field)) return;
    let running = this.loading.get(field);
    if (!running) {
      running = this.readBits(field, source).finally(() => {
        this.loading.delete(field);
        if (this.loading.size === 0) this.changedMeanwhile = [];
      });
      this.loading.set(field, running);
    }
    await running;
  }

  private async readBits(field: string, source: VectorSource): Promise<void> {
    // What the table may not have yet.
    const newer = [...this.written, ...this.pending];
    const wanted = (other: string) => other === field;
    try {
      let after: string | null = null;
      for (;;) {
        const rows = await source.table.readVectorBits!(source.indexKey, field, after, LOAD_PAGE);
        for (const row of rows) this.setOf(field, row.size).put(row.docId, row.bits, null);
        if (rows.length < LOAD_PAGE) break;
        after = rows[rows.length - 1].docId;
      }
    } catch (error) {
      for (const key of [...this.sets.keys()]) {
        if (wanted(key.slice(key.indexOf(":") + 1))) this.sets.delete(key);
      }
      throw error;
    }
    for (const [docId, rows] of [...newer, ...this.changedMeanwhile]) this.apply(docId, rows, wanted);
    this.loaded.add(field);
  }

  // --- an index kept in memory is stored as one record ---

  serialize(): Uint8Array {
    const sets = [...this.sets].map(([key, set]) => ({ key, places: [...set.places] }));
    const head = new TextEncoder().encode(JSON.stringify(sets.map(({ key, places }) => [key, places.map(([docId]) => docId)])));
    const parts: Uint8Array[] = [new Uint8Array(new Uint32Array([head.length]).buffer), head];
    for (const { key, places } of sets) {
      const set = this.sets.get(key)!;
      const bits = new Uint8Array(set.bits.buffer);
      const width = set.words * 4;
      for (const [, place] of places) parts.push(bits.subarray(place * width, (place + 1) * width), set.small[place]!);
    }
    const bytes = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
    let at = 0;
    for (const part of parts) {
      bytes.set(part, at);
      at += part.length;
    }
    return bytes;
  }

  /** Throws when the record is damaged. */
  restore(bytes: Uint8Array): void {
    const sets = new Map<string, VectorSet>();
    let at = 4 + new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true);
    const head = JSON.parse(new TextDecoder().decode(bytes.subarray(4, at))) as Array<[string, string[]]>;
    const take = (length: number) => {
      if (at + length > bytes.length) throw new Error("The stored vectors are incomplete.");
      return bytes.slice(at, (at += length));
    };
    for (const [key, docIds] of head) {
      const set = new VectorSet(Number(key.slice(0, key.indexOf(":"))));
      for (const docId of docIds) set.put(docId, take(set.words * 4), take(set.size + 4));
      sets.set(key, set);
    }
    this.sets = sets;
  }
}
