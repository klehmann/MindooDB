import type { ContentAddressedStore, StoreScanCursor } from "../appendonlystores/types";
import type { StoreEntryMetadata } from "../types";
import type { DraftTouchedSet } from "./DraftSummaryStore";

/** An operation a draft does not allow (docs/drafts.md, "What a draft cannot do"). */
export class DraftNotAllowedError extends Error {
  constructor(operation: string) {
    super(`${operation} is not available in a draft: commit or discard the draft first`);
    this.name = "DraftNotAllowedError";
  }
}

/** The documents a draft changed in one database (those with entries in its overlay). */
export class TouchedDocSet implements DraftTouchedSet {
  private readonly order: string[] = [];
  private readonly set = new Set<string>();
  /** Bumped when documents leave the set (commit/discard of some documents): readers rescan. */
  private epoch = 0;
  private listeners: Array<(docIds: readonly string[]) => void> = [];

  has(docId: string): boolean {
    return this.set.has(docId);
  }

  ids(): readonly string[] {
    return this.order;
  }

  get size(): number {
    return this.set.size;
  }

  version(): number {
    return this.epoch * 1e9 + this.order.length;
  }

  addedSince(version: number): readonly string[] {
    const epoch = Math.floor(version / 1e9);
    if (epoch !== this.epoch) return this.order;
    return this.order.slice(version - epoch * 1e9);
  }

  add(docIds: Iterable<string>): void {
    const added: string[] = [];
    for (const docId of docIds) {
      if (this.set.has(docId)) continue;
      this.set.add(docId);
      this.order.push(docId);
      added.push(docId);
    }
    if (added.length > 0) {
      for (const listener of this.listeners) listener(added);
    }
  }

  remove(docIds: Iterable<string> | null): void {
    if (docIds === null) {
      this.set.clear();
      this.order.length = 0;
    } else {
      let removed = false;
      for (const docId of docIds) removed = this.set.delete(docId) || removed;
      if (!removed) return;
      const keep = this.order.filter((docId) => this.set.has(docId));
      this.order.length = 0;
      this.order.push(...keep);
    }
    this.epoch++;
  }

  onAdd(listener: (docIds: readonly string[]) => void): void {
    this.listeners.push(listener);
  }
}

/** Every entry's metadata in a store, page by page. */
export async function scanAllMetadata(store: ContentAddressedStore): Promise<StoreEntryMetadata[]> {
  const out: StoreEntryMetadata[] = [];
  if (!store.scanEntriesSince) {
    const ids = await store.getAllIds();
    for (const id of ids) {
      const meta = await store.getEntryMetadata(id);
      if (meta) out.push(meta);
    }
    return out;
  }
  let cursor: StoreScanCursor | null = null;
  for (;;) {
    const page = await store.scanEntriesSince(cursor, 1000);
    for (const entry of page.entries) out.push(entry);
    cursor = page.nextCursor;
    if (!page.hasMore) return out;
  }
}

/** What a database instance needs to know about the draft it belongs to. */
export interface DraftDatabaseContext {
  draftId: string;
  /** The live instance of the same database (its store is the overlay's base). */
  liveDb: unknown;
  overlayDocStore: ContentAddressedStore;
  overlayAttachmentStore: ContentAddressedStore;
  touched: TouchedDocSet;
}
