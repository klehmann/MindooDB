import type { StoreEntry, StoreEntryMetadata, StoreEntryType } from "../types";
import { MissingDependencyError } from "../errors";
import { computeBatchMaterializationPlan, computeDocumentMaterializationPlan } from "./MaterializationPlanner";
import { planAttachmentReadByWalkingMetadata } from "./AttachmentReadPlanner";
import type {
  AttachmentReadPlan,
  AttachmentReadPlanOptions,
  AwaitIndexReadyOptions,
  ContentAddressedStore,
  DocumentMaterializationBatchPlan,
  DocumentMaterializationPlan,
  MaterializationPlanOptions,
  StoreIndexBuildStatus,
  StoreKind,
  StoreScanCursor,
  StoreScanFilters,
  StoreScanResult,
} from "./types";

/**
 * Scan cursor of a {@link LayeredContentAddressedStore}: the position in the
 * base store and the position in the overlay store. `receiptOrder`/`id`
 * repeat the base position (0/"" before the first base entry), so code that
 * only logs or compares a cursor still sees a plain store cursor.
 */
export interface LayeredScanCursor extends StoreScanCursor {
  layers: { base: StoreScanCursor | null; overlay: StoreScanCursor | null };
}

function layerPositions(cursor: StoreScanCursor | null): { base: StoreScanCursor | null; overlay: StoreScanCursor | null } {
  if (!cursor) return { base: null, overlay: null };
  const layers = (cursor as Partial<LayeredScanCursor>).layers;
  if (layers && typeof layers === "object") {
    return { base: layers.base ?? null, overlay: layers.overlay ?? null };
  }
  // A plain cursor (written before the overlay existed): a base position.
  return { base: { receiptOrder: cursor.receiptOrder, id: cursor.id }, overlay: null };
}

function layeredCursor(base: StoreScanCursor | null, overlay: StoreScanCursor | null): LayeredScanCursor {
  return {
    receiptOrder: base?.receiptOrder ?? 0,
    id: base?.id ?? "",
    layers: { base, overlay },
  };
}

/**
 * A store made of two: the entries of `base` plus those of `overlay`. Reads
 * see both, writes go to the overlay only. A draft (docs/drafts.md) opens a
 * database over such a store: what is written in the draft stays in the
 * overlay, which no sync reads, while entries arriving in the base (sync,
 * other instances) are visible at once.
 *
 * Entries are the same objects in both layers (signed, encrypted, content
 * addressed): an entry that exists in both counts once. Purges and deletes
 * only touch the overlay; the base belongs to the live database.
 */
export class LayeredContentAddressedStore implements ContentAddressedStore {
  constructor(
    private readonly base: ContentAddressedStore,
    private readonly overlay: ContentAddressedStore,
    private readonly cacheIdentitySuffix: string,
    /** Told about every entry written to the overlay (after the write). */
    private readonly onOverlayWrite?: (entries: readonly StoreEntry[]) => void,
  ) {}

  /** The store below the overlay (the live database's store). */
  getBaseStore(): ContentAddressedStore {
    return this.base;
  }

  /** The store that receives every write. */
  getOverlayStore(): ContentAddressedStore {
    return this.overlay;
  }

  getId(): string {
    return this.base.getId();
  }

  getStoreKind(): StoreKind {
    return this.base.getStoreKind();
  }

  getCacheIdentity(): string {
    return `${this.base.getCacheIdentity?.() ?? this.base.getId()}/${this.cacheIdentitySuffix}`;
  }

  async putEntries(entries: StoreEntry[]): Promise<void> {
    if (entries.length === 0) return;
    // Entries the base has already need no second copy.
    const inBase = new Set(await this.base.hasEntries(entries.map((entry) => entry.id)));
    const fresh = entries.filter((entry) => !inBase.has(entry.id));
    if (fresh.length > 0) {
      await this.overlay.putEntries(fresh);
      this.onOverlayWrite?.(fresh);
    }
  }

  async getEntries(ids: string[]): Promise<StoreEntry[]> {
    if (ids.length === 0) return [];
    // Ask each layer only for what it has (stores log ids they lack).
    const inOverlay = new Set(await this.overlay.hasEntries(ids));
    const fromOverlay = inOverlay.size > 0 ? await this.overlay.getEntries(ids.filter((id) => inOverlay.has(id))) : [];
    if (fromOverlay.length === ids.length) return fromOverlay;
    const missing = ids.filter((id) => !inOverlay.has(id));
    const fromBase = missing.length > 0 ? await this.base.getEntries(missing) : [];
    const byId = new Map<string, StoreEntry>();
    for (const entry of fromBase) byId.set(entry.id, entry);
    for (const entry of fromOverlay) byId.set(entry.id, entry);
    // Keep the order of the request, like the single stores do.
    const out: StoreEntry[] = [];
    for (const id of ids) {
      const entry = byId.get(id);
      if (entry) out.push(entry);
    }
    return out;
  }

  async getEntryMetadata(id: string): Promise<StoreEntryMetadata | null> {
    return (await this.overlay.getEntryMetadata(id)) ?? (await this.base.getEntryMetadata(id));
  }

  async planAttachmentReadByWalkingMetadata(
    lastChunkId: string,
    attachmentSize: number,
    options: AttachmentReadPlanOptions,
  ): Promise<AttachmentReadPlan> {
    return planAttachmentReadByWalkingMetadata(this, lastChunkId, attachmentSize, options);
  }

  async hasEntries(ids: string[]): Promise<string[]> {
    if (ids.length === 0) return [];
    const inOverlay = new Set(await this.overlay.hasEntries(ids));
    const rest = ids.filter((id) => !inOverlay.has(id));
    const inBase = rest.length > 0 ? new Set(await this.base.hasEntries(rest)) : new Set<string>();
    return ids.filter((id) => inOverlay.has(id) || inBase.has(id));
  }

  private static union(a: StoreEntryMetadata[], b: StoreEntryMetadata[]): StoreEntryMetadata[] {
    if (b.length === 0) return a;
    if (a.length === 0) return b;
    const seen = new Set(a.map((entry) => entry.id));
    const out = [...a];
    for (const entry of b) {
      if (!seen.has(entry.id)) out.push(entry);
    }
    return out;
  }

  async findNewEntries(knownIds: string[]): Promise<StoreEntryMetadata[]> {
    const [base, overlay] = await Promise.all([this.base.findNewEntries(knownIds), this.overlay.findNewEntries(knownIds)]);
    return LayeredContentAddressedStore.union(base, overlay);
  }

  async findNewEntriesForDoc(knownIds: string[], docId: string): Promise<StoreEntryMetadata[]> {
    const [base, overlay] = await Promise.all([
      this.base.findNewEntriesForDoc(knownIds, docId),
      this.overlay.findNewEntriesForDoc(knownIds, docId),
    ]);
    return LayeredContentAddressedStore.union(base, overlay);
  }

  async findEntries(type: StoreEntryType, creationDateFrom: number | null, creationDateUntil: number | null): Promise<StoreEntryMetadata[]> {
    const [base, overlay] = await Promise.all([
      this.base.findEntries(type, creationDateFrom, creationDateUntil),
      this.overlay.findEntries(type, creationDateFrom, creationDateUntil),
    ]);
    return LayeredContentAddressedStore.union(base, overlay);
  }

  async getAllIds(): Promise<string[]> {
    const [base, overlay] = await Promise.all([this.base.getAllIds(), this.overlay.getAllIds()]);
    const seen = new Set(base);
    const out = [...base];
    for (const id of overlay) {
      if (!seen.has(id)) out.push(id);
    }
    return out;
  }

  /**
   * The base entries after the base position, then the overlay entries
   * after the overlay position. Each layer keeps its own order; an entry
   * written to the overlay after the base was read comes in a later page,
   * like a new entry of a single store.
   */
  async scanEntriesSince(cursor: StoreScanCursor | null, limit: number = 1000, filters?: StoreScanFilters): Promise<StoreScanResult> {
    const max = Math.max(1, limit);
    const positions = layerPositions(cursor);
    const fromBase = await scanLayer(this.base, positions.base, max, filters);
    const entries = [...fromBase.entries];
    let baseCursor = fromBase.nextCursor;
    if (fromBase.hasMore) {
      return { entries, nextCursor: layeredCursor(baseCursor, positions.overlay), hasMore: true };
    }
    const room = max - entries.length;
    if (room <= 0) {
      // The base is done, the overlay not yet read: one more page.
      return { entries, nextCursor: layeredCursor(baseCursor, positions.overlay), hasMore: true };
    }
    const fromOverlay = await scanLayer(this.overlay, positions.overlay, room, filters);
    // An entry in both layers (written to the base while it was in the overlay) counts once.
    const seen = new Set(entries.map((entry) => entry.id));
    for (const entry of fromOverlay.entries) {
      if (!seen.has(entry.id)) entries.push(entry);
    }
    baseCursor = baseCursor ?? positions.base;
    return {
      entries,
      nextCursor: layeredCursor(baseCursor, fromOverlay.nextCursor),
      hasMore: fromOverlay.hasMore,
    };
  }

  async planDocumentMaterialization(docId: string, options?: MaterializationPlanOptions): Promise<DocumentMaterializationPlan> {
    const overlay = await this.overlay.findNewEntriesForDoc([], docId);
    if (overlay.length === 0) {
      return this.base.planDocumentMaterialization(docId, options);
    }
    const base = await this.base.findNewEntriesForDoc([], docId);
    return computeDocumentMaterializationPlan(docId, LayeredContentAddressedStore.union(base, overlay), options);
  }

  async planDocumentMaterializationBatch(docIds: string[], options?: MaterializationPlanOptions): Promise<DocumentMaterializationBatchPlan> {
    const touched: string[] = [];
    const untouched: string[] = [];
    const overlayEntries: StoreEntryMetadata[] = [];
    for (const docId of docIds) {
      const entries = await this.overlay.findNewEntriesForDoc([], docId);
      if (entries.length > 0) {
        touched.push(docId);
        for (const entry of entries) overlayEntries.push(entry);
      } else {
        untouched.push(docId);
      }
    }
    const plans: DocumentMaterializationPlan[] = [];
    if (untouched.length > 0) {
      const fromBase = await this.base.planDocumentMaterializationBatch(untouched, options);
      for (const plan of fromBase.plans) plans.push(plan);
    }
    if (touched.length > 0) {
      const baseEntries: StoreEntryMetadata[] = [];
      for (const docId of touched) {
        for (const entry of await this.base.findNewEntriesForDoc([], docId)) baseEntries.push(entry);
      }
      const merged = computeBatchMaterializationPlan(
        LayeredContentAddressedStore.union(baseEntries, overlayEntries),
        touched,
        options,
      );
      for (const plan of merged.plans) plans.push(plan);
    }
    // In the order asked for.
    const byDoc = new Map(plans.map((plan) => [plan.docId, plan]));
    return { plans: docIds.map((docId) => byDoc.get(docId)!).filter(Boolean) };
  }

  async resolveDependencies(startId: string, options?: Record<string, unknown>): Promise<string[]> {
    const stopAtEntryType = options?.stopAtEntryType as string | undefined;
    const maxDepth = options?.maxDepth as number | undefined;
    const includeStart = options?.includeStart !== false;
    const result: string[] = [];
    const visited = new Set<string>();
    const queue: Array<{ id: string; depth: number; from: string | null }> = [{ id: startId, depth: 0, from: null }];
    for (let i = 0; i < queue.length; i++) {
      const { id, depth, from } = queue[i];
      if (visited.has(id)) continue;
      visited.add(id);
      if (maxDepth !== undefined && depth > maxDepth) continue;
      const entry = await this.getEntryMetadata(id);
      if (!entry) {
        throw new MissingDependencyError({ startId, missingId: id, referencedBy: from, depth, resolvedCount: result.length });
      }
      if (stopAtEntryType && entry.entryType === stopAtEntryType && id !== startId) {
        result.push(id);
        continue;
      }
      if (id !== startId || includeStart) result.push(id);
      for (const dep of entry.dependencyIds) {
        // Older versions wrote "" as the predecessor when appending to an empty attachment.
        if (dep && !visited.has(dep)) queue.push({ id: dep, depth: depth + 1, from: id });
      }
    }
    result.reverse();
    return result;
  }

  /** Purges the document's draft entries only: the base belongs to the live database. */
  async purgeDocHistory(docId: string): Promise<void> {
    await this.overlay.purgeDocHistory(docId);
  }

  async deleteEntriesForAttachment(docId: string, attachmentId: string): Promise<number> {
    return this.overlay.deleteEntriesForAttachment ? this.overlay.deleteEntriesForAttachment(docId, attachmentId) : 0;
  }

  async deleteEntriesById(entryIds: string[]): Promise<number> {
    return this.overlay.deleteEntriesById ? this.overlay.deleteEntriesById(entryIds) : 0;
  }

  async clearAllLocalData(): Promise<void> {
    await this.overlay.clearAllLocalData?.();
  }

  async awaitIndexReady(options?: AwaitIndexReadyOptions): Promise<StoreIndexBuildStatus> {
    const [base] = await Promise.all([
      this.base.awaitIndexReady?.(options),
      this.overlay.awaitIndexReady?.(options),
    ]);
    return base ?? { phase: "ready", indexingEnabled: false, progress01: 1 };
  }

  getIndexBuildStatus(): StoreIndexBuildStatus {
    return this.base.getIndexBuildStatus?.() ?? { phase: "ready", indexingEnabled: false, progress01: 1 };
  }
}

async function scanLayer(
  store: ContentAddressedStore,
  cursor: StoreScanCursor | null,
  limit: number,
  filters?: StoreScanFilters,
): Promise<StoreScanResult> {
  if (store.scanEntriesSince) {
    return store.scanEntriesSince(cursor, limit, filters);
  }
  throw new Error(`Store ${store.getId()} has no cursor scan: a draft needs one in both layers`);
}
