import type { CacheManager, ICacheable } from "../cache/CacheManager";
import type { FulltextSqlSource, FulltextTable } from "../cache/FulltextTable";
import type { LocalCacheStore } from "../cache/LocalCacheStore";
import type { DocumentFullTextIndex } from "../indexing/fulltext/DocumentFullTextIndex";
import { DEFAULT_NEAR_LIMIT, type VectorHit, type VectorSearch } from "../indexing/fulltext/VectorIndex";
import type {
  FulltextConfig,
  FulltextCoverage,
  FulltextSearchHit,
  FulltextSearchOptions,
  FulltextSearchResult,
  ResolvedFulltextConfig,
} from "../indexing/fulltext/types";
import type { VirtualViewUpdateOptions } from "../indexing/virtualviews/IVirtualViewDataProvider";
import type { ProcessChangesCursor } from "../types";
import type { DraftTouchedSet } from "./DraftSummaryStore";

/**
 * The full-text index of a database opened in a draft (docs/drafts.md):
 * the live database's index for every document the draft did not change,
 * and an own index (`inner`) of the documents it changed.
 *
 * - In memory: both engines are searched; hits of touched documents come
 *   from the draft's engine only.
 * - In SQL (FTS5): the live index's matches without the documents in the
 *   table's mask (`fts_mask`, the touched set), plus the draft index's.
 *
 * Scores come from the index that found a document (bm25 or MiniSearch
 * over its own documents), so the order of a few draft hits among many
 * live ones can differ slightly from a single index over everything.
 */
export class DraftFullTextIndex implements ICacheable {
  private maskedVersion = 0;
  /** The comparison of the mask of earlier sessions with the touched set (once). */
  private maskCheck: Promise<void> | null = null;

  constructor(
    private readonly base: DocumentFullTextIndex,
    private readonly inner: DocumentFullTextIndex,
    private readonly touched: DraftTouchedSet,
  ) {}

  getInnerIndex(): DocumentFullTextIndex {
    return this.inner;
  }

  getBaseIndex(): DocumentFullTextIndex {
    return this.base;
  }

  // --- configuration: the live index's (a draft cannot change it) ---

  getConfig(): ResolvedFulltextConfig {
    return this.base.getConfig();
  }

  getConfigFingerprint(): string {
    return this.base.getConfigFingerprint();
  }

  isEnabled(): boolean {
    return this.base.isEnabled();
  }

  isActive(): boolean {
    return this.base.isActive();
  }

  hasVectors(field: string): boolean {
    return this.base.hasVectors(field);
  }

  setConfig(config?: FulltextConfig): void {
    this.base.setConfig(config);
    this.inner.setConfig(config);
  }

  async ensureConfigLoaded(): Promise<ResolvedFulltextConfig> {
    await this.inner.ensureConfigLoaded();
    return this.base.ensureConfigLoaded();
  }

  getCoverage(): FulltextCoverage {
    return this.base.getCoverage() === "full" && this.inner.getCoverage() === "full" ? "full" : "rebuilding";
  }

  getSize(): number {
    return this.base.getSize() + this.inner.getSize();
  }

  getCursor(): ProcessChangesCursor | null {
    return this.inner.getCursor();
  }

  getFieldNames(): string[] {
    return [...new Set([...this.base.getFieldNames(), ...this.inner.getFieldNames()])];
  }

  async update(options?: VirtualViewUpdateOptions): Promise<void> {
    await this.base.update(options);
    if (options?.signal?.aborted) return;
    await this.inner.update(options);
  }

  // --- search ---

  private merge(base: FulltextSearchHit[], own: FulltextSearchHit[], limit: number | undefined): FulltextSearchHit[] {
    const hits = base.filter((hit) => !this.touched.has(hit.docId)).concat(own);
    hits.sort((a, b) => b.score - a.score || (a.docId < b.docId ? -1 : a.docId > b.docId ? 1 : 0));
    return limit === undefined ? hits : hits.slice(0, limit);
  }

  /** Options for the live index: enough hits to fill the limit after dropping touched documents. */
  private baseOptions(options?: FulltextSearchOptions): FulltextSearchOptions | undefined {
    if (options?.limit === undefined) return options;
    return { ...options, limit: options.limit + this.touched.ids().length };
  }

  async search(query: string, options?: FulltextSearchOptions & VirtualViewUpdateOptions): Promise<FulltextSearchResult> {
    await this.update(options);
    if (!this.isEnabled()) {
      // The live index throws the usual "not enabled" error.
      return this.base.search(query, options);
    }
    return { hits: await this.searchHits(query, options), coverage: this.getCoverage() };
  }

  async searchHits(query: string, options?: FulltextSearchOptions): Promise<FulltextSearchHit[]> {
    const [base, own] = await Promise.all([
      this.base.searchHits(query, this.baseOptions(options)),
      this.inner.searchHits(query, options),
    ]);
    return this.merge(base, own, options?.limit);
  }

  async nearest(search: VectorSearch, among: Iterable<string> | null = null): Promise<VectorHit[]> {
    const limit = search.limit ?? DEFAULT_NEAR_LIMIT;
    const all = among ? [...among] : null;
    const [base, own] = await Promise.all([
      // Enough to fill the limit after dropping touched documents.
      all
        ? this.base.nearest(search, all.filter((docId) => !this.touched.has(docId)))
        : this.base.nearest({ ...search, limit: limit + this.touched.ids().length }),
      this.inner.nearest(search, all),
    ]);
    const hits = base.filter((hit) => !this.touched.has(hit.docId)).concat(own);
    hits.sort((a, b) => b.nearness - a.nearness || (a.docId < b.docId ? -1 : a.docId > b.docId ? 1 : 0));
    return hits.slice(0, limit);
  }

  searchSync(query: string, options?: FulltextSearchOptions): FulltextSearchResult {
    const base = this.base.searchSync(query, this.baseOptions(options));
    const own = this.inner.searchSync(query, options);
    return { hits: this.merge(base.hits, own.hits, options?.limit), coverage: this.getCoverage() };
  }

  async sqlSource(query: string, options?: FulltextSearchOptions): Promise<FulltextSqlSource | "none" | null> {
    const table = this.inner.getTable();
    if (!table || table !== this.base.getTable() || typeof table.overlaySqlSource !== "function" || typeof table.addMask !== "function") {
      return null;
    }
    const [base, own] = await Promise.all([this.base.sqlSource(query, options), this.inner.sqlSource(query, options)]);
    if (base === null || own === null) return null;
    if (base === "none" && own === "none") return "none";
    await this.syncMask();
    return table.overlaySqlSource(base === "none" ? null : base, own === "none" ? null : own, this.inner.getCachePrefix());
  }

  /** Documents that left the draft while this was not open are still masked: show their live rows again. */
  private async dropStaleMask(table: FulltextTable): Promise<void> {
    try {
      const key = this.inner.getCachePrefix();
      const stale = ((await table.listMask?.(key)) ?? []).filter((docId) => !this.touched.has(docId));
      if (stale.length > 0) await table.removeMask?.(key, stale);
    } catch (error) {
      this.maskCheck = null;
      throw error;
    }
  }

  /** Put the documents touched since the last call into the table's mask. */
  private async syncMask(): Promise<void> {
    const table = this.inner.getTable();
    if (!table?.addMask) return;
    await (this.maskCheck ??= this.dropStaleMask(table));
    const version = this.touched.version();
    if (version === this.maskedVersion) return;
    await table.addMask(this.inner.getCachePrefix(), this.touched.addedSince(this.maskedVersion));
    this.maskedVersion = version;
  }

  /** Documents left the draft (already out of the touched set): drop them from the draft's index and mask. */
  async forget(docIds: readonly string[]): Promise<void> {
    // Before the restore, the documents of earlier sessions are not known yet.
    await this.inner.ensureRestored();
    for (const docId of docIds) this.inner.removeDocument(docId);
    const table = this.inner.getTable();
    if (table?.removeMask) await table.removeMask(this.inner.getCachePrefix(), docIds);
    this.maskedVersion = -1;
  }

  // --- writes and persistence: the draft's own index ---

  removeDocument(docId: string): void {
    this.inner.removeDocument(docId);
  }

  reset(): void {
    this.inner.reset();
  }

  attachCache(cacheManager: CacheManager, cachePrefix: string, options?: { useTable?: boolean }): void {
    this.inner.attachCache(cacheManager, cachePrefix, options);
  }

  getCachePrefix(): string {
    return this.inner.getCachePrefix();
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
}
