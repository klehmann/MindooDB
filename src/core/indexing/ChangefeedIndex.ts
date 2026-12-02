/**
 * The changefeed index of a database: one entry per document, ordered by
 * `(changeSeq, docId)`.
 *
 * A change always gets the next, highest `changeSeq`, so an updated entry
 * moves to the end of the order. A sorted array pays for that with a splice
 * (O(n) per change: at a million documents every local write moved a million
 * array slots). This structure appends instead and leaves the old slot in
 * place, marked as superseded. Superseded slots are dropped in one pass once
 * they outnumber the live ones, so updates cost O(1) amortized.
 *
 * Readers walk the slots in order. A reader only returns entries that existed
 * when it was created (`endSeq`): an entry superseded after that is still
 * returned in its old place, an entry added after that is not. That matches
 * the snapshot copy the iteration made before, without copying the index.
 * The one exception is a compaction while a reader is open: it drops the
 * slots superseded after the reader started, so the reader skips those
 * documents (they come back with their new `changeSeq` on the next pass).
 */

export interface ChangefeedIndexEntry {
  docId: string;
  changeSeq: number;
}

/** Order of the changefeed: `changeSeq`, then `docId`. */
export function compareChangefeedPosition(
  a: ChangefeedIndexEntry,
  b: ChangefeedIndexEntry,
): number {
  if (a.changeSeq !== b.changeSeq) {
    return a.changeSeq - b.changeSeq;
  }
  return a.docId.localeCompare(b.docId);
}

/** Compact once there are this many superseded slots and more than live ones. */
const MIN_SUPERSEDED_FOR_COMPACTION = 1024;

export class ChangefeedIndex<E extends ChangefeedIndexEntry> {
  /** Entries in `(changeSeq, docId)` order, live and superseded. */
  private slots: E[] = [];
  /**
   * Per slot: 0 while live, otherwise the `changeSeq` of the entry that
   * replaced it. Readers created before that change still return the slot.
   */
  private supersededBy: number[] = [];
  /** Slot of the live entry of each document. */
  private slotByDoc = new Map<string, number>();
  private supersededCount = 0;
  /** Changes on every compaction or reordering: slot positions moved. */
  private layoutVersion = 0;

  /** Number of documents (live entries). */
  get size(): number {
    return this.slotByDoc.size;
  }

  get(docId: string): E | undefined {
    const slot = this.slotByDoc.get(docId);
    return slot === undefined ? undefined : this.slots[slot];
  }

  has(docId: string): boolean {
    return this.slotByDoc.has(docId);
  }

  /** The live entry with the highest position. */
  last(): E | undefined {
    for (let i = this.slots.length - 1; i >= 0; i--) {
      if (this.supersededBy[i] === 0) {
        return this.slots[i];
      }
    }
    return undefined;
  }

  /**
   * Insert or replace the entry of `entry.docId`. O(1) when the entry sorts
   * after every slot (the normal case: a fresh, highest `changeSeq`).
   */
  set(entry: E): void {
    const previous = this.slotByDoc.get(entry.docId);
    if (previous !== undefined) {
      this.supersededBy[previous] = Math.max(entry.changeSeq, 1);
      this.supersededCount++;
    }
    const tail = this.slots[this.slots.length - 1];
    if (tail === undefined || compareChangefeedPosition(tail, entry) < 0) {
      this.slotByDoc.set(entry.docId, this.slots.length);
      this.slots.push(entry);
      this.supersededBy.push(0);
    } else {
      this.insertSorted(entry);
    }
    if (
      this.supersededCount >= MIN_SUPERSEDED_FOR_COMPACTION &&
      this.supersededCount > this.slotByDoc.size
    ) {
      this.compact();
    }
  }

  clear(): void {
    this.slots = [];
    this.supersededBy = [];
    this.slotByDoc.clear();
    this.supersededCount = 0;
    this.layoutVersion++;
  }

  /** Replace the content with `entries` (sorted here if they are not). */
  load(entries: readonly E[]): void {
    let sorted = true;
    for (let i = 1; i < entries.length; i++) {
      if (compareChangefeedPosition(entries[i - 1], entries[i]) >= 0) {
        sorted = false;
        break;
      }
    }
    const ordered = sorted
      ? entries.slice()
      : entries.slice().sort(compareChangefeedPosition);
    this.clear();
    for (const entry of ordered) {
      const previous = this.slotByDoc.get(entry.docId);
      if (previous !== undefined) {
        // A document listed twice: the later position wins.
        this.supersededBy[previous] = Math.max(entry.changeSeq, 1);
        this.supersededCount++;
      }
      this.slotByDoc.set(entry.docId, this.slots.length);
      this.slots.push(entry);
      this.supersededBy.push(0);
    }
    if (this.supersededCount > 0) {
      this.compact();
    }
  }

  /** Live entries in changefeed order. */
  *values(): IterableIterator<E> {
    const reader = this.reader(null);
    for (let entry = reader.next(); entry; entry = reader.next()) {
      yield entry;
    }
  }

  /** Live entries in changefeed order, as a new array. */
  toArray(): E[] {
    const result: E[] = new Array(this.slotByDoc.size);
    let n = 0;
    for (let i = 0; i < this.slots.length; i++) {
      if (this.supersededBy[i] === 0) {
        result[n++] = this.slots[i];
      }
    }
    result.length = n;
    return result;
  }

  /**
   * A reader over the entries after `after` (all entries for `null`), as
   * they were at this moment. See the class comment.
   */
  reader(after: ChangefeedIndexEntry | null): ChangefeedReader<E> {
    return new ChangefeedReader(this, after);
  }

  /** Number of live entries after `after` (all for `null`). */
  countAfter(after: ChangefeedIndexEntry | null): number {
    const from = after === null ? 0 : this.firstSlotAfter(after);
    if (from === 0) {
      return this.slotByDoc.size;
    }
    let count = 0;
    for (let i = from; i < this.slots.length; i++) {
      if (this.supersededBy[i] === 0) count++;
    }
    return count;
  }

  /** @internal Reader access. */
  slotAt(slot: number): E | undefined {
    return this.slots[slot];
  }

  /** @internal Reader access. */
  supersededAt(slot: number): number {
    return this.supersededBy[slot];
  }

  /** @internal Reader access. */
  get slotCount(): number {
    return this.slots.length;
  }

  /** @internal Reader access. */
  get version(): number {
    return this.layoutVersion;
  }

  /** @internal The first slot that sorts after `position`. */
  firstSlotAfter(position: ChangefeedIndexEntry): number {
    let left = 0;
    let right = this.slots.length;
    while (left < right) {
      const mid = (left + right) >>> 1;
      if (compareChangefeedPosition(this.slots[mid], position) <= 0) {
        left = mid + 1;
      } else {
        right = mid;
      }
    }
    return left;
  }

  /** The highest `changeSeq` of any slot, live or superseded. */
  get maxSlotSeq(): number {
    const tail = this.slots[this.slots.length - 1];
    return tail === undefined ? 0 : tail.changeSeq;
  }

  private insertSorted(entry: E): void {
    const at = this.firstSlotAfter(entry);
    this.slots.splice(at, 0, entry);
    this.supersededBy.splice(at, 0, 0);
    for (let i = at; i < this.slots.length; i++) {
      if (this.supersededBy[i] === 0) {
        this.slotByDoc.set(this.slots[i].docId, i);
      }
    }
    this.layoutVersion++;
  }

  private compact(): void {
    const slots: E[] = new Array(this.slotByDoc.size);
    let n = 0;
    for (let i = 0; i < this.slots.length; i++) {
      if (this.supersededBy[i] === 0) {
        const entry = this.slots[i];
        this.slotByDoc.set(entry.docId, n);
        slots[n++] = entry;
      }
    }
    slots.length = n;
    this.slots = slots;
    this.supersededBy = new Array(n).fill(0);
    this.supersededCount = 0;
    this.layoutVersion++;
  }
}

/**
 * Walks a {@link ChangefeedIndex} in order without copying it. Holds the
 * position of the last returned entry, so it survives compactions (which move
 * slots) by searching that position again.
 */
export class ChangefeedReader<E extends ChangefeedIndexEntry> {
  private slot: number;
  private version: number;
  private lastPosition: ChangefeedIndexEntry | null;
  /** Entries returned so far. */
  consumed = 0;
  /** Entries with a higher `changeSeq` were added after the reader started. */
  readonly endSeq: number;

  constructor(
    private readonly index: ChangefeedIndex<E>,
    after: ChangefeedIndexEntry | null,
  ) {
    this.endSeq = index.maxSlotSeq;
    this.lastPosition = after;
    this.slot = after === null ? 0 : index.firstSlotAfter(after);
    this.version = index.version;
  }

  /** Copy with the same position: a second walk ahead of this one. */
  fork(): ChangefeedReader<E> {
    const copy = new ChangefeedReader(this.index, null);
    (copy as { endSeq: number }).endSeq = this.endSeq;
    copy.lastPosition = this.lastPosition;
    copy.slot = this.slot;
    copy.version = this.version;
    copy.consumed = this.consumed;
    return copy;
  }

  next(): E | undefined {
    if (this.version !== this.index.version) {
      this.slot =
        this.lastPosition === null
          ? 0
          : this.index.firstSlotAfter(this.lastPosition);
      this.version = this.index.version;
    }
    const count = this.index.slotCount;
    while (this.slot < count) {
      const entry = this.index.slotAt(this.slot)!;
      if (entry.changeSeq > this.endSeq) {
        // Everything from here on was added after the reader started.
        this.slot = count;
        return undefined;
      }
      this.slot++;
      const supersededBy = this.index.supersededAt(this.slot - 1);
      if (supersededBy === 0 || supersededBy > this.endSeq) {
        this.lastPosition = entry;
        this.consumed++;
        return entry;
      }
    }
    return undefined;
  }
}
