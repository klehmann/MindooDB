import type { CacheManager, ICacheable } from "../cache/CacheManager";
import type { LocalCacheStore } from "../cache/LocalCacheStore";
import type { SummaryTable } from "../cache/SummaryTable";
import type { SqliteValue } from "../appendonlystores/sqlite/SqliteDriver";
import type { FulltextSqlSource } from "../cache/FulltextTable";
import { DocumentSummaryStore } from "../indexing/summary/DocumentSummaryStore";
import type {
  DocumentSummaryEntry,
  ResolvedSummaryConfig,
  SummaryConfig,
  SummaryCoverage,
  SummaryStoreChanges,
  SummaryStorePosition,
} from "../indexing/summary/types";
import type { MindooDB, ProcessChangesCursor } from "../types";
import type { MindooDBAppExpression } from "../expressions/types";
import type { VirtualViewUpdateOptions } from "../indexing/virtualviews/IVirtualViewDataProvider";

/** Which documents a draft changed (see DraftDatabaseContext). */
export interface DraftTouchedSet {
  has(docId: string): boolean;
  /** Every changed document, in the order they were first changed. */
  ids(): readonly string[];
  /** Number of changes to the set so far (grows with every new document). */
  version(): number;
  /** The documents added to the set after `version` (in that order). */
  addedSince(version: number): readonly string[];
}

/** Separator of the parts of a composite position's generation. */
const SEP = "\u0001";

/**
 * The summary of a database opened in a draft (docs/drafts.md): the live
 * database's summary for every document the draft did not change, and an
 * own summary (`inner`) of the documents it changed. Nothing of the live
 * summary is copied: reads combine the two.
 *
 * - In memory: an entry comes from `inner` when the document is in the
 *   touched set, else from the live summary.
 * - In SQL: the summary table serves a virtual key (`getCachePrefix()`)
 *   as the live rows without the masked documents plus the draft's rows
 *   (SqliteSummaryTable.registerOverlay); the mask is the touched set.
 *
 * It offers what queries, aggregates and summary views use of a
 * {@link DocumentSummaryStore}, and stands in for one in the draft's
 * database (the casts there are deliberate).
 */
export class DraftSummaryStore implements ICacheable {
  constructor(
    private readonly base: DocumentSummaryStore,
    private readonly inner: DocumentSummaryStore,
    private readonly touched: DraftTouchedSet,
  ) {}

  /** The draft's own summary (registered with the cache manager). */
  getInnerStore(): DocumentSummaryStore {
    return this.inner;
  }

  /** The live database's summary. */
  getBaseStore(): DocumentSummaryStore {
    return this.base;
  }

  // --- configuration: the live summary's (the draft cannot change it) ---

  getConfig(): ResolvedSummaryConfig {
    return this.base.getConfig();
  }

  getConfigFingerprint(): string {
    return this.base.getConfigFingerprint();
  }

  getIdPrefixScope(): readonly string[] | null {
    return this.base.getIdPrefixScope();
  }

  setConfig(config?: SummaryConfig): void {
    this.base.setConfig(config);
    this.inner.setConfig(config);
  }

  async ensureConfigLoaded(): Promise<ResolvedSummaryConfig> {
    await this.inner.ensureConfigLoaded();
    return this.base.ensureConfigLoaded();
  }

  isFieldCovered(path: string): boolean {
    return this.base.isFieldCovered(path);
  }

  getCoverage(): SummaryCoverage {
    return this.base.getCoverage() === "full" && this.inner.getCoverage() === "full" ? "full" : "rebuilding";
  }

  getSortFields(): string[] {
    return this.base.getSortFields();
  }

  getCursor(): ProcessChangesCursor | null {
    return this.inner.getCursor();
  }

  // --- reads ---

  getEntry(docId: string): DocumentSummaryEntry | undefined {
    return this.touched.has(docId) ? this.inner.getEntry(docId) : this.base.getEntry(docId);
  }

  *getAllEntries(): IterableIterator<DocumentSummaryEntry> {
    for (const entry of this.base.getAllEntries()) {
      if (!this.touched.has(entry.docId)) yield entry;
    }
    yield* this.inner.getAllEntries();
  }

  /** Approximate: the live summary's size plus the draft's entries (used to choose the SQL path). */
  getSize(): number {
    return this.base.getSize() + this.inner.getSize();
  }

  hasAllEntries(): boolean {
    return this.base.hasAllEntries() && this.inner.hasAllEntries();
  }

  async getEntries(docIds: readonly string[]): Promise<Map<string, DocumentSummaryEntry>> {
    const own: string[] = [];
    const live: string[] = [];
    for (const docId of docIds) (this.touched.has(docId) ? own : live).push(docId);
    const [fromInner, fromBase] = await Promise.all([
      own.length > 0 ? this.inner.getEntries(own) : new Map<string, DocumentSummaryEntry>(),
      live.length > 0 ? this.base.getEntries(live) : new Map<string, DocumentSummaryEntry>(),
    ]);
    const result = new Map<string, DocumentSummaryEntry>();
    for (const docId of docIds) {
      const entry = fromInner.get(docId) ?? fromBase.get(docId);
      if (entry) result.set(docId, entry);
    }
    return result;
  }

  async ensureAllEntries(): Promise<void> {
    await Promise.all([this.base.ensureAllEntries(), this.inner.ensureAllEntries()]);
  }

  async update(options?: VirtualViewUpdateOptions): Promise<void> {
    await this.base.update(options);
    if (options?.signal?.aborted) return;
    await this.inner.update(options);
  }

  /** Documents touched since `sinceTouch` whose base entry is hidden although the draft has none (deleted in the draft). */
  private hiddenWithoutEntry(sinceTouch: number, own: ReadonlyMap<string, DocumentSummaryEntry> | null): string[] {
    const out: string[] = [];
    for (const docId of this.touched.addedSince(sinceTouch)) {
      if (!(own ? own.get(docId) : this.inner.getEntry(docId))) out.push(docId);
    }
    return out;
  }

  // --- incremental reads (summary-backed views) ---
  // A position combines both summaries and the touched set:
  // generation = base generation, base seq, inner generation, touched version;
  // seq = inner seq. Entries are handed out without their sequence, so
  // readers do not checkpoint between the two sequences.

  getPosition(): SummaryStorePosition {
    const base = this.base.getPosition();
    const inner = this.inner.getPosition();
    return {
      generation: [base.generation, String(base.seq), inner.generation, String(this.touched.version())].join(SEP),
      seq: inner.seq,
    };
  }

  private splitPosition(position: SummaryStorePosition | null): {
    base: SummaryStorePosition;
    inner: SummaryStorePosition;
    touch: number;
  } | null {
    if (!position) return null;
    const parts = position.generation.split(SEP);
    if (parts.length === 1) {
      // A position of the live summary (a view copied from the live one, see
      // SqlViewIndex.copyFrom): everything the draft changed comes on top.
      return {
        base: position,
        inner: { generation: this.inner.getPosition().generation, seq: 0 },
        touch: -1,
      };
    }
    if (parts.length !== 4) return null;
    const baseSeq = Number(parts[1]);
    const touch = Number(parts[3]);
    if (!Number.isFinite(baseSeq) || !Number.isFinite(touch)) return null;
    return {
      base: { generation: parts[0], seq: baseSeq },
      inner: { generation: parts[2], seq: position.seq },
      touch,
    };
  }

  private combine(
    base: SummaryStoreChanges | null,
    inner: SummaryStoreChanges | null,
    touch: number,
    own: ReadonlyMap<string, DocumentSummaryEntry> | null = null,
    live: ReadonlyMap<string, DocumentSummaryEntry> | null = null,
  ): SummaryStoreChanges | null {
    if (!base || !inner) return null;
    const entries: DocumentSummaryEntry[] = [];
    const removed = new Set<string>();
    const seen = new Set<string>();
    for (const entry of base.entries) {
      if (!this.touched.has(entry.docId)) {
        entries.push(stripSeq(entry));
        seen.add(entry.docId);
      }
    }
    for (const docId of base.removedDocIds) {
      if (!this.touched.has(docId)) removed.add(docId);
    }
    for (const entry of inner.entries) entries.push(stripSeq(entry));
    for (const docId of inner.removedDocIds) {
      if (this.touched.has(docId)) {
        removed.add(docId);
        continue;
      }
      // Left the draft (committed or discarded): the live entry counts again.
      if (seen.has(docId)) continue;
      const entry = live ? live.get(docId) : this.base.getEntry(docId);
      if (entry) entries.push(stripSeq(entry));
      else removed.add(docId);
    }
    for (const docId of this.hiddenWithoutEntry(touch, own)) removed.add(docId);
    return { ...this.getPosition(), entries, removedDocIds: [...removed] };
  }

  getChangesSince(position: SummaryStorePosition | null): SummaryStoreChanges | null {
    const parts = this.splitPosition(position);
    if (!parts) return null;
    return this.combine(this.base.getChangesSince(parts.base), this.inner.getChangesSince(parts.inner), parts.touch);
  }

  async readChangesSince(position: SummaryStorePosition | null): Promise<SummaryStoreChanges | null> {
    const parts = this.splitPosition(position);
    if (!parts) return null;
    const [base, inner, own] = await Promise.all([
      this.base.readChangesSince(parts.base),
      this.inner.readChangesSince(parts.inner),
      this.inner.getEntries(this.touched.addedSince(parts.touch)),
    ]);
    const left = inner ? inner.removedDocIds.filter((docId) => !this.touched.has(docId)) : [];
    const live = left.length > 0 ? await this.base.getEntries(left) : null;
    return this.combine(base, inner, parts.touch, own, live);
  }

  /** No narrowed table scan for drafts: views read every entry (see getAllEntries). */
  async tableCondition(
    _filter: MindooDBAppExpression | null,
    _idPrefixes: readonly string[] | undefined,
    _text?: FulltextSqlSource | null,
  ): Promise<{ sql: string; params: SqliteValue[] } | null> {
    return null;
  }

  /** `null`: the entries of the two summaries have no common write order. */
  async openEntriesInWriteOrder(): Promise<AsyncIterable<DocumentSummaryEntry> | null> {
    return null;
  }

  // --- SQL ---

  /** The virtual key the summary table serves the combined rows under. */
  getCachePrefix(): string {
    return `${this.inner.getCachePrefix()}#overlay`;
  }

  /** Touched-set version whose documents are in the table's mask. */
  private maskedVersion = 0;
  /** The comparison of the mask of earlier sessions with the touched set (once). */
  private maskCheck: Promise<void> | null = null;

  /** Documents that left the draft while this was not open are still masked: show their live rows again. */
  private async dropStaleMask(table: SummaryTable): Promise<void> {
    try {
      const key = this.inner.getCachePrefix();
      const stale = ((await table.listMask?.(key)) ?? []).filter((docId) => !this.touched.has(docId));
      if (stale.length > 0) await table.removeMask?.(key, stale);
    } catch (error) {
      this.maskCheck = null;
      throw error;
    }
  }

  async syncTable(): Promise<SummaryTable | null> {
    const [base, inner] = await Promise.all([this.base.syncTable(), this.inner.syncTable()]);
    if (!base || !inner || base !== inner || typeof base.registerOverlay !== "function" || typeof base.addMask !== "function") {
      return null;
    }
    await (this.maskCheck ??= this.dropStaleMask(base));
    const version = this.touched.version();
    if (version !== this.maskedVersion) {
      await base.addMask(this.inner.getCachePrefix(), this.touched.addedSince(this.maskedVersion));
      this.maskedVersion = version;
    }
    base.registerOverlay(this.getCachePrefix(), this.base.getCachePrefix(), this.inner.getCachePrefix());
    return base;
  }

  /**
   * Documents left the draft (committed or discarded; already out of the
   * touched set): drop the draft's entries of them and show the live rows
   * again.
   */
  async forget(docIds: readonly string[]): Promise<void> {
    // Before the restore, the entries of earlier sessions are not known yet.
    await this.inner.ensureRestored();
    for (const docId of docIds) this.inner.removeDocument(docId);
    const table = await this.inner.syncTable();
    if (table?.removeMask) {
      await table.removeMask(this.inner.getCachePrefix(), docIds);
    }
    // The mask was rebuilt from a smaller set: add from the start next time.
    this.maskedVersion = -1;
  }

  // --- writes (the draft's own documents) ---

  prepareDocument(
    docId: string,
    doc: { getData(): Record<string, unknown>; getLastModified(): number; getDecryptionKeyId(): string | null },
    changeSeq: number,
  ): void {
    this.inner.prepareDocument(docId, doc, changeSeq);
  }

  removeDocument(docId: string): void {
    this.inner.removeDocument(docId);
  }

  reset(): void {
    this.inner.reset();
  }

  // --- persistence: the inner summary's ---

  attachCache(cacheManager: CacheManager, cachePrefix: string, options?: { useTable?: boolean }): void {
    this.inner.attachCache(cacheManager, cachePrefix, options);
  }

  hasDirtyState(): boolean {
    return this.inner.hasDirtyState();
  }

  clearDirty(): void {
    this.inner.clearDirty();
  }

  discardDirtyState(): void {
    this.inner.discardDirtyState();
  }

  flushToCache(store: LocalCacheStore, options?: { force?: boolean }): Promise<number> {
    return this.inner.flushToCache(store, options);
  }

  /** The database the draft summary belongs to (for diagnostics). */
  static isDraftSummary(store: unknown): store is DraftSummaryStore {
    return store instanceof DraftSummaryStore;
  }
}

function stripSeq(entry: DocumentSummaryEntry): DocumentSummaryEntry {
  if (entry.updateSeq === undefined) return entry;
  const { updateSeq: _seq, ...rest } = entry;
  return rest;
}

export type { MindooDB };
