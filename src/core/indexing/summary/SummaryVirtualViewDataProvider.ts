import { BatchSize } from "../BatchSize";
import type { ProcessChangesCursor } from "../../types";
import type { IVirtualViewDataProvider, VirtualViewUpdateOptions } from "../virtualviews/IVirtualViewDataProvider";
import type { VirtualView } from "../virtualviews/VirtualView";
import type { VirtualViewColumn } from "../virtualviews/VirtualViewColumn";
import { VirtualViewDataChange } from "../virtualviews/VirtualViewDataChange";
import type { MindooDBAppBooleanExpression } from "../../expressions/types";
import {
  evaluateExpression,
  expressionToBoolean,
  type ExpressionEvaluationContext,
} from "../../expressions/evaluateExpression";
import { MindooQueryError, type MindooQueryTextClause } from "../../query/types";
import type { DocumentFullTextIndex } from "../fulltext/DocumentFullTextIndex";
import type { FulltextSqlSource } from "../../cache/FulltextTable";
import type { SqliteValue } from "../../appendonlystores/sqlite/SqliteDriver";
import type { DocumentSummaryStore } from "./DocumentSummaryStore";
import { buildSummaryEvaluationDoc, getSummaryFieldValue } from "./extractSummaryFields";
import {
  findDrivingFolder,
  type FilingRefChanges,
  type IFilingAwareDataProvider,
} from "../virtualviews/VirtualViewFilingJoin";
import type { DocumentSummaryEntry, SummaryStorePosition } from "./types";
import { matchesAnyDocIdPrefix, normalizeDocIdPrefixes, sameIdPrefixes } from "../../utils/idGeneration";


/**
 * Summary entries per batch when the caller sets no `applyBatchSize`: rows
 * are cheap to compute, and each batch is one transaction of a view kept
 * in SQLite.
 */
const DEFAULT_ROW_BATCH = 2000;
/** With a signal, the caller's events run after so many milliseconds of evaluating entries. */
const PAUSE_AFTER_MS = 10;

export interface SummaryVirtualViewDataProviderOptions {
  /** Unique origin identifier for this data provider */
  origin: string;

  /** The summary buffer to read entries from */
  summary: DocumentSummaryStore;

  /**
   * Optional expression filter (MindooDB expression language) selecting
   * which summary entries appear in the view.
   */
  filter?: MindooDBAppBooleanExpression;

  /**
   * Optional full-text pre-filter: only documents matching this search in
   * the given full-text index appear in the view (combined with `filter`
   * as a logical AND). The index is brought up to date on every provider
   * update; documents whose match state or normalized score changes are
   * re-evaluated even when their summary entry is unchanged. Matching
   * documents expose the pseudo-fields `_textScore` (normalized 0..1
   * relative to the best hit, rounded to 2 decimals) and `_textScoreRaw`
   * (engine-specific raw score) to filter and column expressions.
   */
  text?: {
    index: DocumentFullTextIndex;
    clause: MindooQueryTextClause;
  };

  /**
   * Physical identity `"<tenantId>/<dbId>"` of the summarized database.
   * Needed to match filing references (`folders()` / `inFolder()` against
   * stores joined with `withFilingStore`); without it the provider sees
   * every document as not filed.
   */
  dbKey?: string;

  /**
   * Restrict the view to documents whose id matches this prefix or one of
   * these prefixes (boundary-aware, see `matchesDocIdPrefix`). Applied
   * before filter and column evaluation. Note that the summary buffer
   * itself is shared by all views of the database; to keep documents out
   * of it entirely (and skip their materialization), configure
   * `SummaryConfig.idPrefixes`.
   */
  idPrefix?: string | readonly string[];
}

/**
 * VirtualView data provider backed by the {@link DocumentSummaryStore}
 * instead of document materialization — the engine behind ephemeral views
 * (`db.queryView()`).
 *
 * `update()` first brings the summary up to date (delegating batching/
 * progress/cancellation options), then feeds new/changed/removed summary
 * entries into the view. Column values are computed from summary fields:
 * declarative `expression` columns are evaluated per entry; columns
 * without an expression read the summary field of the same name. JS
 * `valueFunction` columns are NOT supported here (there is no materialized
 * document to pass them).
 */
export class SummaryVirtualViewDataProvider implements IVirtualViewDataProvider, IFilingAwareDataProvider {
  private readonly origin: string;
  private readonly summary: DocumentSummaryStore;
  private readonly filter: MindooDBAppBooleanExpression | null;
  private readonly text: SummaryVirtualViewDataProviderOptions["text"] | null;

  private view: VirtualView | null = null;
  /** Highest summary entry changeSeq already applied to the view. */
  private appliedPosition: SummaryStorePosition | null = null;
  /** Documents currently present in the view from this provider. */
  private knownDocIds: Set<string> = new Set();
  private trackKnownDocIds = true;
  /**
   * Full-text scores of the previous update run (docId → rounded
   * normalized score). Needed to detect membership flips AND score changes
   * that happen WITHOUT a summary entry change (e.g. the index backfilling
   * after a config change, or a new top hit shifting the normalization),
   * which the changeSeq watermark alone would skip.
   */
  private lastTextScores: Map<string, number> | null = null;
  private readonly dbKey: string | null;
  /** Normalized id-prefix filter, `undefined` for all documents. */
  private readonly idPrefixes: string[] | undefined;
  /**
   * Documents (ids of this database) whose folder membership changed and
   * that must be re-evaluated on the next update even when their summary
   * entry is unchanged — the filing counterpart of `lastTextScores`.
   */
  private pendingFilingDocIds: Set<string> = new Set();
  /** Re-evaluate everything on the next update (first build, log overflow). */
  private pendingFilingAll: boolean = false;
  /**
   * What a run that is not in write order has left (see update). Kept with
   * the pending filing documents, so an interrupted run goes on with them.
   */
  private unfinished: Set<string> | null = null;
  private readonly batch = new BatchSize();

  constructor(options: SummaryVirtualViewDataProviderOptions) {
    this.origin = options.origin;
    this.summary = options.summary;
    this.filter = options.filter ?? null;
    this.text = options.text ?? null;
    this.dbKey = options.dbKey ?? null;
    this.idPrefixes = normalizeDocIdPrefixes(options.idPrefix);
  }

  /** Whether a document id passes this provider's id-prefix filter. */
  private inIdScope(docId: string): boolean {
    return this.idPrefixes === undefined || matchesAnyDocIdPrefix(docId, this.idPrefixes);
  }

  onFilingChanges(changes: FilingRefChanges): void {
    if (changes === "all") {
      this.pendingFilingAll = true;
      this.pendingFilingDocIds.clear();
      return;
    }
    if (this.pendingFilingAll || !this.dbKey) {
      return;
    }
    const prefix = `${this.dbKey}/`;
    for (const ref of changes) {
      if (ref.startsWith(prefix)) {
        this.pendingFilingDocIds.add(ref.slice(prefix.length));
      }
    }
  }

  /** Build the `folders()` lookup for one document. */
  private foldersLookup(docId: string): ((store: string) => readonly string[]) | undefined {
    const join = this.view?.getFilingJoin();
    if (!join || !this.dbKey) {
      return undefined;
    }
    const physRef = `${this.dbKey}/${docId}`;
    return (store: string) => join.foldersOf(store, physRef);
  }

  /**
   * The summary entries to look at in this run:
   * - without a usable delta (first run, summary rebuilt): every entry;
   * - with a delta: the entries written since the last run plus documents
   *   that must be re-checked (`forced`: folder or text-match changes);
   * - when the filter is driven by one folder (`inFolder(store, id)` as
   *   (part of a top-level AND) filter): that folder's members (plus
   *   `forced`, plus known rows on a full run), skipping members that did
   *   not change when a delta exists.
   */
  private *candidateEntries(
    forced: ReadonlySet<string>,
    delta: { entries: DocumentSummaryEntry[]; changed: ReadonlySet<string> } | null,
    entryOf: (docId: string) => DocumentSummaryEntry | undefined,
  ): Iterable<DocumentSummaryEntry> {
    const join = this.view?.getFilingJoin();
    const driving = findDrivingFolder(this.filter);
    if (!driving || !join || !join.has(driving.store) || !this.dbKey) {
      if (!delta) {
        yield* this.summary.getAllEntries();
        return;
      }
      yield* delta.entries;
      for (const docId of forced) {
        if (!delta.changed.has(docId)) {
          const entry = entryOf(docId);
          if (entry) yield entry;
        }
      }
      return;
    }
    const prefix = `${this.dbKey}/`;
    const docIds = new Set<string>();
    for (const ref of join.membersOf(driving.store, driving.folderId)) {
      if (ref.startsWith(prefix)) {
        const docId = ref.slice(prefix.length);
        if (!delta || delta.changed.has(docId)) {
          docIds.add(docId);
        }
      }
    }
    for (const docId of forced) {
      docIds.add(docId);
    }
    if (!delta) {
      for (const docId of this.knownDocIds) {
        docIds.add(docId);
      }
    }
    for (const docId of docIds) {
      const entry = this.summary.getEntry(docId);
      if (entry) {
        yield entry;
      }
    }
  }

  getOrigin(): string {
    return this.origin;
  }

  init(view: VirtualView): void {
    this.view = view;
    for (const column of view.getColumns()) {
      if (column.valueFunction && !column.expression) {
        throw new Error(
          `Column '${column.name}' uses a JS valueFunction, which summary-backed views do not support — ` +
          `use a declarative 'expression' instead.`
        );
      }
    }
  }

  /**
   * Whether this provider remembers which documents it delivered (default).
   * Views kept in SQLite turn it off: the view knows its documents, and a
   * million ids would sit in memory for nothing. Removals are then always
   * sent (unknown ones are ignored), and a rescan from the start resets the
   * origin (VirtualViewDataChange.resetOrigin).
   */
  setTrackKnownDocIds(track: boolean): void {
    this.trackKnownDocIds = track;
    if (!track) this.knownDocIds.clear();
  }

  async update(options?: VirtualViewUpdateOptions): Promise<void> {
    if (!this.view) {
      throw new Error("Data provider not initialized - call init() first");
    }
    const view = this.view;

    // Keep the underlying summary current first; the expensive part
    // (changefeed consumption) honors the caller's progress/cancel options.
    let stopped = false;
    const onProgress = options?.onProgress;
    const noting: VirtualViewUpdateOptions | undefined = onProgress
      ? {
          ...options,
          onProgress: (progress) => {
            const result = onProgress({ ...progress, source: this.origin });
            if (result === false) stopped = true;
            return result;
          },
        }
      : options;
    await this.summary.update(noting);
    // A summary restored from its table keeps the rows there: runs read the
    // rows they need (the changes, or every row page by page on a full run)
    // instead of loading all of them. Runs driven by a folder look entries
    // up by id one by one and load them all.
    const fromTable = !this.summary.hasAllEntries() && !this.drivingFolderJoin();
    if (!fromTable) await this.summary.ensureAllEntries?.();
    if (stopped || options?.signal?.aborted) {
      return;
    }

    // Full-text pre-filter: bring the index up to date and resolve the
    // match set once per run. Documents whose membership flipped OR whose
    // normalized score changed since the last run must be re-evaluated
    // even when their summary entry is unchanged (index backfills change
    // matches without changeSeq bumps; a new top hit shifts the
    // normalization of every other score).
    let textScores: Map<string, number> | null = null;
    let textScoresRaw: Map<string, number> | null = null;
    let flippedTextMatches: Set<string> | null = null;
    if (this.text) {
      await this.text.index.update(noting);
      if (stopped || options?.signal?.aborted) {
        return;
      }
      if (!this.text.index.isEnabled()) {
        throw new MindooQueryError(
          `View has a text clause, but full-text indexing is not enabled for this database ` +
          `(enable it via setFulltextSetup({ enabled: true }), see docs/fulltext-search.md).`,
          "fulltext-not-enabled"
        );
      }
      const clause = this.text.clause;
      const hits = await this.text.index.searchHits(clause.query, {
        fields: clause.fields,
        prefix: clause.prefix,
        fuzzy: clause.fuzzy,
        combineWith: clause.combineWith,
      });
      // Normalize relative to the best hit of this run (hits are sorted
      // best-first): the top hit scores 1.0, everything else 0..1. Clamped
      // defensively (BM25 IDF can go negative in degenerate corpora) and
      // rounded to 2 decimals so tiny BM25 shifts don't churn
      // threshold-based category formulas on every update.
      const maxScore = hits.length > 0 ? hits[0].score : 0;
      textScores = new Map();
      textScoresRaw = new Map();
      for (const hit of hits) {
        const ratio = maxScore > 0 ? hit.score / maxScore : hit.score === maxScore ? 1 : 0;
        const normalized = Math.round(Math.min(1, Math.max(0, ratio)) * 100) / 100;
        textScores.set(hit.docId, normalized);
        textScoresRaw.set(hit.docId, hit.score);
      }
      if (this.lastTextScores) {
        flippedTextMatches = new Set<string>();
        for (const [docId, score] of textScores) {
          if (this.lastTextScores.get(docId) !== score) {
            flippedTextMatches.add(docId);
          }
        }
        for (const docId of this.lastTextScores.keys()) {
          if (!textScores.has(docId)) {
            flippedTextMatches.add(docId);
          }
        }
      }
    }

    const columns = view.getColumns();

    // Filing changes consumed by this run (re-checked even when their
    // summary entry is unchanged; see onFilingChanges).
    const filingAll = this.pendingFilingAll;
    const filingDocIds = this.pendingFilingDocIds;
    this.pendingFilingAll = false;
    this.pendingFilingDocIds = new Set();

    // Incremental read: only the entries the summary wrote since the last
    // run (O(changes) instead of a scan of every entry). Without a usable
    // position (first run, summary rebuilt, too far behind) or when
    // everything must be re-checked, the run evaluates every entry.
    const position = this.summary.getPosition();
    const storeDelta = filingAll
      ? null
      : fromTable
        ? await this.summary.readChangesSince(this.appliedPosition)
        : this.summary.getChangesSince(this.appliedPosition);
    const delta = storeDelta
      ? { entries: storeDelta.entries, changed: new Set(storeDelta.entries.map((entry) => entry.docId)) }
      : null;
    const forced = new Set<string>(filingDocIds);
    for (const docId of flippedTextMatches ?? []) {
      forced.add(docId);
    }

    let change = new VirtualViewDataChange(this.origin);
    if (!this.trackKnownDocIds && !delta) {
      change.resetOrigin = true;
    }

    // Entries that vanished from the summary map entirely (tombstones/
    // purges), sent with the first batch. Documents that merely stopped
    // matching the filter are re-evaluated below (their entry changed, or
    // they were forced).
    const removalCandidates: string[] = storeDelta
      ? [...storeDelta.removedDocIds, ...forced]
      : Array.from(this.knownDocIds);
    // Entries of documents looked up by id (removal checks, forced re-checks).
    const lookedUp = fromTable
      ? await this.summary.getEntries([...new Set([...removalCandidates, ...forced])])
      : null;
    const entryOf = (docId: string) => (lookedUp ? lookedUp.get(docId) : this.summary.getEntry(docId));
    for (const docId of removalCandidates) {
      if ((!this.trackKnownDocIds || this.knownDocIds.has(docId)) && !entryOf(docId)) {
        change.removeEntry(docId);
        this.knownDocIds.delete(docId);
      }
    }

    // Entries in write order can be applied in batches with a checkpoint:
    // after each batch the applied position is the last entry's sequence,
    // so an interrupted run (or a restart) continues with the entries
    // written after it, as an incremental run. Runs driven by a folder or
    // with forced documents have no such order: they are applied as of the
    // position of this run, and what is left of them is re-checked by the
    // next run like documents whose folders changed.
    const ordered = forced.size === 0 && !this.drivingFolderJoin() ? await this.entriesInWriteOrder(delta) : null;
    if (!ordered && !delta && fromTable) {
      // Every entry, but not in write order (rows of an older version).
      await this.summary.ensureAllEntries?.();
    }
    const unordered = ordered ? null : [...this.candidateEntries(forced, delta, entryOf)];
    const candidates: Iterable<DocumentSummaryEntry> | AsyncIterable<DocumentSummaryEntry> = ordered?.entries ?? unordered!;
    const total = ordered ? ordered.total : unordered!.length;
    // What is left is written with every batch: not too often for many.
    const atLeast = unordered ? Math.ceil(total / 20) : 1;
    this.batch.start(options, DEFAULT_ROW_BATCH, atLeast);
    let processed = 0;
    let inBatch = 0;
    let lastPause = Date.now();

    try {
      for await (const entry of candidates) {
        this.evaluateEntry(entry, change, columns, textScores, textScoresRaw);
        processed++;
        if (++inBatch < this.batch.size || processed === total) continue;
        // Batch boundary: apply, checkpoint, report, maybe stop.
        inBatch = 0;
        if (unordered) {
          this.appliedPosition = position;
          this.unfinished = new Set(unordered.slice(processed).map((left) => left.docId));
        } else {
          this.appliedPosition = { generation: position.generation, seq: entry.updateSeq! };
        }
        if (change.hasChanges()) view.applyChanges(change);
        change = new VirtualViewDataChange(this.origin);
        // Let SQLite writes keep pace (and the caller's events run).
        try {
          await view.sqlSettled();
        } catch (error) {
          // A batch was not written: start over on the next run.
          this.appliedPosition = null;
          throw error;
        }
        this.batch.applied(atLeast);
        if (options?.signal && Date.now() - lastPause > PAUSE_AFTER_MS) {
          await new Promise((resolve) => setTimeout(resolve, 0));
          lastPause = Date.now();
        }
        if (onProgress?.({ processed, total, origin: this.origin, phase: "view", source: this.origin }) === false || options?.signal?.aborted) {
          // What is left is evaluated with the scores of the next run, and
          // what was applied is compared with these.
          this.lastTextScores = textScores;
          return;
        }
        this.batch.next();
      }
      this.unfinished = null;
    } finally {
      for (const docId of this.unfinished ?? []) this.pendingFilingDocIds.add(docId);
      this.unfinished = null;
    }

    this.appliedPosition = position;
    this.lastTextScores = textScores;
    if (change.hasChanges()) {
      view.applyChanges(change);
    }
    onProgress?.({ processed, total, origin: this.origin, phase: "view", source: this.origin });
  }

  /** The folder join when a folder drives the candidates (see candidateEntries), else `null`. */
  private drivingFolderJoin(): unknown {
    const join = this.view?.getFilingJoin();
    const driving = findDrivingFolder(this.filter);
    return driving && join && join.has(driving.store) && this.dbKey ? join : null;
  }

  /**
   * The entries to evaluate in write order (ascending `updateSeq`): the
   * delta's entries (already in that order), or every entry. `null` when an
   * entry has no sequence (restored from an old cache): no checkpoints then.
   */
  private async entriesInWriteOrder(
    delta: { entries: DocumentSummaryEntry[] } | null,
  ): Promise<{ entries: Iterable<DocumentSummaryEntry> | AsyncIterable<DocumentSummaryEntry>; total: number } | null> {
    if (delta) {
      for (const entry of delta.entries) {
        if (typeof entry.updateSeq !== "number") return null;
      }
      return { entries: delta.entries, total: delta.entries.length };
    }
    // Every entry: streamed from the summary table where the rows are there.
    // A view that does not track its documents is rebuilt (resetOrigin):
    // table rows its filter (and full-text clause) cannot match are not
    // read at all.
    const entries = await this.summary.openEntriesInWriteOrder(this.trackKnownDocIds ? null : await this.tableNarrowing());
    return entries ? { entries, total: this.summary.getSize() } : null;
  }

  /** The SQL condition narrowing a full run read from the summary table (see DocumentSummaryStore.tableCondition). */
  private async tableNarrowing(): Promise<{ sql: string; params: SqliteValue[] } | null> {
    if (typeof this.summary.tableCondition !== "function") return null;
    let text: FulltextSqlSource | null = null;
    if (this.text && typeof this.text.index.sqlSource === "function") {
      const clause = this.text.clause;
      const source = await this.text.index.sqlSource(clause.query, {
        fields: clause.fields,
        prefix: clause.prefix,
        fuzzy: clause.fuzzy,
        combineWith: clause.combineWith,
      });
      // No match possible: nothing to read (the run still removes as usual).
      if (source === "none") return { sql: "0", params: [] };
      text = source;
    }
    return this.summary.tableCondition(this.filter, this.idPrefixes, text);
  }

  /** Adds (or removes) one summary entry's row to `change`. */
  private evaluateEntry(
    entry: DocumentSummaryEntry,
    change: VirtualViewDataChange,
    columns: VirtualViewColumn[],
    textScores: Map<string, number> | null,
    textScoresRaw: Map<string, number> | null,
  ): void {
    if (!this.inIdScope(entry.docId)) {
      // Only reachable for rows restored from a cache built with a
      // different prefix filter (see importCacheState).
      if (!this.trackKnownDocIds || this.knownDocIds.has(entry.docId)) {
        change.removeEntry(entry.docId);
        this.knownDocIds.delete(entry.docId);
      }
      return;
    }
    let evaluationDoc = buildSummaryEvaluationDoc(entry.fields, entry.lastModified);
    // Mirror the full-text relevance as managed pseudo-fields (like
    // `_lastModified`), so column/category formulas can grade match
    // quality: `_textScore` is normalized 0..1 relative to the best hit
    // of this search run, `_textScoreRaw` is the engine's raw score.
    // Copy before extending — buildSummaryEvaluationDoc may return the
    // stored field map itself.
    if (textScores !== null && textScores.has(entry.docId)) {
      evaluationDoc = {
        ...evaluationDoc,
        _textScore: textScores.get(entry.docId),
        _textScoreRaw: textScoresRaw!.get(entry.docId),
      };
    }
    const context: ExpressionEvaluationContext = {
      doc: evaluationDoc,
      values: {},
      origin: this.origin,
      docId: entry.docId,
      lastModifiedAt: new Date(entry.lastModified).toISOString(),
      decryptionKeyId: entry.decryptionKeyId,
      variables: {},
      folders: this.foldersLookup(entry.docId),
    };

    const passesFilter =
      (textScores === null || textScores.has(entry.docId)) &&
      (!this.filter || expressionToBoolean(evaluateExpression(this.filter, context)));

    if (passesFilter) {
      change.addEntry(
        entry.docId,
        this.computeColumnValues(columns, context),
        entry.decryptionKeyId ?? undefined
      );
      if (this.trackKnownDocIds) this.knownDocIds.add(entry.docId);
    } else if (!this.trackKnownDocIds || this.knownDocIds.has(entry.docId)) {
      change.removeEntry(entry.docId);
      this.knownDocIds.delete(entry.docId);
    }
  }

  private computeColumnValues(
    columns: VirtualViewColumn[],
    context: ExpressionEvaluationContext
  ): Record<string, unknown> {
    const values: Record<string, unknown> = {};
    for (const column of columns) {
      if (column.expression) {
        values[column.name] = evaluateExpression(column.expression, { ...context, values });
      } else {
        // The evaluation doc carries the extracted fields plus the mirrored
        // managed fields (`_lastModified`, slim `_attachments`).
        values[column.name] = getSummaryFieldValue(context.doc, column.name);
      }
    }
    return values;
  }

  reset(): void {
    this.appliedPosition = null;
    this.knownDocIds.clear();
    this.lastTextScores = null;
    this.pendingFilingAll = false;
    this.pendingFilingDocIds.clear();
    this.unfinished = null;
  }

  // ---------------------------------------------------------------------------
  // Cache serialization (ephemeral views are typically not cached, but the
  // provider supports it for symmetry with the MindooDB provider)
  // ---------------------------------------------------------------------------

  exportCacheState(): unknown {
    const pending = new Set([...this.pendingFilingDocIds, ...(this.unfinished ?? [])]);
    return {
      appliedPosition: this.appliedPosition,
      knownDocIds: Array.from(this.knownDocIds),
      idPrefixes: this.idPrefixes,
      pendingFilingAll: this.pendingFilingAll || undefined,
      pendingFilingDocIds: pending.size > 0 ? Array.from(pending) : undefined,
    };
  }

  importCacheState(state: unknown): void {
    const s = state as {
      appliedPosition?: SummaryStorePosition | null;
      knownDocIds?: string[];
      cursor?: ProcessChangesCursor | null;
      pendingFilingAll?: boolean;
      pendingFilingDocIds?: string[];
      idPrefixes?: string[];
    };
    // Older caches stored a changefeed watermark instead: rescan once.
    this.appliedPosition =
      s.appliedPosition && typeof s.appliedPosition.generation === "string" ? { ...s.appliedPosition } : null;
    if (s.knownDocIds) {
      this.knownDocIds = new Set(s.knownDocIds);
    }
    this.pendingFilingAll = s.pendingFilingAll === true;
    this.pendingFilingDocIds = new Set(s.pendingFilingDocIds ?? []);
    // Built with a different id-prefix filter: re-evaluate every entry once
    // (the full run also drops rows outside the new filter).
    if (!sameIdPrefixes(s.idPrefixes, this.idPrefixes)) {
      this.appliedPosition = null;
    }
  }
}

