import { BatchSize } from "../BatchSize";
import type { MindooDB, MindooDoc, ProcessChangesCursor } from "../../types";
import type { LocalCacheStore } from "../../cache/LocalCacheStore";
import type { CacheManager, ICacheable } from "../../cache/CacheManager";
import type { VirtualViewUpdateOptions } from "../virtualviews/IVirtualViewDataProvider";
import { DB_SETUP_DOC_ID } from "../summary/types";
import type {
  AttachmentTextExtractor,
  FulltextConfig,
  FulltextCoverage,
  FulltextMetaPayload,
  FulltextSearchHit,
  FulltextSearchOptions,
  FulltextSearchResult,
  ResolvedFulltextConfig,
} from "./types";
import {
  FULLTEXT_ATTACHMENT_FIELD,
  FULLTEXT_SETUP_FIELD,
  computeFulltextConfigFingerprint,
  resolveFulltextConfig,
  sanitizeFulltextConfig,
  wantsFulltextIndex,
} from "./types";
import { extractFulltextFields } from "./extractFulltextText";
import { MiniSearchAdapter, type SearchEngineAdapter } from "./SearchEngineAdapter";
import { TableSearchEngine } from "./TableSearchEngine";
import { getFulltextTable, type FulltextSqlSource, type FulltextTable, type FulltextVectorRow } from "../../cache/FulltextTable";
import { extractVectorRows, VectorIndex, type VectorHit, type VectorSearch } from "./VectorIndex";

/**
 * Index builds read every document once: keep what they materialize out of
 * the persistent document cache (see IterateChangesOptions.persistLoadedDocuments).
 */
/** Full-text fields of a document extracted in a materialization worker. */
interface PreparedFulltext {
  fields: Record<string, string>;
  attachmentText: string | null;
  vectors: FulltextVectorRow[];
}

const SCAN = { persistLoadedDocuments: false } as const;

/**
 * Attachments above this size are skipped during text extraction: they
 * would have to be fully materialized in memory, and extractable text
 * that large exceeds any sensible per-field cap anyway.
 */
const MAX_ATTACHMENT_EXTRACT_BYTES = 16 * 1024 * 1024;

/**
 * The document full-text index: a changefeed-maintained, encrypted-at-rest
 * search index over extracted document text (see docs/fulltext-search.md).
 *
 * Sits next to the {@link DocumentSummaryStore} as a second derived index:
 * same changefeed pipeline (cursor, resumable backfill, config
 * fingerprint), same encrypted persistence through the tenant's
 * {@link LocalCacheStore}, same `dbsetup` reconciliation (field
 * `fulltextSetup`). Unlike the summary it is OPT-IN (`enabled: true`);
 * text is extracted from the materialized documents the changefeed yields
 * anyway — including long-text and rich-text fields that must stay out of
 * the RAM-resident summary buffer.
 *
 * E2EE note: the index is built client-side from decrypted content, so
 * devices whose KeyBag lacks certain decryption keys index (and find)
 * fewer documents. Purge paths remove entries immediately so plaintext
 * tokens never outlive key revocation.
 */
export class DocumentFullTextIndex implements ICacheable {
  private readonly db: MindooDB;
  private readonly batch = new BatchSize();
  private config: ResolvedFulltextConfig;
  private configFingerprint: string;
  /**
   * `true` when the configuration came from code (constructor arg or
   * `setConfig`). Without an explicit configuration the index follows the
   * `fulltextSetup` field of the synced {@link DB_SETUP_DOC_ID} document.
   */
  private hasExplicitConfig: boolean;
  /** Whether the setup document was already consulted (once per instance). */
  private setupDocSeeded: boolean = false;

  private engine: SearchEngineAdapter;
  /** The vectors of the same documents (`config.vectors`); replaced together with the engine. */
  private vectors: VectorIndex;
  /** The cache holds no record of vectors (index in memory). */
  private vectorRecordRemoved = false;
  private cursor: ProcessChangesCursor | null = null;

  /**
   * Attachment text extractors, provided by the host environment (see
   * `MindooDB.registerAttachmentTextExtractor`). Read lazily so
   * registrations after index creation are honored for subsequently
   * indexed documents.
   */
  private readonly getAttachmentExtractors: () => AttachmentTextExtractor[];

  // --- persistence state ---
  private cacheManager: CacheManager | null = null;
  private cachePrefix: string | null = null;
  /**
   * SQLite FTS5 storage (see attachCache): the engine is a
   * TableSearchEngine and flushes write the changed documents instead of a
   * serialized engine.
   */
  private table: FulltextTable | null = null;
  private tableWrites: Promise<unknown> = Promise.resolve();
  private engineDirty: boolean = false;
  private metaDirty: boolean = false;
  /** True between a flush taking its snapshot and the CacheManager's clearDirty. */
  private flushHandledDirty: boolean = false;
  private restorePromise: Promise<void> | null = null;
  private restored: boolean = false;

  // --- backfill state (config changed while the index already has content) ---
  private needsBackfill: boolean = false;
  private backfillCursor: ProcessChangesCursor | null = null;
  /** Bumped by every scheduleBackfill, so a running backfill sees it was restarted. */
  private backfillGeneration: number = 0;

  /** Too many documents for an index in memory (`maxMemoryDocuments`): none is kept. */
  private overMemoryLimit: boolean = false;

  // --- single-flight update ---
  private updatePromise: Promise<void> | null = null;

  /** Only these documents are indexed (a draft's own index, see DraftFullTextIndex). */
  private readonly docFilter: ((docId: string) => boolean) | undefined;

  constructor(
    db: MindooDB,
    config?: FulltextConfig,
    options?: { getAttachmentExtractors?: () => AttachmentTextExtractor[]; docFilter?: (docId: string) => boolean }
  ) {
    this.db = db;
    this.docFilter = options?.docFilter;
    this.hasExplicitConfig = config !== undefined;
    this.config = resolveFulltextConfig(config);
    this.configFingerprint = computeFulltextConfigFingerprint(this.config);
    this.getAttachmentExtractors = options?.getAttachmentExtractors ?? (() => []);
    this.engine = this.createEngine();
    this.vectors = this.createVectors();
  }

  /**
   * A fresh engine. With a table, the stored documents are removed by the
   * next write unless `keepStored` (a restore continues them).
   */
  private createEngine(keepStored = false): SearchEngineAdapter {
    if (this.table) {
      const engine = new TableSearchEngine(this.config.language);
      if (!keepStored) engine.clear();
      return engine;
    }
    return new MiniSearchAdapter(this.config.language, this.config.include);
  }

  private createVectors(): VectorIndex {
    return new VectorIndex(this.config.vectors, this.table !== null);
  }

  private tableEngine(): TableSearchEngine | null {
    return this.table && this.engine instanceof TableSearchEngine ? this.engine : null;
  }

  // ---------------------------------------------------------------------------
  // Configuration
  // ---------------------------------------------------------------------------

  getConfig(): ResolvedFulltextConfig {
    return this.config;
  }

  getConfigFingerprint(): string {
    return this.configFingerprint;
  }

  /** Whether the configuration came from code (else from the setup document). */
  isConfigExplicit(): boolean {
    return this.hasExplicitConfig;
  }

  /** The SQLite table the index is kept in, or `null` (in memory). @internal */
  getTable(): FulltextTable | null {
    return this.table;
  }

  /** Whether there is an index to search: enabled, and not over `maxMemoryDocuments`. */
  isEnabled(): boolean {
    return this.config.enabled && !this.overMemoryLimit;
  }

  /** Whether the index has anything to do: words ({@link isEnabled}) or vectors. */
  isActive(): boolean {
    return wantsFulltextIndex(this.config) && !this.overMemoryLimit;
  }

  /** Whether the vectors of this field are indexed. */
  hasVectors(field: string): boolean {
    return !this.overMemoryLimit && this.config.vectors.includes(field);
  }

  /**
   * Replace the full-text configuration. When the fingerprint changes,
   * the engine is recreated (tokenizer/language and field extraction may
   * differ) and a resumable backfill re-indexes all documents on the next
   * `update()` run. Until the backfill finishes the index reports
   * `"rebuilding"` and serves the (growing) partial result.
   *
   * Calling this marks the configuration as explicit: the index stops
   * following the {@link DB_SETUP_DOC_ID} document.
   */
  setConfig(config?: FulltextConfig): void {
    this.hasExplicitConfig = true;
    this.applyConfig(config);
  }

  /** Shared config-swap logic for explicit and setup-document paths. */
  private applyConfig(config?: FulltextConfig): void {
    const resolved = resolveFulltextConfig(config);
    const fingerprint = computeFulltextConfigFingerprint(resolved);
    if (fingerprint === this.configFingerprint) {
      // Not part of the fingerprint; checked by the next update run.
      this.config = { ...this.config, maxMemoryDocuments: resolved.maxMemoryDocuments };
      return;
    }
    const hadContent = this.engine.getDocumentCount() > 0 || this.cursor !== null;
    this.config = resolved;
    this.configFingerprint = fingerprint;
    // Unlike the summary the engine state is tokenizer-dependent, so a
    // config change always starts over with a fresh engine.
    this.engine = this.createEngine();
    this.vectors = this.createVectors();
    this.engineDirty = true;
    if (hadContent && wantsFulltextIndex(this.config)) {
      this.scheduleBackfill();
    }
    this.metaDirty = true;
    this.cacheManager?.markDirty();
  }

  private scheduleBackfill(): void {
    this.needsBackfill = true;
    this.backfillCursor = null;
    this.backfillGeneration++;
  }

  /**
   * Adopt the configuration from the synced {@link DB_SETUP_DOC_ID}
   * document (its `fulltextSetup` field) unless an explicit configuration
   * was provided in code. Runs once per instance, BEFORE the persisted
   * state is restored, so the fingerprint comparison on restore already
   * sees the setup-document configuration.
   */
  private async seedConfigFromSetupDoc(): Promise<void> {
    if (this.setupDocSeeded || this.hasExplicitConfig) {
      this.setupDocSeeded = true;
      return;
    }
    this.setupDocSeeded = true;
    await this.reloadConfigFromSetupDoc();
  }

  /** Fresh read of the setup document (no-op with an explicit config). */
  private async reloadConfigFromSetupDoc(): Promise<void> {
    if (this.hasExplicitConfig) {
      return;
    }
    try {
      const doc = await this.db.getDocument(DB_SETUP_DOC_ID);
      const config = sanitizeFulltextConfig(doc.getData()[FULLTEXT_SETUP_FIELD]);
      this.applyConfig(config);
    } catch {
      // No setup document (or not readable) → keep the current config.
    }
  }

  /**
   * Make sure the effective configuration is settled: consults the
   * {@link DB_SETUP_DOC_ID} document once (unless the config was provided
   * in code) and returns the resolved configuration.
   */
  async ensureConfigLoaded(): Promise<ResolvedFulltextConfig> {
    await this.seedConfigFromSetupDoc();
    return this.config;
  }

  /**
   * `"full"` when the index reflects the current configuration,
   * `"rebuilding"` while a configuration-change backfill is in progress.
   */
  getCoverage(): FulltextCoverage {
    return this.needsBackfill ? "rebuilding" : "full";
  }

  // ---------------------------------------------------------------------------
  // Reads
  // ---------------------------------------------------------------------------

  getSize(): number {
    return this.engine.getDocumentCount();
  }

  getCursor(): ProcessChangesCursor | null {
    return this.cursor;
  }

  /** Index field names currently known (document paths + `_attachments`). */
  getFieldNames(): string[] {
    return this.engine.getFieldNames();
  }

  /**
   * Full-text search. Brings the index up to date first (same catch-up
   * semantics as queries against the summary buffer), then returns
   * matching documents best-score-first.
   *
   * @throws Error when full-text indexing is not enabled for this
   *   database (neither via `fulltextSetup` nor an explicit config).
   */
  async search(
    query: string,
    options?: FulltextSearchOptions & VirtualViewUpdateOptions
  ): Promise<FulltextSearchResult> {
    await this.update(options);
    if (!this.isEnabled()) {
      throw new Error(
        `Full-text search is not enabled for this database. ` +
        `Enable it via setFulltextSetup({ enabled: true }) or pass an explicit config to getFullTextIndex().`
      );
    }
    return {
      hits: await this.searchHits(query, options),
      coverage: this.getCoverage(),
    };
  }

  /**
   * Search without a catch-up run (like {@link searchSync}), also when the
   * index is kept in SQLite: changes not written yet are written first.
   */
  async searchHits(query: string, options?: FulltextSearchOptions): Promise<FulltextSearchHit[]> {
    const engine = this.tableEngine();
    if (!engine) {
      return this.engine.search(query, options);
    }
    await this.syncTable();
    return engine.searchAsync(this.table!, this.getCachePrefix(), query, options);
  }

  /**
   * The matches of a search as an SQL subquery, for answering a query with
   * a text clause in one SQL statement together with the summary table:
   * `null` when the index is not kept in a SQLite table that offers it,
   * `"none"` when the search can match nothing. Writes pending changes to
   * the table first (like {@link searchHits}).
   */
  async sqlSource(query: string, options?: FulltextSearchOptions): Promise<FulltextSqlSource | "none" | null> {
    const engine = this.tableEngine();
    const table = this.table;
    if (!engine || !table || typeof table.sqlSource !== "function") return null;
    await this.syncTable();
    const match = engine.matchExpression(query, options);
    if (match === null) return "none";
    return table.sqlSource(this.getCachePrefix(), match);
  }

  /**
   * The documents with the nearest vectors, best first, without a catch-up
   * run; only of `among` when given.
   */
  async nearest(search: VectorSearch, among: Iterable<string> | null = null): Promise<VectorHit[]> {
    if (!this.table) return this.vectors.nearest(search, among, null);
    if (typeof this.table.readVectorBits !== "function" || typeof this.table.readVectors !== "function") {
      throw new Error("The full-text table of this cache store cannot store vectors.");
    }
    await this.syncTable();
    return this.vectors.nearest(search, among, { table: this.table, indexKey: this.getCachePrefix() });
  }

  /**
   * Search without a catch-up run — evaluates against the current index
   * state. Used by the query engine, which coordinates update passes
   * itself.
   */
  searchSync(query: string, options?: FulltextSearchOptions): FulltextSearchResult {
    return {
      hits: this.engine.search(query, options),
      coverage: this.getCoverage(),
    };
  }

  // ---------------------------------------------------------------------------
  // Incremental update
  // ---------------------------------------------------------------------------

  /**
   * Bring the index up to date with the changefeed. Restores persisted
   * state on first use, then consumes `iterateChangesSince` from the
   * saved cursor and finally works down a pending configuration backfill.
   * While the configuration wants neither words nor vectors this is a cheap no-op
   * (one setup-document read to detect a later enable).
   *
   * Accepts the same batching/progress/cancellation options as summary
   * updates; an interrupted run resumes from the saved cursors. Calls are
   * single-flight: concurrent callers share one run. A caller that finds a
   * run in flight waits for it and then starts a follow-up run when the
   * changefeed moved on meanwhile (same contract as the summary store), so
   * the promise never resolves on a state older than the call.
   */
  async update(options?: VirtualViewUpdateOptions): Promise<void> {
    if (this.updatePromise) {
      while (this.updatePromise) {
        try {
          await this.updatePromise;
        } catch {
          // The follow-up run below reports its own errors.
        }
      }
      if (this.isCaughtUp()) {
        return;
      }
    }
    this.updatePromise = this.runUpdate(options).finally(() => {
      this.updatePromise = null;
    });
    return this.updatePromise;
  }

  /** Whether the last run consumed the whole changefeed and no backfill is pending. */
  private isCaughtUp(): boolean {
    if (!this.restored || this.needsBackfill || !wantsFulltextIndex(this.config)) {
      return false;
    }
    const remaining = this.db.countChangesSince?.(this.cursor, this.docFilter ? { docFilter: this.docFilter } : undefined);
    return remaining !== undefined && remaining === 0;
  }

  /**
   * Whether the database has too many documents for an index in memory. Then
   * the index is dropped, the persisted one as well: no purge would reach it
   * while it is not in use.
   */
  private async checkMemoryLimit(): Promise<boolean> {
    const limit = this.config.maxMemoryDocuments;
    const over =
      !this.table &&
      limit > 0 &&
      (this.db.countChangesSince?.(null, this.docFilter ? { docFilter: this.docFilter } : undefined) ?? 0) > limit;
    if (over === this.overMemoryLimit) {
      return over;
    }
    this.overMemoryLimit = over;
    this.engine = this.createEngine();
    this.vectors = this.createVectors();
    this.cursor = null;
    this.needsBackfill = false;
    this.backfillCursor = null;
    this.restored = false;
    this.restorePromise = null;
    this.discardDirtyState();
    const store = over ? this.cacheManager?.getStore() : undefined;
    if (store) {
      const prefix = this.getCachePrefix();
      await store.delete("fulltext", `${prefix}/engine`).catch(() => undefined);
      await store.delete("fulltext", `${prefix}/vectors`).catch(() => undefined);
      await store.delete("fulltext", `${prefix}/meta`).catch(() => undefined);
    }
    return over;
  }

  private async runUpdate(options?: VirtualViewUpdateOptions): Promise<void> {
    await this.seedConfigFromSetupDoc();

    if (!wantsFulltextIndex(this.config)) {
      // Disabled: don't touch the changefeed (that would materialize
      // documents for nothing). Re-check the setup document so an enable
      // arriving via sync is picked up by the next update call.
      await this.reloadConfigFromSetupDoc();
      if (!wantsFulltextIndex(this.config)) {
        return;
      }
    }

    if (await this.checkMemoryLimit()) {
      // As above: the changefeed is not read, so look for a changed limit here.
      await this.reloadConfigFromSetupDoc();
      if (!wantsFulltextIndex(this.config) || (await this.checkMemoryLimit())) {
        return;
      }
    }

    await this.ensureRestored();

    this.batch.start(options, 100);
    const onProgress = options?.onProgress;
    const signal = options?.signal;

    const countAfter = (cursor: ProcessChangesCursor | null): number =>
      this.db.countChangesSince?.(cursor, this.docFilter ? { docFilter: this.docFilter } : undefined) ?? 0;

    const total = onProgress
      ? countAfter(this.cursor) + (this.needsBackfill ? countAfter(this.backfillCursor) : 0)
      : 0;

    let processed = 0;
    let processedInBatch = 0;

    // Returns true when the run should stop after the current batch.
    const stopRequested = (): boolean => {
      const callbackStop =
        onProgress?.({ processed, total, origin: "fulltext", phase: "fulltext" }) === false;
      return callbackStop || signal?.aborted === true;
    };

    if (signal?.aborted) {
      return;
    }

    // Pass 1: incremental changefeed consumption from the main cursor.
    for await (const { doc, cursor, prepared } of this.db.iterateChangesSince(this.cursor, this.scanOptions())) {
      if (prepared) this.applyPrepared(doc.getId(), prepared as PreparedFulltext);
      else await this.applyDocument(doc.getId(), doc as MindooDoc);
      this.cursor = cursor;
      processed++;
      processedInBatch++;

      if (processedInBatch >= this.batch.size) {
        processedInBatch = 0;
        this.cacheManager?.markDirty();
        this.batch.applied();
        if (stopRequested()) {
          return;
        }
        this.batch.next();
      }
      if (!wantsFulltextIndex(this.config)) {
        // A dbsetup change in the feed disabled the index: stop consuming.
        return;
      }
    }

    // Pass 2: configuration backfill (re-index everything with the new
    // config/engine). The feed yields each document's latest state once,
    // so plain re-adds converge; docs changing mid-backfill are
    // re-processed by the next pass 1 anyway. A config change during the
    // backfill (setConfig, or the setup doc in the feed) schedules a new one
    // from the start; the loop then restarts instead of finishing the old
    // one and clearing needsBackfill with the earlier docs not re-indexed.
    while (this.needsBackfill) {
      const generation = this.backfillGeneration;
      let restarted = false;
      for await (const { doc, cursor, prepared } of this.db.iterateChangesSince(this.backfillCursor, this.scanOptions())) {
        if (prepared) this.applyPrepared(doc.getId(), prepared as PreparedFulltext);
        else await this.applyDocument(doc.getId(), doc as MindooDoc);
        if (generation !== this.backfillGeneration) {
          restarted = true;
          break;
        }
        this.backfillCursor = cursor;
        processed++;
        processedInBatch++;

        if (processedInBatch >= this.batch.size) {
          processedInBatch = 0;
          this.cacheManager?.markDirty();
          this.batch.applied();
          if (stopRequested()) {
            return;
          }
          this.batch.next();
        }
        if (!wantsFulltextIndex(this.config)) {
          return;
        }
      }
      if (!restarted) {
        this.needsBackfill = false;
        this.backfillCursor = null;
        this.metaDirty = true;
      }
    }

    this.cacheManager?.markDirty();
    if (onProgress) {
      onProgress({ processed, total, origin: "fulltext", phase: "fulltext" });
    }
  }

  /** Scan options; with a materialization pool, documents are extracted in workers (bulkFulltext). */
  private scanOptions() {
    return {
      ...SCAN,
      ...(this.docFilter ? { docFilter: this.docFilter } : {}),
      bulkFulltext: {
        config: this.config,
        extractors: this.config.enabled && this.config.attachments && this.getAttachmentExtractors().length > 0,
      },
    };
  }

  /** A document extracted in a worker (see scanOptions); like the end of applyDocument. */
  private applyPrepared(docId: string, prepared: PreparedFulltext): void {
    const fields = { ...prepared.fields };
    if (prepared.attachmentText !== null) {
      fields[FULLTEXT_ATTACHMENT_FIELD] = prepared.attachmentText;
    }
    this.index(docId, fields, prepared.vectors);
  }

  /** Replace what is indexed of a document; without fields and vectors it is removed. */
  private index(docId: string, fields: Record<string, string>, vectors: FulltextVectorRow[]): void {
    if (this.vectors.put(docId, vectors)) {
      this.markEngineDirty();
    }
    if (Object.keys(fields).length > 0) {
      this.engine.add(docId, fields);
      this.markEngineDirty();
    } else if (this.engine.has(docId)) {
      this.engine.remove(docId);
      this.markEngineDirty();
    }
  }

  private async applyDocument(docId: string, doc: MindooDoc): Promise<void> {
    if (docId === DB_SETUP_DOC_ID) {
      // The setup document configures the index instead of appearing in
      // it. Config changes (also arriving via sync) recreate the engine
      // and schedule a backfill; a deleted setup document falls back to
      // the default (disabled) config.
      if (!this.hasExplicitConfig) {
        const config = doc.isDeleted()
          ? undefined
          : sanitizeFulltextConfig(doc.getData()[FULLTEXT_SETUP_FIELD]);
        this.applyConfig(config);
      }
      this.index(docId, {}, []);
      return;
    }

    if (doc.isDeleted()) {
      this.index(docId, {}, []);
      return;
    }

    const data = doc.getData() as Record<string, unknown>;
    const vectors = extractVectorRows(data, this.config.vectors);
    const fields = this.config.enabled ? extractFulltextFields(data, this.config) : {};
    const attachmentText = this.config.enabled ? await this.collectAttachmentText(doc) : null;
    if (attachmentText !== null) {
      fields[FULLTEXT_ATTACHMENT_FIELD] = attachmentText;
    }
    this.index(docId, fields, vectors);
  }

  /**
   * Collect the searchable text of a document's attachments into the
   * synthetic {@link FULLTEXT_ATTACHMENT_FIELD} (capped at
   * `maxFieldBytes` like every other index field). Two sources feed it:
   *
   * 1. **Persisted extraction results** (`extractedText` on the
   *    attachment entry, written via
   *    `MindooDoc.setAttachmentExtractedText()`, e.g. by Haven's OCR
   *    service). These are always indexed — the text is already there,
   *    costs nothing, and is obviously meant to be searchable.
   * 2. **Registered extractors** (cheap formats: plain text, PDF text
   *    layer, Office) — only when `config.attachments` is enabled, and
   *    only for attachments without a persisted result (a persisted
   *    "failed"/"skipped" marker also suppresses the extractor run).
   *
   * Extraction failures skip the attachment — a broken PDF must never
   * stall the changefeed pipeline.
   */
  private async collectAttachmentText(doc: MindooDoc): Promise<string | null> {
    if (typeof doc.getAttachments !== "function") {
      return null;
    }
    const attachments = doc.getAttachments();
    if (attachments.length === 0) {
      return null;
    }
    const extractors = this.config.attachments ? this.getAttachmentExtractors() : [];

    const parts: string[] = [];
    let budget = this.config.maxFieldBytes;
    for (const attachment of attachments) {
      if (budget <= 0) {
        break;
      }

      // Source 1: persisted extraction result at the attachment entry.
      if (typeof attachment.extractedText === "string") {
        const persisted = attachment.extractedText;
        if (persisted.trim().length > 0) {
          const clipped = persisted.length > budget ? persisted.slice(0, budget) : persisted;
          parts.push(clipped);
          budget -= clipped.length;
        }
        continue;
      }
      if (attachment.extractionStatus !== undefined) {
        // "failed"/"skipped" marker without text: deliberate outcome —
        // don't burn extractor time on it.
        continue;
      }

      // Source 2: registered extractors (config.attachments only).
      if (extractors.length === 0) {
        continue;
      }
      if (attachment.size > MAX_ATTACHMENT_EXTRACT_BYTES) {
        continue;
      }
      const extractor = extractors.find((candidate) =>
        candidate.supports(attachment.mimeType ?? "", attachment.fileName ?? "")
      );
      if (!extractor) {
        continue;
      }
      try {
        const bytes = await doc.getAttachment(attachment.attachmentId);
        const text = await extractor.extract(bytes, {
          mimeType: attachment.mimeType ?? "",
          fileName: attachment.fileName ?? "",
        });
        if (text && text.trim().length > 0) {
          const clipped = text.length > budget ? text.slice(0, budget) : text;
          parts.push(clipped);
          budget -= clipped.length;
        }
      } catch {
        // Skip unreadable/unsupported attachments; document fields are
        // still indexed.
      }
    }
    return parts.length > 0 ? parts.join(" ") : null;
  }

  /**
   * Drop a document's index entry immediately (called from the DB's purge
   * paths so extracted plaintext tokens never outlive key
   * revocation/purges; the changefeed tombstone would remove it anyway,
   * but only on the next update run).
   */
  removeDocument(docId: string): void {
    this.index(docId, {}, []);
    if (this.engineDirty) {
      this.cacheManager?.markDirty();
    }
  }

  /** Drop all indexed content and cursors (e.g. after the underlying store was cleared). */
  reset(): void {
    this.engine.clear();
    this.vectors = this.createVectors();
    this.cursor = null;
    this.needsBackfill = false;
    this.backfillCursor = null;
    this.engineDirty = true;
    this.metaDirty = true;
    this.cacheManager?.markDirty();
  }

  // ---------------------------------------------------------------------------
  // Persistence (ICacheable)
  // ---------------------------------------------------------------------------

  /**
   * Attach cache persistence. `cachePrefix` scopes all records of this
   * index (recommended: `<dbCachePrefix>/fulltext`). Registers with the
   * CacheManager for periodic flushing; the persisted state is restored
   * lazily on the first `update()` call.
   */
  attachCache(cacheManager: CacheManager, cachePrefix: string, options?: { useTable?: boolean }): void {
    this.cacheManager = cacheManager;
    this.cachePrefix = cachePrefix;
    const table = options?.useTable ? getFulltextTable(cacheManager.getStore()) : null;
    if (table && !this.table) {
      // Indexed so far in memory (attached late): index everything again into the table.
      const hadContent = this.engine.getDocumentCount() > 0 || this.cursor !== null;
      this.table = table;
      this.engine = this.createEngine(!hadContent);
      this.vectors = this.createVectors();
      if (hadContent) {
        this.cursor = null;
        this.needsBackfill = false;
        this.backfillCursor = null;
        this.engineDirty = true;
        this.metaDirty = true;
      }
    }
    cacheManager.register(this);
  }

  /** Write the changes not written yet to the table (table mode). */
  private async syncTable(): Promise<void> {
    await this.ensureRestored();
    if (this.tableEngine()?.hasPending()) {
      await this.writeTable(false);
    } else {
      await this.tableWrites;
    }
  }

  private writeTable(fromCacheManager: boolean): Promise<number> {
    const engine = this.tableEngine()!;
    const table = this.table!;
    const prefix = this.getCachePrefix();
    // Changes and meta are taken together, synchronously (see flushToCache).
    const taken = engine.takePending();
    const vectorIndex = this.vectors;
    const vectors = vectorIndex.takePending();
    const meta: FulltextMetaPayload = {
      cursor: this.cursor,
      configFingerprint: this.configFingerprint,
      needsBackfill: this.needsBackfill,
      backfillCursor: this.backfillCursor,
    };
    this.engineDirty = false;
    this.metaDirty = false;
    if (fromCacheManager) this.flushHandledDirty = true;
    const write = this.tableWrites.then(async () => {
      try {
        await table.write(prefix, {
          metaJson: JSON.stringify(meta),
          ...taken,
          ...(vectorIndex.fields.length > 0 ? { vectors: [...vectors] } : {}),
        });
      } catch (error) {
        engine.restorePending(taken);
        vectorIndex.restorePending(vectors);
        this.engineDirty = true;
        this.metaDirty = true;
        if (fromCacheManager) this.flushHandledDirty = false;
        throw error;
      }
      vectorIndex.confirmWrite(vectors);
      engine.setStoredCount(await table.count(prefix));
      return taken.upserts.length + taken.deletes.length + 1;
    });
    this.tableWrites = write.catch(() => undefined);
    return write;
  }

  getCachePrefix(): string {
    return this.cachePrefix ?? "fulltext";
  }

  hasDirtyState(): boolean {
    if (this.overMemoryLimit) return false;
    return this.engineDirty || this.metaDirty;
  }

  clearDirty(): void {
    if (this.flushHandledDirty) {
      // Follow-up of a flush that already took its snapshot: anything dirty
      // now changed during the flush and must stay dirty.
      this.flushHandledDirty = false;
      return;
    }
    this.discardDirtyState();
  }

  /**
   * Unconditionally drop all dirty markers (unlike {@link clearDirty}, which
   * after a flush only acknowledges that flush). Used when the persisted
   * records are about to be deleted and must not be rewritten.
   */
  discardDirtyState(): void {
    this.engineDirty = false;
    this.metaDirty = false;
    this.flushHandledDirty = false;
  }

  private markEngineDirty(): void {
    this.engineDirty = true;
    this.metaDirty = true;
  }

  async flushToCache(store: LocalCacheStore, _options?: { force?: boolean }): Promise<number> {
    if (this.overMemoryLimit) return 0;
    if (this.tableEngine()) {
      // Before the restore the engine does not know the stored documents.
      await this.ensureRestored();
      return this.writeTable(true);
    }
    // Snapshot engine and meta synchronously before the first await: both
    // records must describe the same state (a cursor ahead of the engine
    // would skip documents after a restore), and changes an update run makes
    // while the writes are in flight must stay dirty for the next flush.
    const prefix = this.getCachePrefix();
    const engineBytes = this.engineDirty ? this.engine.serialize() : null;
    const vectorBytes = this.engineDirty && this.vectors.fields.length > 0 ? this.vectors.serialize() : null;
    const meta: FulltextMetaPayload = {
      cursor: this.cursor,
      configFingerprint: this.configFingerprint,
      needsBackfill: this.needsBackfill,
      backfillCursor: this.backfillCursor,
    };
    this.engineDirty = false;
    this.metaDirty = false;
    this.flushHandledDirty = true;

    let written = 0;
    try {
      if (engineBytes) {
        await store.put("fulltext", `${prefix}/engine`, engineBytes);
        written++;
      }
      if (vectorBytes) {
        await store.put("fulltext", `${prefix}/vectors`, vectorBytes);
        written++;
      } else if (engineBytes && !this.vectorRecordRemoved) {
        // Those of an earlier configuration must not stay behind.
        await store.delete("fulltext", `${prefix}/vectors`);
      }
      if (engineBytes) this.vectorRecordRemoved = vectorBytes === null;
      await store.put("fulltext", `${prefix}/meta`, new TextEncoder().encode(JSON.stringify(meta)));
      written++;
    } catch (error) {
      // Nothing is lost: re-dirty the snapshot for the next attempt. The
      // CacheManager skips clearDirty on errors, so reset the handoff flag.
      if (engineBytes) {
        this.engineDirty = true;
      }
      this.metaDirty = true;
      this.flushHandledDirty = false;
      throw error;
    }
    return written;
  }

  /** Wait until the persisted state is restored. @internal Used by DraftFullTextIndex. */
  async ensureRestored(): Promise<void> {
    if (this.restored || !this.cacheManager) {
      this.restored = true;
      return;
    }
    if (!this.restorePromise) {
      this.restorePromise = this.restoreFromCache().then(() => this.pruneFiltered()).finally(() => {
        this.restored = true;
      });
    }
    return this.restorePromise;
  }

  /**
   * Drop restored documents the document filter does not accept any more: a
   * document left the draft (committed, discarded or purged) while this
   * index was not open. The changefeed does not report it.
   */
  private async pruneFiltered(): Promise<void> {
    const filter = this.docFilter;
    if (!filter) return;
    let docIds: string[];
    try {
      docIds = this.table
        ? ((await this.table.listDocIds?.(this.getCachePrefix())) ?? [])
        : [...new Set([...(this.engine.docIds?.() ?? []), ...this.vectors.docIds()])];
    } catch {
      this.reset();
      return;
    }
    for (const docId of docIds) {
      if (!filter(docId)) this.removeDocument(docId);
    }
  }

  /**
   * Restore persisted state. Unlike the summary, index content is only
   * usable when the config fingerprint matches exactly (tokenization is
   * config-dependent); a mismatch or unreadable blob starts empty and
   * schedules a full backfill instead.
   */
  private async restoreFromCache(): Promise<void> {
    const store = this.cacheManager?.getStore();
    if (!store) {
      return;
    }
    const prefix = this.getCachePrefix();

    if (this.table) {
      await this.restoreFromTable(this.table, prefix);
      return;
    }

    let meta: FulltextMetaPayload;
    try {
      const metaBytes = await store.get("fulltext", `${prefix}/meta`);
      if (!metaBytes) {
        return;
      }
      meta = JSON.parse(new TextDecoder().decode(metaBytes)) as FulltextMetaPayload;
    } catch {
      return;
    }

    if (meta.configFingerprint !== this.configFingerprint) {
      // Index was built with a different configuration/engine version:
      // start empty, re-index everything in the background.
      this.scheduleBackfill();
      this.metaDirty = true;
      return;
    }

    try {
      const engineBytes = await store.get("fulltext", `${prefix}/engine`);
      const vectorBytes = this.vectors.fields.length > 0 ? await store.get("fulltext", `${prefix}/vectors`) : null;
      if (engineBytes && (vectorBytes || this.vectors.fields.length === 0)) {
        this.engine.load(engineBytes);
        if (vectorBytes) this.vectors.restore(vectorBytes);
      } else if (meta.cursor) {
        // A position without the content it belongs to: index everything again.
        this.scheduleBackfill();
        this.markEngineDirty();
        return;
      }
    } catch {
      // A corrupt blob only loses the cached index; rebuild from the feed.
      this.engine = this.createEngine();
      this.vectors = this.createVectors();
      this.cursor = null;
      this.scheduleBackfill();
      this.metaDirty = true;
      return;
    }

    this.cursor = meta.cursor ?? null;

    if (meta.needsBackfill) {
      // Resume an interrupted backfill where it left off.
      this.needsBackfill = true;
      this.backfillCursor = meta.backfillCursor ?? null;
    }
  }

  /** Continue the index stored in the table (documents stay in SQLite). */
  private async restoreFromTable(table: FulltextTable, prefix: string): Promise<void> {
    let stored: { metaJson: string; fields: string[] } | null;
    let meta: FulltextMetaPayload;
    try {
      stored = await table.readMeta(prefix);
      if (!stored) {
        // Nothing in the table yet (or an index kept as a blob before):
        // the update run indexes everything.
        this.engine = this.createEngine();
        this.engineDirty = true;
        const store = this.cacheManager?.getStore();
        await store?.delete("fulltext", `${prefix}/engine`).catch(() => undefined);
        await store?.delete("fulltext", `${prefix}/meta`).catch(() => undefined);
        return;
      }
      meta = JSON.parse(stored.metaJson) as FulltextMetaPayload;
    } catch {
      this.engine = this.createEngine();
      this.engineDirty = true;
      return;
    }
    if (meta.configFingerprint !== this.configFingerprint) {
      // Tokens of another configuration: remove them, index everything again.
      this.engine = this.createEngine();
      this.engineDirty = true;
      this.metaDirty = true;
      return;
    }
    const engine = new TableSearchEngine(this.config.language);
    engine.restore(stored.fields, await table.count(prefix));
    this.engine = engine;
    this.cursor = meta.cursor ?? null;
    if (meta.needsBackfill) {
      this.needsBackfill = true;
      this.backfillCursor = meta.backfillCursor ?? null;
    }
  }
}
