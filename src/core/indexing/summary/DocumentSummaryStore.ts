import { BatchSize } from "../BatchSize";
import type { IterateChangesOptions, MindooDB, ProcessChangesCursor } from "../../types";
import type { LocalCacheStore } from "../../cache/LocalCacheStore";
import { isPreEpochFeedCursor } from "../../utils/feedCursor";
import type { CacheManager, ICacheable } from "../../cache/CacheManager";
import { getSummaryTable, type SummaryTable } from "../../cache/SummaryTable";
import type { FulltextSqlSource } from "../../cache/FulltextTable";
import type { SqliteValue } from "../../appendonlystores/sqlite/SqliteDriver";
import type { MindooDBAppExpression } from "../../expressions/types";
import { getReferencedFields } from "../../expressions";
import { compileIdPrefixes, compileSummaryFilter, type CompiledSqlCondition } from "./summarySql";
import type { VirtualViewUpdateOptions } from "../virtualviews/IVirtualViewDataProvider";
import type {
  DocumentSummaryEntry,
  ResolvedSummaryConfig,
  SummaryBucketPayload,
  SummaryConfig,
  SummaryCoverage,
  SummaryMetaPayload,
  SummaryJournalSegment,
  SummaryStoreChanges,
  SummaryStorePosition,
} from "./types";
import { generateRandomUuid, matchesAnyDocIdPrefix } from "../../utils/idGeneration";
import {
  computeSummaryConfigFingerprint,
  resolveSummaryConfig,
  sanitizeSummaryConfig,
  DB_SETUP_DOC_ID,
  SUMMARY_SETUP_FIELD,
} from "./types";
import { extractSummaryFields, isFieldPathCovered } from "./extractSummaryFields";
import { isLostPosition, restartSequence, type LostSequenceRange } from "../sequenceRestart";

/**
 * Index builds read every document once: keep what they materialize out of
 * the persistent document cache (see IterateChangesOptions.persistLoadedDocuments).
 */
const SCAN = { persistLoadedDocuments: false } as const;

const DEFAULT_BUCKET_COUNT = 64;
/** Rows read per call when the summary is restored from a SummaryTable. */
const TABLE_READ_PAGE = 5000;
/** Keep at most this many removals for delta readers (older readers rescan). */
const MAX_TOMBSTONES = 5000;
/**
 * Minimum time between periodic flushes while an update run is in progress.
 * A catch-up (initial replication, chunked sync ingest) dirties nearly every
 * bucket in every batch, so each flush would re-serialize the whole buffer;
 * the default CacheManager interval (5 s) would make that quadratic over a
 * long catch-up. Idle flushes and forced (shutdown) flushes are not deferred.
 */
const DEFAULT_MIN_FLUSH_INTERVAL_DURING_UPDATE_MS = 30000;
/**
 * Most documents prepared from local writes (see prepareDocument) kept until
 * an update run takes them. A larger backlog (auto-update off, a long bulk
 * import) drops the oldest: those are loaded from the store as before.
 */
const MAX_PREPARED_DOCUMENTS = 20000;

/** Summary fields of a document extracted when it was written locally. */
interface PreparedSummaryEntry {
  changeSeq: number;
  configFingerprint: string;
  fields: Record<string, unknown>;
  lastModified: number;
  decryptionKeyId: string | null;
}

/** Simple deterministic string hash (djb2) used for bucket assignment. */
function hashDocId(docId: string): number {
  let hash = 5381;
  for (let i = 0; i < docId.length; i++) {
    hash = ((hash << 5) + hash + docId.charCodeAt(i)) | 0;
  }
  return hash >>> 0;
}

/**
 * The document summary buffer: a changefeed-maintained, per-document map of
 * queryable field values (see docs/adhoc-queries.md).
 *
 * Ad-hoc queries and summary-backed views evaluate exclusively against this
 * store, so they never pay document materialization. The store is kept
 * up to date incrementally via `iterateChangesSince` (deleted/inaccessible
 * documents arrive as lightweight tombstones and are removed), persists in
 * encrypted buckets through the tenant's {@link LocalCacheStore}, and
 * survives configuration changes with a resumable backfill instead of any
 * document rewrite.
 */
export class DocumentSummaryStore implements ICacheable {
  private readonly db: MindooDB;
  private readonly batch = new BatchSize();
  private config: ResolvedSummaryConfig;
  private configFingerprint: string;
  /**
   * `true` when the configuration came from code (constructor arg or
   * `setConfig`). Without an explicit configuration the store follows the
   * `summarySetup` field of the synced {@link DB_SETUP_DOC_ID} document.
   */
  private hasExplicitConfig: boolean;
  /** Whether the setup document was already consulted (once per instance). */
  private setupDocSeeded: boolean = false;

  private entries: Map<string, DocumentSummaryEntry> = new Map();
  private cursor: ProcessChangesCursor | null = null;

  // --- modification sequence (delta reads, see getChangesSince) ---
  private generation: string = generateRandomUuid();
  private updateSeq: number = 0;
  /** [updateSeq, docId] in write order; may hold stale pairs (compacted lazily). */
  // Write log as two parallel arrays (seq, docId): one pair per write, so
  // no tuple array per entry (see getChangesSince).
  private seqLogSeqs: number[] = [];
  private seqLogDocIds: string[] = [];
  /** Shares repeated short field values between entries (see SummaryValueInterner). */
  private readonly interner = new SummaryValueInterner();
  private tombstones: Array<[number, string]> = [];
  /** Readers older than this seq cannot get all removals: they rescan. */
  private tombstoneHorizon: number = 0;
  /**
   * Sequence ranges a previous process may have handed out without
   * persisting them (it crashed after a reader saw them). On restore the
   * sequence jumps past such a range; readers positioned inside it rescan.
   */
  private lostSeqRanges: LostSequenceRange[] = [];

  // --- persistence state ---
  private cacheManager: CacheManager | null = null;
  private cachePrefix: string | null = null;
  /**
   * Whether the summary may keep its rows in the cache store's SummaryTable
   * (see attachCache). With a table, flushes write changed rows instead of
   * bucket snapshots and journal segments, and queries filter and sort in SQL.
   */
  private tableAllowed: boolean = false;
  /** The table holds exactly the entries in memory as of the last table write. */
  private tableInSync: boolean = false;
  /** JSON of the sort fields the table rows carry keys for (`null`: none usable). */
  private tableSortFields: string | null = null;
  /** Bucket/journal records of this summary may still exist (removed after the first full table write). */
  private legacyRecordsMayExist: boolean = true;
  /** Table writes, one after the other. */
  private tableWrites: Promise<unknown> = Promise.resolve();
  /**
   * Restored from a SummaryTable without reading the rows: `entries` holds
   * only the entries written since, `lazyRemoved` the documents removed
   * since. Queries read the rows they need from the table; whatever iterates
   * every entry calls {@link ensureAllEntries} first.
   */
  private lazy: boolean = false;
  private lazyRemoved: Set<string> = new Set();
  /** Number of rows in the table, as of the last table write (lazy mode; the table counts them). */
  private lazyCount: number = 0;
  private loadAllPromise: Promise<void> | null = null;
  private readonly bucketCount: number = DEFAULT_BUCKET_COUNT;
  /** Buckets changed since the last snapshot (rewritten by the next snapshot). */
  private dirtyBuckets: Set<number> = new Set();
  // Journal (see flushToCache): entries changed since the last flush.
  private journalPending: Map<string, DocumentSummaryEntry | null> = new Map();
  private pendingTombstones: Array<[number, string]> = [];
  /** Whether this instance wrote the current snapshot (else the next flush writes one). */
  private ownSnapshot: boolean = false;
  private journalEntriesSinceSnapshot: number = 0;
  private nextJournalSegment: number = 0;
  private readonly journalWriterId: string = generateRandomUuid().replace(/-/g, "").slice(0, 12);
  private metaDirty: boolean = false;
  /** Timestamp of the last completed (non-deferred) flush. */
  private lastFlushAt: number = 0;
  /**
   * Set by `flushToCache` once it has taken over the dirty state (or
   * deliberately deferred it), so the CacheManager's follow-up `clearDirty`
   * does not wipe state that became dirty while the flush was awaiting I/O.
   */
  private flushHandledDirty: boolean = false;
  private readonly minFlushIntervalDuringUpdateMs: number;
  private restorePromise: Promise<void> | null = null;
  private restored: boolean = false;

  // --- backfill state (config changed while entries already exist) ---
  private needsBackfill: boolean = false;
  private backfillCursor: ProcessChangesCursor | null = null;
  /** Bumped by every scheduleBackfill, so a running backfill sees it was restarted. */
  private backfillGeneration: number = 0;

  // --- single-flight update ---
  private updatePromise: Promise<void> | null = null;

  /** Documents written locally, extracted at write time (see prepareDocument). */
  private prepared: Map<string, PreparedSummaryEntry> = new Map();
  /** Changefeed hook: the prepared entry for this document state, if any. */
  private readonly preparedLookup = (docId: string, changeSeq: number): PreparedSummaryEntry | undefined => {
    const entry = this.prepared.get(docId);
    return entry && entry.changeSeq === changeSeq && entry.configFingerprint === this.configFingerprint
      ? entry
      : undefined;
  };

  /** Only these documents are summarized (a draft's own summary, see DraftSummaryStore). */
  private readonly docFilter: ((docId: string) => boolean) | undefined;

  constructor(
    db: MindooDB,
    config?: SummaryConfig,
    options?: { minFlushIntervalDuringUpdateMs?: number; docFilter?: (docId: string) => boolean },
  ) {
    this.db = db;
    this.docFilter = options?.docFilter;
    this.minFlushIntervalDuringUpdateMs = Math.max(
      0,
      options?.minFlushIntervalDuringUpdateMs ?? DEFAULT_MIN_FLUSH_INTERVAL_DURING_UPDATE_MS,
    );
    this.hasExplicitConfig = config !== undefined;
    this.config = resolveSummaryConfig(config);
    this.configFingerprint = computeSummaryConfigFingerprint(this.config);
  }

  // ---------------------------------------------------------------------------
  // Configuration
  // ---------------------------------------------------------------------------

  getConfig(): ResolvedSummaryConfig {
    return this.config;
  }

  getConfigFingerprint(): string {
    return this.configFingerprint;
  }

  /** Whether the configuration came from code (else from the setup document). */
  isConfigExplicit(): boolean {
    return this.hasExplicitConfig;
  }

  /**
   * The id-prefix scope of this summary (`SummaryConfig.idPrefixes`,
   * normalized), or `null` when every document is summarized.
   */
  getIdPrefixScope(): readonly string[] | null {
    return this.config.idPrefixes;
  }

  /**
   * Changefeed options for this store's scans: one-pass (no L2 spill) and,
   * with a scope, restricted to it before any document is loaded. The setup
   * document always stays visible, since it carries the configuration.
   */
  private scanOptions(): IterateChangesOptions {
    const scope = this.config.idPrefixes;
    const options = scope
      ? { persistLoadedDocuments: false, idPrefix: [...scope, DB_SETUP_DOC_ID] }
      : SCAN;
    return this.docFilter ? { ...options, docFilter: this.docFilter } : options;
  }

  /** Drop entries outside the current id-prefix scope (after a scope change). */
  private pruneOutOfScope(): void {
    const scope = this.config.idPrefixes;
    if (!scope) {
      return;
    }
    if (this.lazy) {
      // Rows outside the scope may be in the table: the next table write
      // reads every row first (ensureAllEntries prunes) and rewrites them.
      this.tableInSync = false;
    }
    for (const docId of [...this.entries.keys()]) {
      if (!matchesAnyDocIdPrefix(docId, scope)) {
        this.entries.delete(docId);
        this.recordRemoval(docId);
        this.markBucketDirty(docId);
      }
    }
  }

  /**
   * Replace the summary configuration. When the fingerprint changes and
   * entries already exist, the store keeps serving the previous state and
   * schedules a resumable backfill that re-extracts all documents with the
   * new configuration on the next `update()` run.
   *
   * Calling this marks the configuration as explicit: the store stops
   * following the {@link DB_SETUP_DOC_ID} document.
   */
  setConfig(config?: SummaryConfig): void {
    this.hasExplicitConfig = true;
    this.applyConfig(config);
  }

  /** Shared config-swap logic for explicit and setup-document paths. */
  private applyConfig(config?: SummaryConfig): void {
    const resolved = resolveSummaryConfig(config);
    const fingerprint = computeSummaryConfigFingerprint(resolved);
    const indexesChanged = JSON.stringify(resolved.indexes) !== JSON.stringify(this.config.indexes);
    this.config = resolved;
    if (indexesChanged) {
      // Indexes never re-extract documents; changed sort fields rewrite the
      // rows on the next table write (see tableNeedsFullWrite).
      this.metaDirty = true;
      this.cacheManager?.markDirty();
    }
    if (fingerprint === this.configFingerprint) {
      return;
    }
    this.configFingerprint = fingerprint;
    this.pruneOutOfScope();
    if (this.entries.size > 0 || this.cursor !== null) {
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
   * document (its `summarySetup` field) unless an explicit configuration
   * was provided in code. Runs once per instance, BEFORE the persisted
   * state is restored, so the fingerprint comparison on restore already
   * sees the setup-document configuration (a stale persisted fingerprint
   * then schedules the backfill exactly once).
   *
   * Later changes to the setup document — local edits or sync ingest —
   * arrive through the changefeed and are applied in `applyDocument`.
   */
  private async seedConfigFromSetupDoc(): Promise<void> {
    if (this.setupDocSeeded || this.hasExplicitConfig) {
      this.setupDocSeeded = true;
      return;
    }
    this.setupDocSeeded = true;
    try {
      const doc = await this.db.getDocument(DB_SETUP_DOC_ID);
      const config = sanitizeSummaryConfig(doc.getData()[SUMMARY_SETUP_FIELD]);
      if (config !== undefined) {
        this.applyConfig(config);
      }
    } catch {
      // No setup document (or not readable) → keep the default config.
    }
  }

  /**
   * Make sure the effective configuration is settled: consults the
   * {@link DB_SETUP_DOC_ID} document once (unless the config was provided
   * in code) and returns the resolved configuration. Callers that make
   * decisions based on coverage (e.g. the view data-provider factory)
   * should await this before calling {@link isFieldCovered}.
   */
  async ensureConfigLoaded(): Promise<ResolvedSummaryConfig> {
    await this.seedConfigFromSetupDoc();
    return this.config;
  }

  /**
   * Whether a field path can be answered from this summary (see
   * {@link isFieldPathCovered}). Coverage is configuration-level; individual
   * documents may still lack a value.
   */
  isFieldCovered(path: string): boolean {
    return isFieldPathCovered(path, this.config);
  }

  /**
   * `"full"` when all entries reflect the current configuration,
   * `"rebuilding"` while a configuration-change backfill is in progress.
   */
  getCoverage(): SummaryCoverage {
    return this.needsBackfill ? "rebuilding" : "full";
  }

  // ---------------------------------------------------------------------------
  // Reads
  // ---------------------------------------------------------------------------

  /**
   * The entry of a document. After a restore from a SummaryTable it is only
   * known once {@link ensureAllEntries} ran (or when written since): use
   * {@link getEntries} for documents that may only be in the table.
   */
  getEntry(docId: string): DocumentSummaryEntry | undefined {
    return this.entries.get(docId);
  }

  /** Every entry. After a restore from a SummaryTable, call {@link ensureAllEntries} first. */
  getAllEntries(): IterableIterator<DocumentSummaryEntry> {
    if (this.lazy) {
      throw new Error("The summary entries are still in the summary table: await ensureAllEntries() before iterating them.");
    }
    return this.entries.values();
  }

  /**
   * Number of entries. After a restore from a SummaryTable (until
   * {@link ensureAllEntries}), the number of rows as of the last table
   * write.
   */
  getSize(): number {
    return this.lazy ? this.lazyCount : this.entries.size;
  }

  /** Whether the entries are all in memory (see {@link ensureAllEntries}). */
  hasAllEntries(): boolean {
    return !this.lazy;
  }

  /**
   * The entries of `docIds` that exist, read from the table where they are
   * not in memory.
   */
  async getEntries(docIds: readonly string[]): Promise<Map<string, DocumentSummaryEntry>> {
    const result = new Map<string, DocumentSummaryEntry>();
    const missing: string[] = [];
    for (const docId of docIds) {
      const entry = this.entries.get(docId);
      if (entry) result.set(docId, entry);
      else if (this.lazy && !this.lazyRemoved.has(docId)) missing.push(docId);
    }
    const table = missing.length > 0 ? this.getTable() : null;
    if (table) {
      for (const entry of await table.readEntriesByIds(this.getCachePrefix(), missing)) {
        // Written or removed while the rows were read: memory is newer.
        if (!this.entries.has(entry.docId) && !this.lazyRemoved.has(entry.docId)) {
          result.set(entry.docId, entry);
        }
      }
    }
    return result;
  }

  /**
   * Read every row of the summary table into memory (after a restore from
   * the table), for readers that iterate every entry: views, include
   * lookups and queries no index answers.
   */
  async ensureAllEntries(): Promise<void> {
    await this.ensureRestored();
    if (!this.lazy) return;
    if (!this.loadAllPromise) {
      this.loadAllPromise = this.loadAllFromTable().finally(() => {
        this.loadAllPromise = null;
      });
    }
    return this.loadAllPromise;
  }

  private async loadAllFromTable(): Promise<void> {
    const table = this.getTable();
    const prefix = this.getCachePrefix();
    if (table) {
      let after: string | null = null;
      for (;;) {
        const page = await table.readEntries(prefix, after, TABLE_READ_PAGE);
        if (!this.lazy) return;
        for (const entry of page) {
          // Entries written or removed since the restore are newer.
          if (!this.entries.has(entry.docId) && !this.lazyRemoved.has(entry.docId)) {
            this.entries.set(entry.docId, this.interner.internEntry(entry));
          }
        }
        if (page.length < TABLE_READ_PAGE) break;
        after = page[page.length - 1].docId;
      }
    }
    if (!this.lazy) return;
    this.lazy = false;
    this.lazyRemoved.clear();
    this.rebuildSeqLog();
    this.pruneOutOfScope();
  }

  /** Remove a document's entry; returns whether there may have been one. */
  private deleteEntry(docId: string): boolean {
    const deleted = this.entries.delete(docId);
    if (!this.lazy) return deleted;
    // The row may be in the table.
    this.lazyRemoved.add(docId);
    return true;
  }

  getCursor(): ProcessChangesCursor | null {
    return this.cursor;
  }

  // ---------------------------------------------------------------------------
  // Incremental update
  // ---------------------------------------------------------------------------

  /**
   * Bring the summary up to date with the changefeed. Restores persisted
   * state on first use, then consumes `iterateChangesSince` from the saved
   * cursor and finally works down a pending configuration backfill.
   *
   * Accepts the same batching/progress/cancellation options as VirtualView
   * updates; an interrupted run resumes from the saved cursors.
   * Calls are single-flight: concurrent callers share one run. A caller that
   * finds a run in flight waits for it and then starts a follow-up run when
   * the changefeed moved on meanwhile (the in-flight run iterates a snapshot
   * taken when it started, e.g. before the latest sync page was ingested), so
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
    if (!this.restored || this.needsBackfill) {
      return false;
    }
    const remaining = this.db.countChangesSince?.(this.cursor, this.scanOptions());
    return remaining !== undefined && remaining === 0;
  }

  private async runUpdate(options?: VirtualViewUpdateOptions): Promise<void> {
    await this.seedConfigFromSetupDoc();
    await this.ensureRestored();

    this.batch.start(options, 100);
    const onProgress = options?.onProgress;
    const signal = options?.signal;

    const countAfter = (cursor: ProcessChangesCursor | null): number =>
      this.db.countChangesSince?.(cursor, this.scanOptions()) ?? 0;

    const total = onProgress
      ? countAfter(this.cursor) + (this.needsBackfill ? countAfter(this.backfillCursor) : 0)
      : 0;

    let processed = 0;
    let processedInBatch = 0;

    // Returns true when the run should stop after the current batch.
    const stopRequested = (): boolean => {
      const callbackStop =
        onProgress?.({ processed, total, origin: "summary", phase: "summary" }) === false;
      return callbackStop || signal?.aborted === true;
    };

    if (signal?.aborted) {
      return;
    }

    // Pass 1: incremental changefeed consumption from the main cursor.
    // Documents written locally since the last run were extracted when they
    // were written: the feed hands back that result instead of loading them.
    const pass1Options = { ...this.scanOptions(), preparedDocument: this.preparedLookup, bulkSummary: this.config };
    for await (const { doc, cursor, prepared } of this.db.iterateChangesSince(this.cursor, pass1Options)) {
      if (prepared) {
        this.applyPrepared(doc.getId(), prepared as PreparedSummaryEntry, cursor);
      } else {
        this.applyDocument(doc.getId(), doc, cursor);
      }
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
    }

    // Pass 2: configuration backfill (re-extract everything with the new
    // config). The feed yields each document's latest state once, so plain
    // overwrites converge; docs changing mid-backfill are re-processed by
    // the next pass 1 anyway. A config change during the backfill
    // (setConfig, or the setup doc in the feed) schedules a new one from the
    // start; the loop then restarts instead of finishing the old one and
    // clearing needsBackfill with the earlier docs not re-extracted.
    while (this.needsBackfill) {
      const generation = this.backfillGeneration;
      let restarted = false;
      for await (const { doc, cursor, prepared } of this.db.iterateChangesSince(this.backfillCursor, {
        ...this.scanOptions(),
        bulkSummary: this.config,
      })) {
        if (prepared) {
          this.applyPrepared(doc.getId(), prepared as PreparedSummaryEntry, cursor);
        } else {
          this.applyDocument(doc.getId(), doc, cursor);
        }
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
      }
      if (!restarted) {
        this.needsBackfill = false;
        this.backfillCursor = null;
        this.metaDirty = true;
      }
    }

    this.cacheManager?.markDirty();
    if (onProgress) {
      onProgress({ processed, total, origin: "summary", phase: "summary" });
    }
  }

  private applyDocument(
    docId: string,
    doc: { isDeleted(): boolean; getData(): Record<string, unknown>; getLastModified(): number; getDecryptionKeyId(): string | null },
    cursor: ProcessChangesCursor
  ): void {
    if (docId === DB_SETUP_DOC_ID) {
      // The setup document configures the summary instead of appearing in
      // it. Config changes (also arriving via sync) schedule a backfill;
      // a deleted setup document falls back to the default config.
      if (!this.hasExplicitConfig) {
        const config = doc.isDeleted()
          ? undefined
          : sanitizeSummaryConfig(doc.getData()[SUMMARY_SETUP_FIELD]);
        this.applyConfig(config);
      }
      // Drop a stale entry left over from before the setup doc was skipped.
      if (this.deleteEntry(docId)) {
        this.recordRemoval(docId);
        this.markBucketDirty(docId);
      }
      return;
    }

    if (doc.isDeleted()) {
      if (this.deleteEntry(docId)) {
        this.recordRemoval(docId);
        this.markBucketDirty(docId);
      }
      return;
    }

    // A scan started before a scope change may still yield documents
    // outside the new scope: never summarize them.
    const scope = this.config.idPrefixes;
    if (scope && !matchesAnyDocIdPrefix(docId, scope)) {
      return;
    }

    this.prepared.delete(docId);
    this.setEntry(
      docId,
      extractSummaryFields(doc.getData(), this.config),
      doc.getLastModified(),
      cursor.changeSeq ?? 0,
      doc.getDecryptionKeyId(),
    );
  }

  /** Apply a document extracted at write time (see prepareDocument). */
  private applyPrepared(docId: string, prepared: PreparedSummaryEntry, cursor: ProcessChangesCursor): void {
    if (this.prepared.get(docId) === prepared) {
      this.prepared.delete(docId);
    }
    const scope = this.config.idPrefixes;
    if (scope && !matchesAnyDocIdPrefix(docId, scope)) {
      return;
    }
    // A configuration change in between schedules a backfill, which
    // extracts the document again with the new configuration.
    this.setEntry(docId, prepared.fields, prepared.lastModified, cursor.changeSeq ?? 0, prepared.decryptionKeyId);
  }

  private setEntry(
    docId: string,
    fields: Record<string, unknown>,
    lastModified: number,
    changeSeq: number,
    decryptionKeyId: string | null,
  ): void {
    const updateSeq = ++this.updateSeq;
    this.lazyRemoved.delete(docId);
    this.entries.set(docId, this.interner.internEntry({
      docId,
      fields,
      lastModified,
      changeSeq,
      decryptionKeyId,
      updateSeq,
    }));
    this.seqLogSeqs.push(updateSeq);
    this.seqLogDocIds.push(docId);
    this.markBucketDirty(docId);
  }

  /**
   * Extract the summary fields of a document the user just wrote, while it
   * is still in memory. The next update run takes the result from here
   * instead of loading the document again: a bulk import writes far more
   * documents than the document cache holds, so without this the summary
   * would materialize each one a second time.
   *
   * `changeSeq` is the document's changefeed position after the write; a
   * later change of the document makes the prepared state stale (the run
   * then loads it as usual).
   */
  prepareDocument(
    docId: string,
    doc: { getData(): Record<string, unknown>; getLastModified(): number; getDecryptionKeyId(): string | null },
    changeSeq: number,
  ): void {
    if (docId === DB_SETUP_DOC_ID) {
      return;
    }
    const scope = this.config.idPrefixes;
    if (scope && !matchesAnyDocIdPrefix(docId, scope)) {
      return;
    }
    this.prepared.delete(docId);
    this.prepared.set(docId, {
      changeSeq,
      configFingerprint: this.configFingerprint,
      fields: extractSummaryFields(doc.getData(), this.config),
      lastModified: doc.getLastModified(),
      decryptionKeyId: doc.getDecryptionKeyId(),
    });
    if (this.prepared.size > MAX_PREPARED_DOCUMENTS) {
      const oldest = this.prepared.keys().next().value;
      if (oldest !== undefined) this.prepared.delete(oldest);
    }
  }

  private recordRemoval(docId: string): void {
    const seq = ++this.updateSeq;
    this.tombstones.push([seq, docId]);
    this.pendingTombstones.push([seq, docId]);
    if (this.tombstones.length > MAX_TOMBSTONES) {
      const dropped = this.tombstones.splice(0, this.tombstones.length - MAX_TOMBSTONES);
      this.tombstoneHorizon = dropped[dropped.length - 1][0];
    }
    this.metaDirty = true;
  }

  /** Current position of the modification sequence. */
  getPosition(): SummaryStorePosition {
    return { generation: this.generation, seq: this.updateSeq };
  }

  /**
   * Entries written and documents removed after `position` — what an
   * incremental reader (a summary-backed view) has to process instead of
   * scanning every entry. Returns `null` when no delta is possible (no or
   * foreign position, or removals already dropped from the bounded
   * tombstone list): the reader then rescans everything once.
   *
   * O(changes) after the first call (a lazily compacted write log).
   */
  getChangesSince(position: SummaryStorePosition | null): SummaryStoreChanges | null {
    if (
      !position ||
      position.generation !== this.generation ||
      position.seq < this.tombstoneHorizon ||
      position.seq > this.updateSeq ||
      isLostPosition(this.lostSeqRanges, position.seq)
    ) {
      return null;
    }
    const current = this.getPosition();
    if (position.seq >= this.updateSeq) {
      return { ...current, entries: [], removedDocIds: [] };
    }
    this.compactSeqLog();
    // First log index with seq > position.seq (log is ordered by seq).
    let lo = 0;
    let hi = this.seqLogSeqs.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.seqLogSeqs[mid] > position.seq) {
        hi = mid;
      } else {
        lo = mid + 1;
      }
    }
    const entries: DocumentSummaryEntry[] = [];
    for (let i = lo; i < this.seqLogSeqs.length; i++) {
      const seq = this.seqLogSeqs[i];
      const docId = this.seqLogDocIds[i];
      const entry = this.entries.get(docId);
      // Only the latest write of a document counts (older pairs are stale).
      if (entry && entry.updateSeq === seq) {
        entries.push(entry);
      }
    }
    const removedDocIds: string[] = [];
    for (let i = this.tombstones.length - 1; i >= 0 && this.tombstones[i][0] > position.seq; i--) {
      const docId = this.tombstones[i][1];
      if (!this.entries.has(docId)) {
        removedDocIds.push(docId);
      }
    }
    return { ...current, entries, removedDocIds };
  }

  /**
   * {@link getChangesSince} for a summary whose rows may still be in the
   * table (restored without reading them): the rows written after
   * `position` come from the table, the entries written since the restore
   * from memory. Nothing else is loaded.
   */
  async readChangesSince(position: SummaryStorePosition | null): Promise<SummaryStoreChanges | null> {
    await this.ensureRestored();
    const changes = this.getChangesSince(position);
    if (!changes || !this.lazy || position!.seq >= this.updateSeq) return changes;
    const table = this.getTable();
    if (!table?.readEntriesBySeq) {
      await this.ensureAllEntries();
      return this.getChangesSince(position);
    }
    const prefix = this.getCachePrefix();
    const fromTable: DocumentSummaryEntry[] = [];
    // After every row of `position.seq` itself (document ids are below U+FFFF).
    let after: { seq: number; docId: string } = { seq: position!.seq, docId: "\uffff" };
    for (;;) {
      const page = await table.readEntriesBySeq(prefix, after, TABLE_READ_PAGE);
      if (!this.lazy) return this.getChangesSince(position);
      for (const entry of page) {
        // Entries written or removed since the restore are newer (and in `changes`).
        if (!this.entries.has(entry.docId) && !this.lazyRemoved.has(entry.docId)) fromTable.push(entry);
      }
      if (page.length < TABLE_READ_PAGE) break;
      const last = page[page.length - 1];
      after = { seq: last.updateSeq!, docId: last.docId };
    }
    // Table rows are older than every entry written since the restore.
    return { ...changes, entries: [...fromTable, ...changes.entries] };
  }

  /**
   * Every entry in write order (ascending `updateSeq`), for a reader that
   * looks at all of them once (a view's first run) without keeping them in
   * memory: rows still in the table are read page by page. `null` when an
   * entry has no sequence (written by an older version): such readers sort
   * {@link getAllEntries} after {@link ensureAllEntries} instead.
   */
  /**
   * An SQL condition over the summary table that holds for at least the
   * entries `filter` and the id prefixes accept, to narrow
   * {@link openEntriesInWriteOrder} (with `text`: only documents among the
   * full-text matches, a subquery on the same database). `null` when there
   * is no table or nothing to narrow. Filters reading the view's text
   * pseudo-fields (`_textScore`) are not narrowed.
   */
  async tableCondition(
    filter: MindooDBAppExpression | null,
    idPrefixes: readonly string[] | undefined,
    text?: FulltextSqlSource | null,
  ): Promise<{ sql: string; params: SqliteValue[] } | null> {
    const table = this.getTable();
    if (!table) return null;
    const conditions: CompiledSqlCondition[] = [];
    if (idPrefixes) conditions.push(compileIdPrefixes(idPrefixes));
    if (filter && !getReferencedFields(filter).some((path) => path === "_textScore" || path === "_textScoreRaw")) {
      const config = this.getConfig();
      const sortFields = new Set(this.getSortFields());
      const compiled = compileSummaryFilter(filter, {
        isPlainField: (path: string) => !config.include.some((included) => included.startsWith(`${path}.`)),
        isSortField: (field: string) => sortFields.has(field),
        collation: table.collation,
      });
      if (compiled.sql !== "1") conditions.push(compiled);
    }
    if (text && typeof table.canJoin === "function" && (await table.canJoin(text.tables))) {
      conditions.push({ sql: `doc_id IN (SELECT fts_doc_id FROM (${text.sql}))`, params: text.params, exact: true });
    }
    if (conditions.length === 0) return null;
    return { sql: conditions.map((c) => `(${c.sql})`).join(" AND "), params: conditions.flatMap((c) => c.params) };
  }

  async openEntriesInWriteOrder(
    /** Only table rows matching this (see {@link tableCondition}); entries in memory are all yielded. */
    where?: { sql: string; params: SqliteValue[] } | null,
  ): Promise<AsyncIterable<DocumentSummaryEntry> | null> {
    await this.ensureRestored();
    const table = this.lazy ? this.getTable() : null;
    if (this.lazy && (!table?.readEntriesBySeq || !table.countWithoutSeq)) {
      await this.ensureAllEntries();
    }
    const sortedInMemory = (): DocumentSummaryEntry[] | null => {
      const entries = Array.from(this.entries.values());
      for (const entry of entries) {
        if (typeof entry.updateSeq !== "number") return null;
      }
      return entries.sort((a, b) => a.updateSeq! - b.updateSeq!);
    };
    if (!this.lazy) {
      const entries = sortedInMemory();
      return entries ? (async function* () { yield* entries; })() : null;
    }
    const prefix = this.getCachePrefix();
    if ((await table!.countWithoutSeq!(prefix)) > 0 || !sortedInMemory()) return null;
    const self = this;
    return (async function* () {
      let after: { seq: number; docId: string } | null = null;
      for (;;) {
        const page = await table!.readEntriesBySeq!(prefix, after, TABLE_READ_PAGE, where);
        for (const entry of page) {
          // Entries written or removed since the restore come below, in memory.
          if (!self.entries.has(entry.docId) && !self.lazyRemoved.has(entry.docId)) yield entry;
        }
        if (page.length < TABLE_READ_PAGE) break;
        const last = page[page.length - 1];
        after = { seq: last.updateSeq!, docId: last.docId };
      }
      // Written since the restore: newer than every row read above.
      yield* sortedInMemory() ?? [];
    })();
  }

  /** Drop stale log pairs once they make up more than half of the log. */
  private compactSeqLog(): void {
    if (this.seqLogSeqs.length <= 1024 || this.seqLogSeqs.length < this.entries.size * 2) {
      return;
    }
    const seqs: number[] = [];
    const docIds: string[] = [];
    for (let i = 0; i < this.seqLogSeqs.length; i++) {
      if (this.entries.get(this.seqLogDocIds[i])?.updateSeq === this.seqLogSeqs[i]) {
        seqs.push(this.seqLogSeqs[i]);
        docIds.push(this.seqLogDocIds[i]);
      }
    }
    this.seqLogSeqs = seqs;
    this.seqLogDocIds = docIds;
  }

  /** Rebuild the write log from the entries (after restoring from the cache). */
  private rebuildSeqLog(): void {
    const written: DocumentSummaryEntry[] = [];
    for (const entry of this.entries.values()) {
      if (typeof entry.updateSeq === "number") {
        written.push(entry);
      }
    }
    written.sort((a, b) => a.updateSeq! - b.updateSeq!);
    this.seqLogSeqs = written.map((entry) => entry.updateSeq!);
    this.seqLogDocIds = written.map((entry) => entry.docId);
  }

  /**
   * Drop a document's summary entry immediately (called from the DB's purge
   * paths so plaintext field values never outlive key revocation/purges;
   * the changefeed tombstone would remove it anyway, but only on the next
   * update run).
   */
  removeDocument(docId: string): void {
    this.prepared.delete(docId);
    if (this.deleteEntry(docId)) {
      this.recordRemoval(docId);
      this.markBucketDirty(docId);
      this.cacheManager?.markDirty();
    }
  }

  /** Drop all entries and cursors (e.g. after the underlying store was cleared). */
  reset(): void {
    this.entries.clear();
    this.lazy = false;
    this.lazyRemoved.clear();
    this.prepared.clear();
    this.cursor = null;
    // Delta readers must rescan: start a new modification generation.
    this.generation = generateRandomUuid();
    this.updateSeq = 0;
    this.seqLogSeqs = [];
    this.seqLogDocIds = [];
    this.interner.clear();
    this.tombstones = [];
    this.tombstoneHorizon = 0;
    this.lostSeqRanges = [];
    this.needsBackfill = false;
    this.backfillCursor = null;
    this.tableInSync = false;
    for (let i = 0; i < this.bucketCount; i++) {
      this.dirtyBuckets.add(i);
    }
    // Everything changed: the next flush writes a full snapshot.
    this.ownSnapshot = false;
    this.journalPending.clear();
    this.pendingTombstones = [];
    this.metaDirty = true;
    this.cacheManager?.markDirty();
  }

  // ---------------------------------------------------------------------------
  // Persistence (ICacheable)
  // ---------------------------------------------------------------------------

  /**
   * Attach cache persistence. `cachePrefix` scopes all records of this
   * summary (recommended: `<dbCachePrefix>/summary`). Registers with the
   * CacheManager for periodic flushing; the persisted state is restored
   * lazily on the first `update()` call.
   */
  attachCache(cacheManager: CacheManager, cachePrefix: string, options?: { useTable?: boolean }): void {
    this.cacheManager = cacheManager;
    this.cachePrefix = cachePrefix;
    this.tableAllowed = options?.useTable === true;
    cacheManager.register(this);
  }

  /**
   * Fields whose sort keys the table rows carry: the fields of the declared
   * indexes (`_lastModified` has a column of its own).
   */
  getSortFields(): string[] {
    const fields = new Set<string>();
    for (const index of this.config.indexes) {
      for (const field of index) {
        if (field !== "_lastModified") fields.add(field);
      }
    }
    return [...fields].sort();
  }

  /** Whether the next table write must replace every row. */
  private tableNeedsFullWrite(): boolean {
    return !this.tableInSync || this.tableSortFields !== JSON.stringify(this.getSortFields());
  }

  /** The SummaryTable the rows are kept in, or `null` for bucket snapshots. */
  private getTable(store?: LocalCacheStore | null): SummaryTable | null {
    if (!this.tableAllowed) return null;
    return getSummaryTable(store ?? this.cacheManager?.getStore());
  }

  /**
   * Bring the SummaryTable up to date with the entries in memory and return
   * it, for queries that filter and sort in SQL. `null` when the summary has
   * no table (or the write failed): the caller scans the entries instead.
   *
   * @internal Used by executeQuery.
   */
  async syncTable(): Promise<SummaryTable | null> {
    await this.ensureRestored();
    const table = this.getTable();
    if (!table) return null;
    try {
      if (this.lazy && this.tableNeedsFullWrite()) await this.ensureAllEntries();
      if (this.tableNeedsFullWrite() || this.journalPending.size > 0) {
        await this.writeTable(table, false);
        if (this.lazy) this.lazyCount = await table.count(this.getCachePrefix(), { where: null, params: [], orderBy: null });
      } else {
        await this.tableWrites;
      }
    } catch {
      return null;
    }
    return this.tableNeedsFullWrite() ? null : table;
  }

  getCachePrefix(): string {
    return this.cachePrefix ?? "summary";
  }

  hasDirtyState(): boolean {
    if (this.getTable()) {
      // Before the restore, an out-of-sync table only means "not read yet".
      return this.journalPending.size > 0 || this.metaDirty || (this.restored && this.tableNeedsFullWrite());
    }
    return this.journalPending.size > 0 || this.metaDirty || (!this.ownSnapshot && this.dirtyBuckets.size > 0);
  }

  clearDirty(): void {
    if (this.flushHandledDirty) {
      // Follow-up of a flush that already took (or deferred) its snapshot:
      // anything dirty now changed during the flush and must stay dirty.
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
    this.dirtyBuckets.clear();
    this.journalPending.clear();
    this.pendingTombstones = [];
    this.metaDirty = false;
    this.flushHandledDirty = false;
  }

  private bucketIndexFor(docId: string): number {
    return hashDocId(docId) % this.bucketCount;
  }

  private markBucketDirty(docId: string): void {
    this.dirtyBuckets.add(this.bucketIndexFor(docId));
    this.journalPending.set(docId, this.entries.get(docId) ?? null);
    this.metaDirty = true;
  }

  async flushToCache(store: LocalCacheStore, options?: { force?: boolean }): Promise<number> {
    if (
      !options?.force &&
      this.updatePromise !== null &&
      Date.now() - this.lastFlushAt < this.minFlushIntervalDuringUpdateMs
    ) {
      // Mid catch-up: defer, keep the dirty state, and re-arm the cache
      // manager so the state lands on a later cycle (or right after the run,
      // which marks dirty when it finishes).
      this.flushHandledDirty = true;
      this.cacheManager?.markDirty();
      return 0;
    }

    const table = this.getTable(store);
    if (table) {
      // A full write before the restore (or while the rows are only in the
      // table) would replace the stored rows with the few entries changed
      // since the start.
      await this.ensureRestored();
      if (this.lazy && this.tableNeedsFullWrite()) await this.ensureAllEntries();
      return this.writeTable(table, true, store);
    }

    // Snapshot + journal: normally only the entries changed since the last
    // flush are appended as a small segment (`summaryj`); the dirty buckets
    // and meta (the snapshot) are rewritten when this instance has no
    // snapshot of its own yet (also right after a restore), when the
    // journal outgrows 10 % of the buffer (min. 500 entries), and on forced
    // flushes (close). Chains are per writer, like the view cache.
    const prefix = this.getCachePrefix();
    const wantSnapshot =
      options?.force === true ||
      !this.ownSnapshot ||
      this.journalEntriesSinceSnapshot + this.journalPending.size > Math.max(500, this.entries.size * 0.1);
    if (!wantSnapshot) {
      return this.flushJournalSegment(store, prefix);
    }

    // Snapshot everything synchronously before the first await: bucket
    // payloads and the meta cursor must describe the same state, and entries
    // an update run changes while the writes are in flight must stay dirty
    // for the next flush instead of being cleared with this one.
    const bucketsToWrite = this.dirtyBuckets;
    this.dirtyBuckets = new Set();
    const pendingAtSnapshot = this.journalPending;
    const tombstonesAtSnapshot = this.pendingTombstones;
    this.journalPending = new Map();
    this.pendingTombstones = [];
    const journalBase = this.nextJournalSegment;
    this.metaDirty = false;
    this.flushHandledDirty = true;

    const byBucket = new Map<number, DocumentSummaryEntry[]>();
    if (bucketsToWrite.size > 0) {
      // Group entries by bucket once, then rewrite only dirty buckets.
      for (const entry of this.entries.values()) {
        const bucket = this.bucketIndexFor(entry.docId);
        if (!bucketsToWrite.has(bucket)) {
          continue;
        }
        let list = byBucket.get(bucket);
        if (!list) {
          list = [];
          byBucket.set(bucket, list);
        }
        list.push(entry);
      }
    }
    const meta: SummaryMetaPayload = {
      cursor: this.cursor,
      configFingerprint: this.configFingerprint,
      bucketCount: this.bucketCount,
      needsBackfill: this.needsBackfill,
      backfillCursor: this.backfillCursor,
      generation: this.generation,
      updateSeq: this.updateSeq,
      tombstoneHorizon: this.tombstoneHorizon,
      tombstones: this.tombstones,
      lostSeqRanges: this.lostSeqRanges,
      journalWriter: this.journalWriterId,
      journalBase,
    };

    let written = 0;
    try {
      for (const bucket of bucketsToWrite) {
        const payload: SummaryBucketPayload = { entries: byBucket.get(bucket) ?? [] };
        await store.put(
          "summary",
          `${prefix}/bucket/${bucket}`,
          new TextEncoder().encode(JSON.stringify(payload))
        );
        written++;
      }
      await store.put("summary", `${prefix}/meta`, new TextEncoder().encode(JSON.stringify(meta)));
      written++;
    } catch (error) {
      // Nothing is lost: re-dirty the snapshot for the next attempt. The
      // CacheManager skips clearDirty on errors, so reset the handoff flag.
      for (const bucket of bucketsToWrite) {
        this.dirtyBuckets.add(bucket);
      }
      this.restorePending(pendingAtSnapshot, tombstonesAtSnapshot);
      this.metaDirty = true;
      this.flushHandledDirty = false;
      throw error;
    }

    this.ownSnapshot = true;
    this.journalEntriesSinceSnapshot = 0;
    try {
      const journalPrefix = `${prefix}/journal/`;
      for (const id of await store.list("summaryj")) {
        if (id.startsWith(journalPrefix)) await store.delete("summaryj", id);
      }
    } catch {
      // Stale segments are ignored on restore (other chain or before the base).
    }
    this.lastFlushAt = Date.now();
    return written;
  }

  /**
   * Write the entries changed since the last write to the SummaryTable (all
   * entries, replacing the stored rows, when the table is not in sync), with
   * the meta record in the same transaction.
   */
  private writeTable(table: SummaryTable, fromCacheManager: boolean, store?: LocalCacheStore): Promise<number> {
    // Take the state synchronously: rows and meta must describe the same
    // state, and changes made while the write is in flight stay pending.
    const replaceAll = this.tableNeedsFullWrite();
    if (replaceAll && this.lazy) {
      // Callers read every row first (ensureAllEntries): never replace the
      // table with the entries written since the restore.
      return Promise.reject(new Error("summary table: full write while the rows are not in memory"));
    }
    const pending = this.journalPending;
    const tombstones = this.pendingTombstones;
    this.journalPending = new Map();
    this.pendingTombstones = [];
    this.dirtyBuckets.clear();
    this.metaDirty = false;
    if (fromCacheManager) this.flushHandledDirty = true;
    const upserts: DocumentSummaryEntry[] = [];
    const deletes: string[] = [];
    if (replaceAll) {
      for (const entry of this.entries.values()) upserts.push(entry);
    } else {
      for (const [docId, entry] of pending) {
        if (entry) upserts.push(entry);
        else deletes.push(docId);
      }
    }
    const meta: SummaryMetaPayload = {
      cursor: this.cursor,
      configFingerprint: this.configFingerprint,
      bucketCount: this.bucketCount,
      needsBackfill: this.needsBackfill,
      backfillCursor: this.backfillCursor,
      generation: this.generation,
      updateSeq: this.updateSeq,
      tombstoneHorizon: this.tombstoneHorizon,
      tombstones: this.tombstones,
      lostSeqRanges: this.lostSeqRanges,
    };
    const prefix = this.getCachePrefix();
    const sortFields = this.getSortFields();
    // A failed write of the full table must be retried in full.
    if (replaceAll) {
      this.tableInSync = true;
      this.tableSortFields = JSON.stringify(sortFields);
    }
    const write = this.tableWrites.then(async () => {
      try {
        await table.write(prefix, {
          metaJson: JSON.stringify(meta),
          upserts,
          deletes,
          replaceAll,
          sortFields,
          indexes: this.config.indexes,
        });
      } catch (error) {
        if (replaceAll) this.tableInSync = false;
        this.restorePending(pending, tombstones);
        this.metaDirty = true;
        if (fromCacheManager) this.flushHandledDirty = false;
        throw error;
      }
      if (replaceAll && this.legacyRecordsMayExist) {
        this.legacyRecordsMayExist = false;
        await this.deleteLegacyRecords(store ?? this.cacheManager?.getStore() ?? null, prefix);
      }
      this.lastFlushAt = Date.now();
      return upserts.length + deletes.length + 1;
    });
    this.tableWrites = write.catch(() => undefined);
    return write;
  }

  /** Remove bucket snapshots and journal segments the table replaces. */
  private async deleteLegacyRecords(store: LocalCacheStore | null, prefix: string): Promise<void> {
    if (!store) return;
    try {
      for (const type of ["summary", "summaryj"]) {
        for (const id of await store.list(type)) {
          if (id.startsWith(`${prefix}/`)) await store.delete(type, id);
        }
      }
    } catch {
      // Left-over records are ignored: the table's meta wins on restore.
    }
  }

  /** Append the entries changed since the last flush as one journal segment. */
  private async flushJournalSegment(store: LocalCacheStore, prefix: string): Promise<number> {
    const pending = this.journalPending;
    const tombstones = this.pendingTombstones;
    this.journalPending = new Map();
    this.pendingTombstones = [];
    this.metaDirty = false;
    this.flushHandledDirty = true;
    const segment: SummaryJournalSegment = {
      entries: [],
      removed: [],
      tombstones,
      meta: {
        cursor: this.cursor,
        configFingerprint: this.configFingerprint,
        bucketCount: this.bucketCount,
        needsBackfill: this.needsBackfill,
        backfillCursor: this.backfillCursor,
        generation: this.generation,
        updateSeq: this.updateSeq,
        tombstoneHorizon: this.tombstoneHorizon,
        lostSeqRanges: this.lostSeqRanges,
      },
    };
    for (const [docId, entry] of pending) {
      if (entry) segment.entries.push(entry);
      else segment.removed.push(docId);
    }
    const segmentNo = this.nextJournalSegment;
    try {
      await store.put(
        "summaryj",
        `${prefix}/journal/${this.journalWriterId}/${String(segmentNo).padStart(10, "0")}`,
        new TextEncoder().encode(JSON.stringify(segment)),
      );
    } catch (error) {
      // Nothing is lost: keep the changes for the next flush.
      this.restorePending(pending, tombstones);
      this.metaDirty = true;
      this.flushHandledDirty = false;
      throw error;
    }
    this.nextJournalSegment = segmentNo + 1;
    this.journalEntriesSinceSnapshot += pending.size;
    this.lastFlushAt = Date.now();
    return 1;
  }

  /** Put changes of a failed write back in front of what changed meanwhile. */
  private restorePending(pending: Map<string, DocumentSummaryEntry | null>, tombstones: Array<[number, string]>): void {
    for (const [docId, entry] of pending) {
      if (!this.journalPending.has(docId)) {
        this.journalPending.set(docId, entry);
      }
    }
    this.pendingTombstones = [...tombstones, ...this.pendingTombstones];
  }

  /** Wait until the persisted state is restored. @internal Used by DraftSummaryStore. */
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
   * Drop restored entries the document filter does not accept any more: a
   * document left the draft (committed, discarded or purged) while this
   * summary was not open. The changefeed does not report it.
   */
  private async pruneFiltered(): Promise<void> {
    const filter = this.docFilter;
    if (!filter) return;
    try {
      if (this.lazy) await this.loadAllFromTable();
    } catch {
      this.reset();
      return;
    }
    for (const docId of [...this.entries.keys()]) {
      if (!filter(docId)) this.removeDocument(docId);
    }
  }

  /**
   * Restore persisted state. A config-fingerprint mismatch keeps the
   * restored entries usable (extracted with the previous configuration)
   * and schedules a backfill instead of discarding them.
   */
  private async restoreFromCache(): Promise<void> {
    const store = this.cacheManager?.getStore();
    if (!store) {
      return;
    }
    const prefix = this.getCachePrefix();

    const table = this.getTable(store);
    if (table && (await this.restoreFromTable(table, prefix))) {
      return;
    }

    let meta: SummaryMetaPayload;
    try {
      const metaBytes = await store.get("summary", `${prefix}/meta`);
      if (!metaBytes) {
        return;
      }
      meta = JSON.parse(new TextDecoder().decode(metaBytes)) as SummaryMetaPayload;
    } catch {
      return;
    }

    const bucketCount = meta.bucketCount ?? DEFAULT_BUCKET_COUNT;
    const bucketIds: string[] = [];
    for (let i = 0; i < bucketCount; i++) {
      bucketIds.push(`${prefix}/bucket/${i}`);
    }

    try {
      const buckets = await store.getMany("summary", bucketIds);
      for (const bytes of buckets) {
        if (!bytes) {
          continue;
        }
        const payload = JSON.parse(new TextDecoder().decode(bytes)) as SummaryBucketPayload;
        for (const entry of payload.entries ?? []) {
          this.entries.set(entry.docId, this.interner.internEntry(entry));
        }
      }
    } catch {
      // A corrupt bucket only loses cached summaries; the changefeed
      // rebuild below restores correctness.
      this.entries.clear();
      this.cursor = null;
      return;
    }

    // Replay the journal chain continuing this snapshot: entries, removals
    // and the newest meta (a missing or unreadable segment ends the replay;
    // the changefeed catches up from the last good cursor).
    if (typeof meta.journalWriter === "string") {
      try {
        const chainPrefix = `${prefix}/journal/${meta.journalWriter}/`;
        const base = meta.journalBase ?? 0;
        const numbers = (await store.list("summaryj"))
          .filter((id) => id.startsWith(chainPrefix))
          .map((id) => Number(id.slice(chainPrefix.length)))
          .filter((n) => Number.isInteger(n) && n >= base)
          .sort((a, b) => a - b);
        let expected = base;
        for (const n of numbers) {
          if (n !== expected) break;
          const bytes = await store.get("summaryj", `${chainPrefix}${String(n).padStart(10, "0")}`);
          if (!bytes) break;
          const segment = JSON.parse(new TextDecoder().decode(bytes)) as SummaryJournalSegment;
          for (const entry of segment.entries) {
            this.entries.set(entry.docId, this.interner.internEntry(entry));
            this.dirtyBuckets.add(this.bucketIndexFor(entry.docId));
          }
          for (const docId of segment.removed) {
            this.entries.delete(docId);
            this.dirtyBuckets.add(this.bucketIndexFor(docId));
          }
          let tombstones = [...(meta.tombstones ?? []), ...(segment.tombstones ?? [])];
          let horizon = segment.meta.tombstoneHorizon ?? meta.tombstoneHorizon ?? 0;
          if (tombstones.length > MAX_TOMBSTONES) {
            const dropped = tombstones.splice(0, tombstones.length - MAX_TOMBSTONES);
            horizon = Math.max(horizon, dropped[dropped.length - 1][0]);
          }
          meta = { ...segment.meta, tombstones, tombstoneHorizon: horizon };
          expected = n + 1;
        }
      } catch {
        // Keep what was replayed.
      }
    }
    // This instance continues with its own chain: its first flush writes a
    // snapshot (the buckets the replay touched plus meta).
    this.ownSnapshot = false;
    this.applyRestoredMeta(meta);
  }

  /**
   * Restore entries and meta from the SummaryTable. Returns false when the
   * table holds nothing for this summary (first start with a table: the
   * bucket snapshot is restored and the first flush writes every row).
   */
  private async restoreFromTable(table: SummaryTable, prefix: string): Promise<boolean> {
    let meta: SummaryMetaPayload;
    let sortFields: string[] | null;
    try {
      const stored = await table.readMeta(prefix);
      if (!stored) return false;
      meta = JSON.parse(stored.metaJson) as SummaryMetaPayload;
      sortFields = stored.sortFields;
      // The rows stay in the table until a reader needs all of them.
      this.lazyCount = await table.count(prefix, { where: null, params: [], orderBy: null });
    } catch {
      // An unreadable table only loses cached summaries: rebuild from the
      // changefeed and rewrite every row.
      this.entries.clear();
      this.cursor = null;
      this.tableInSync = false;
      return true;
    }
    this.tableInSync = true;
    this.tableSortFields = sortFields ? JSON.stringify(sortFields) : null;
    this.legacyRecordsMayExist = false;
    // Rows to read later only if there are any. A table with nothing but an
    // early meta (the tab closed before the flush after the first build)
    // starts empty and in memory: in lazy mode the rebuild would fill the
    // entries while the size (the row count) stayed 0, and the full write
    // that keeps the rebuild would be refused.
    this.lazy = this.lazyCount > 0;
    this.applyRestoredMeta(meta);
    return true;
  }

  /** Continue from a restored meta record (sequences, cursor, configuration). */
  private applyRestoredMeta(meta: SummaryMetaPayload): void {
    this.cursor = meta.cursor ?? null;
    // Rescan once: the cursor may belong to an older numbering of the feed.
    if (isPreEpochFeedCursor(this.cursor)) {
      this.cursor = null;
    }
    if (typeof meta.generation === "string" && typeof meta.updateSeq === "number") {
      this.generation = meta.generation;
      this.updateSeq = meta.updateSeq;
      this.tombstoneHorizon = meta.tombstoneHorizon ?? 0;
      this.tombstones = meta.tombstones ?? [];
      // Entries written after the meta record (crash between bucket and meta
      // writes) may carry higher seqs: never hand out a seq twice.
      for (const entry of this.entries.values()) {
        if (typeof entry.updateSeq === "number" && entry.updateSeq > this.updateSeq) {
          this.updateSeq = entry.updateSeq;
        }
      }
      // The previous process may have handed out (and readers may have
      // seen) seqs after the persisted state: never reuse them.
      const restartSeq = restartSequence(this.updateSeq);
      this.lostSeqRanges = [...(meta.lostSeqRanges ?? []), [this.updateSeq, restartSeq]];
      if (this.lostSeqRanges.length > 20) {
        const dropped = this.lostSeqRanges.splice(0, this.lostSeqRanges.length - 20);
        this.tombstoneHorizon = Math.max(this.tombstoneHorizon, dropped[dropped.length - 1][1]);
      }
      this.updateSeq = restartSeq;
      this.metaDirty = true;
    } else {
      // Cache of an older version: no usable sequence, readers rescan once.
      this.generation = generateRandomUuid();
      this.updateSeq = 0;
      for (const entry of this.entries.values()) {
        delete entry.updateSeq;
      }
    }
    this.rebuildSeqLog();

    if (meta.configFingerprint !== this.configFingerprint) {
      // Entries were extracted with a different configuration: keep them
      // usable, re-extract everything in the background. Entries outside a
      // (new) id-prefix scope are dropped right away.
      this.pruneOutOfScope();
      this.scheduleBackfill();
      this.metaDirty = true;
    } else if (meta.needsBackfill) {
      // Resume an interrupted backfill where it left off.
      this.needsBackfill = true;
      this.backfillCursor = meta.backfillCursor ?? null;
    }
  }
}

/** Longest string value the interner considers (longer values are rarely repeated). */
const INTERN_MAX_LENGTH = 256;
/** Distinct values per field after which a field counts as unique-valued and is no longer interned. */
const INTERN_MAX_DISTINCT = 1024;

/**
 * Shares repeated field values between summary entries: values like a
 * type, a folder, a status or a recipient repeat across thousands of
 * documents, but each extracted or restored entry would otherwise hold its
 * own copy of the string. A field gets a pool until it shows more than
 * {@link INTERN_MAX_DISTINCT} distinct values (subjects, dates, ids); its
 * pool is then dropped, so unique values cost nothing extra.
 */
class SummaryValueInterner {
  /** field -> pool (`null`: too many distinct values, not interned) */
  private readonly pools = new Map<string, Map<string, string> | null>();

  clear(): void {
    this.pools.clear();
  }

  /** Intern the entry's string values in place and return it. */
  internEntry(entry: DocumentSummaryEntry): DocumentSummaryEntry {
    const fields = entry.fields;
    for (const key in fields) {
      if (!Object.prototype.hasOwnProperty.call(fields, key)) continue;
      const value = fields[key];
      if (typeof value === "string") {
        fields[key] = this.intern(key, value);
      } else if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) {
          if (typeof value[i] === "string") {
            value[i] = this.intern(key, value[i]);
          }
        }
      }
    }
    if (typeof entry.decryptionKeyId === "string") {
      entry.decryptionKeyId = this.intern("\u0000decryptionKeyId", entry.decryptionKeyId);
    }
    return entry;
  }

  private intern(field: string, value: string): string {
    if (value.length > INTERN_MAX_LENGTH) {
      return value;
    }
    let pool = this.pools.get(field);
    if (pool === null) {
      return value;
    }
    if (pool === undefined) {
      pool = new Map();
      this.pools.set(field, pool);
    }
    const existing = pool.get(value);
    if (existing !== undefined) {
      return existing;
    }
    if (pool.size >= INTERN_MAX_DISTINCT) {
      this.pools.set(field, null);
      return value;
    }
    pool.set(value, value);
    return value;
  }
}
