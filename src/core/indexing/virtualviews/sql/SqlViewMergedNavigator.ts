/**
 * The documents of several categories of a view kept in SQLite as one list
 * merged by the document sort key, each document once: what
 * VirtualViewMergedNavigator does for a view in memory (see there).
 *
 * Each category below the given categories that has documents of its own is a
 * stream of those documents in sort-key order, read in windows by keyset queries; the
 * streams are merged by sort key (a document in several categories has the
 * same sort key in each and is returned once, from the first category).
 * Entries keep their tree positions, so positions stay valid paging tokens.
 */
import type { SqliteExecutor } from "../../../appendonlystores/sqlite/SqliteDriver";
import type { ViewEntry } from "../ViewEntry";
import type { SqlViewIndex } from "./SqlViewIndex";
import { SqlViewEntry, SqlViewNavigator } from "./SqlViewNavigator";

export interface SqlViewMergedNavigatorOptions {
  /** Optional visibility filter (e.g. reader checks); hidden entries are skipped. */
  accessCheck?: (entry: ViewEntry) => boolean;
}

/** Binary order of sort keys, as SQLite compares them (by code point). */
function compareKeys(a: string, b: string): number {
  if (a === b) return 0;
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i++) {
    const x = a.codePointAt(i)!;
    const y = b.codePointAt(i)!;
    if (x !== y) return x < y ? -1 : 1;
    if (x > 0xffff) i++;
  }
  return a.length - b.length;
}

const WINDOW = 64;

/** The documents directly in one category, from a starting key on, in one direction. */
class CategoryStream {
  private buffer: SqlViewEntry[] = [];
  private position = 0;
  private exhausted = false;
  private last: SqlViewEntry | null = null;

  constructor(
    private readonly navigator: SqlViewNavigator,
    readonly category: SqlViewEntry,
    private readonly forward: boolean,
    private readonly start: string | null,
  ) {}

  async head(): Promise<SqlViewEntry | null> {
    if (this.position < this.buffer.length) return this.buffer[this.position];
    if (this.exhausted) return null;
    const from = this.last ? this.last.sortKey : this.start;
    const fromIndex = this.last ? this.last.getSiblingIndex() : undefined;
    this.buffer = await this.navigator.documentsOf(this.category, from, this.forward, WINDOW, fromIndex);
    this.position = 0;
    if (this.buffer.length < WINDOW) this.exhausted = true;
    return this.buffer[0] ?? null;
  }

  advance(): void {
    this.last = this.buffer[this.position++] ?? this.last;
  }
}

/** A merge in one direction from a starting key (exclusive). */
class Merge {
  private lastKey: string | null = null;

  constructor(
    private readonly streams: CategoryStream[],
    private readonly forward: boolean,
  ) {}

  async next(): Promise<SqlViewEntry | null> {
    for (;;) {
      let best: CategoryStream | null = null;
      let bestHead: SqlViewEntry | null = null;
      for (const stream of this.streams) {
        const head = await stream.head();
        if (!head) continue;
        const cmp = bestHead ? compareKeys(head.sortKey, bestHead.sortKey) : 0;
        if (!bestHead || (this.forward ? cmp < 0 : cmp > 0)) {
          best = stream;
          bestHead = head;
        }
      }
      if (!best || !bestHead) return null;
      best.advance();
      // The same document from another category.
      if (this.lastKey !== null && bestHead.sortKey === this.lastKey) continue;
      this.lastKey = bestHead.sortKey;
      return bestHead;
    }
  }
}

export class SqlViewMergedNavigator {
  private readonly navigator: SqlViewNavigator;
  private readonly paths: unknown[][];
  private readonly accessCheck: ((entry: ViewEntry) => boolean) | null;
  private current: SqlViewEntry | null = null;
  /** The merge the cursor moved with last, continued by the next move in its direction. */
  private merge: { merge: Merge; forward: boolean } | null = null;

  constructor(index: SqlViewIndex, sql: SqliteExecutor, rootCategoryPaths: unknown[][], options?: SqlViewMergedNavigatorOptions) {
    this.navigator = new SqlViewNavigator(index, sql);
    this.accessCheck = options?.accessCheck ?? null;
    this.paths = rootCategoryPaths.filter((path) => Array.isArray(path) && path.length > 0);
  }

  /** The category entries of the paths, resolved on every read (categories come and go with their documents). */
  private async roots(): Promise<SqlViewEntry[]> {
    const roots: SqlViewEntry[] = [];
    for (const path of this.paths) {
      const entry = (await this.navigator.findCategoryEntryByParts(path)) as SqlViewEntry | null;
      if (entry && !roots.some((root) => root.catKey === entry.catKey)) roots.push(entry);
    }
    return roots;
  }

  private async leaves(): Promise<SqlViewEntry[]> {
    const leaves: SqlViewEntry[] = [];
    for (const root of await this.roots()) {
      for (const leaf of await this.navigator.categoriesWithDocuments(root)) {
        if (!leaves.some((known) => known.catKey === leaf.catKey)) leaves.push(leaf);
      }
    }
    return leaves;
  }

  private async open(forward: boolean, start: string | null): Promise<Merge> {
    const streams = (await this.leaves()).map((leaf) => new CategoryStream(this.navigator, leaf, forward, start));
    return new Merge(streams, forward);
  }

  private async nextVisible(merge: Merge): Promise<SqlViewEntry | null> {
    for (;;) {
      const entry = await merge.next();
      if (!entry || !this.accessCheck || this.accessCheck(entry)) return entry;
    }
  }

  /** The category entries that were found (missing paths are left out). */
  async getRootEntries(): Promise<ViewEntry[]> {
    return this.roots();
  }

  /** Sum of the documents below the categories: an upper bound of the merged count. */
  async getDocumentCountUpperBound(): Promise<number> {
    return (await this.roots()).reduce((sum, root) => sum + root.getDescendantDocumentCount(), 0);
  }

  /** Exact number of distinct, visible documents (reads all of them). */
  async countDocuments(): Promise<number> {
    const merge = await this.open(true, null);
    let count = 0;
    while (await this.nextVisible(merge)) count++;
    return count;
  }

  async *entriesForward(): AsyncGenerator<ViewEntry> {
    const merge = await this.open(true, null);
    for (let entry = await this.nextVisible(merge); entry; entry = await this.nextVisible(merge)) yield entry;
  }

  async *entriesBackward(): AsyncGenerator<ViewEntry> {
    const merge = await this.open(false, null);
    for (let entry = await this.nextVisible(merge); entry; entry = await this.nextVisible(merge)) yield entry;
  }

  // ----- cursor-style navigation -----

  async getCurrentEntry(): Promise<ViewEntry | null> {
    return this.current;
  }

  private async moveFrom(forward: boolean, start: string | null): Promise<boolean> {
    const merge = await this.open(forward, start);
    const entry = await this.nextVisible(merge);
    if (!entry) return false;
    this.current = entry;
    this.merge = { merge, forward };
    return true;
  }

  async gotoFirst(): Promise<boolean> {
    return this.moveFrom(true, null);
  }

  async gotoLast(): Promise<boolean> {
    return this.moveFrom(false, null);
  }

  private async step(forward: boolean): Promise<boolean> {
    if (!this.current) return forward ? this.gotoFirst() : this.gotoLast();
    if (this.merge && this.merge.forward === forward) {
      const entry = await this.nextVisible(this.merge.merge);
      if (!entry) return false;
      this.current = entry;
      return true;
    }
    const at = this.current;
    if (await this.moveFrom(forward, at.sortKey)) return true;
    this.current = at;
    return false;
  }

  async gotoNext(): Promise<boolean> {
    return this.step(true);
  }

  async gotoPrev(): Promise<boolean> {
    return this.step(false);
  }

  /**
   * The document at a tree position of the view (`entry.getPositionStr()`)
   * when it belongs to one of the merged categories, else `null`.
   */
  async getPos(position: string): Promise<ViewEntry | null> {
    const entry = (await this.navigator.getPos(position)) as SqlViewEntry | null;
    if (!entry || !entry.isDocument()) return null;
    // Category keys are path prefixes ending in a terminator.
    return (await this.roots()).some((root) => entry.catKey.startsWith(root.catKey)) ? entry : null;
  }

  /** Move the cursor to the document at a tree position (see {@link getPos}). */
  async gotoPos(position: string): Promise<boolean> {
    const entry = (await this.getPos(position)) as SqlViewEntry | null;
    if (!entry) return false;
    this.current = entry;
    this.merge = null;
    return true;
  }
}
