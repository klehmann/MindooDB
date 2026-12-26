import type { ProcessChangesCursor } from "../../types";
import { matchesAnyDocIdPrefix, normalizeDocIdPrefixes } from "../../utils/idGeneration";

/**
 * Fixed ID of the per-database setup document. It syncs like any other
 * document, giving users/apps (e.g. the Haven UI) one shared place to
 * configure database-level settings across all replicas. Custom-ID
 * documents share seeded Automerge ancestry, so independently created
 * `dbsetup` documents merge cleanly.
 */
export const DB_SETUP_DOC_ID = "dbsetup";

/**
 * Field of the {@link DB_SETUP_DOC_ID} document holding the
 * {@link SummaryConfig} used by summary stores that were not given an
 * explicit configuration in code.
 */
export const SUMMARY_SETUP_FIELD = "summarySetup";

/**
 * Configuration describing which document fields are copied into the
 * summary buffer (see docs/adhoc-queries.md).
 *
 * The summary is a derived, local index — unlike Notes summary items the
 * configuration is NOT part of the documents. Changing it never rewrites
 * documents; it only triggers a resumable backfill run over the changefeed.
 */
export interface SummaryConfig {
  /**
   * When `true` (default), every non-underscore top-level field whose value
   * is a scalar (string/number/boolean/null) or an array of scalars is
   * included automatically, as long as its serialized size does not exceed
   * {@link maxValueBytes}.
   */
  autoInclude?: boolean;

  /**
   * Size cap (approximate, JSON-serialized length) for auto-included
   * values. Values above the cap are skipped — queries on such fields see
   * them as absent. Explicitly `include`d paths are NOT subject to the cap.
   * Default: 1024.
   */
  maxValueBytes?: number;

  /**
   * Dot-separated paths to include explicitly. Unlike auto-include these
   * may be nested (`"meta.author"`), may resolve to non-scalar values, and
   * bypass the size cap. The value is stored under the full path as key.
   */
  include?: string[];

  /**
   * Dot-separated paths to exclude. Wins over auto-include and `include`;
   * an exclude also covers all nested paths below it.
   */
  exclude?: string[];

  /**
   * When `true` (default), a slim projection of the document's
   * `_attachments` array (`fileName`, `size`, `mimeType`, `createdAt` per
   * attachment) is stored in the summary, so attachment expressions
   * (`attachmentNames()`, `attachmentLengths()`, `attachmentCount()`) work
   * on the summary path. Internal plumbing (`lastChunkId`,
   * `decryptionKeyId`) and the creator's full signing key (`createdBy`)
   * are deliberately not copied.
   */
  includeAttachments?: boolean;

  /**
   * When `true` (default), a slim projection of the document's `_encryptFor`
   * map (`kind`, `label`, `addedAt`, `removedAt` per recipient) is stored in
   * the summary, so documents created with per-document sealed keys can be
   * filtered and categorized by recipient without materializing them. The
   * adding/removing users' full signing keys (`addedBy`, `removedBy`) and the
   * internal `keyFingerprint` are deliberately not copied.
   *
   * Only sealed documents carry the field, so enabling this costs nothing for
   * databases that do not use per-document recipients.
   */
  includeRecipients?: boolean;

  /**
   * Restrict the summary to documents whose id matches one of these
   * prefixes (boundary-aware, see `matchesDocIdPrefix`: `"m"` matches `m`
   * and `m_…`, `"m_r3"` matches `m_r3_…`). Documents outside the scope are
   * skipped BEFORE they are loaded or decrypted, so a database that mixes
   * queryable records with bulky internal documents (spreadsheet chunks,
   * attachment helpers, archives) only pays materialization for the part
   * its views and queries actually need.
   *
   * Summary-backed reads (`db.query()`, `db.queryView()`, summary views)
   * see only documents inside the scope. A view or query that asks for an
   * `idPrefix` outside the scope falls back to (views) or requires
   * (queries, `allowFullScan`) the materialized-document path.
   *
   * Omit or pass an empty list for no restriction (default). Changing the
   * scope triggers the usual resumable backfill; entries that fall out of
   * the scope are dropped immediately.
   */
  idPrefixes?: string[];

  /**
   * Field indexes of the summary rows, for summaries kept in a SQLite
   * `SummaryTable` (see docs/cachesupport.md). Each entry is a top-level
   * field or a list of fields (a composite index, e.g.
   * `["folder", "receivedAt"]` for "one folder, newest first"). Queries that
   * filter a leading field with `eq`, sort by it or look for places by it
   * (`["lat", "lng"]`, see docs/geo-search.md) run in SQL on the index;
   * all others scan the summary in memory. `type` and `_lastModified` are
   * always indexed.
   *
   * Indexes cost space and write time per row; declare the fields that
   * queries filter and sort by. Changing them rewrites the rows' sort keys,
   * but never re-extracts documents.
   */
  indexes?: Array<string | string[]>;
}

/** Indexes every summary table has (see {@link SummaryConfig.indexes}). */
export const DEFAULT_SUMMARY_INDEXES: readonly string[][] = [["type"], ["_lastModified"]];

/** {@link SummaryConfig} with all defaults applied. */
export interface ResolvedSummaryConfig {
  autoInclude: boolean;
  maxValueBytes: number;
  include: string[];
  exclude: string[];
  includeAttachments: boolean;
  includeRecipients: boolean;
  /** Normalized id-prefix scope, or `null` for every document. */
  idPrefixes: string[] | null;
  /** Declared indexes plus the defaults, without duplicates. */
  indexes: string[][];
}

/**
 * A field name SQL can address as a JSON path of the summary rows: a
 * top-level key without dots, quotes (`"` or `'`), backslashes or control
 * characters. The name becomes part of the SQL text (index expressions
 * cannot take parameters), so anything else could change the statement.
 * Queries on other fields are answered in JavaScript; indexes on them are
 * not created.
 */
export function isIndexableSummaryField(field: string): boolean {
  return field.length > 0 && !field.includes(".") && !/["'\\\u0000-\u001f]/.test(field) && !(field in Object.prototype);
}

/**
 * The SQL string literal of the JSON path of a top-level summary field,
 * e.g. `'$."status"'`. Throws for a name {@link isIndexableSummaryField}
 * rejects, so no caller can put an unchecked name into SQL.
 */
export function summaryFieldPathLiteral(field: string): string {
  if (!isIndexableSummaryField(field)) {
    throw new Error(`Field name cannot be used in SQL: ${JSON.stringify(field)}`);
  }
  return `'$."${field}"'`;
}

function resolveIndexes(indexes: SummaryConfig["indexes"]): string[][] {
  const result: string[][] = [];
  const seen = new Set<string>();
  for (const raw of [...DEFAULT_SUMMARY_INDEXES, ...(indexes ?? [])]) {
    const fields = (typeof raw === "string" ? [raw] : Array.isArray(raw) ? raw : []).filter(
      (field): field is string => typeof field === "string" && isIndexableSummaryField(field),
    );
    const key = JSON.stringify(fields);
    if (fields.length === 0 || seen.has(key)) continue;
    seen.add(key);
    result.push(fields);
  }
  return result;
}

export const DEFAULT_SUMMARY_MAX_VALUE_BYTES = 1024;

export function resolveSummaryConfig(config?: SummaryConfig): ResolvedSummaryConfig {
  return {
    autoInclude: config?.autoInclude ?? true,
    maxValueBytes: Math.max(0, config?.maxValueBytes ?? DEFAULT_SUMMARY_MAX_VALUE_BYTES),
    include: [...(config?.include ?? [])],
    exclude: [...(config?.exclude ?? [])],
    includeAttachments: config?.includeAttachments ?? true,
    includeRecipients: config?.includeRecipients ?? true,
    idPrefixes: normalizeDocIdPrefixes(config?.idPrefixes)?.sort() ?? null,
    indexes: resolveIndexes(config?.indexes),
  };
}

/**
 * Whether every document matching `prefixes` (a view's or query's id
 * filter; `undefined` = all documents) lies inside the summary `scope`
 * (`null` = unrestricted). A requested prefix is inside the scope when it
 * equals a scope prefix or extends one at a `_` boundary.
 */
export function isIdPrefixFilterCoveredByScope(
  prefixes: readonly string[] | undefined,
  scope: readonly string[] | null,
): boolean {
  if (scope === null) return true;
  if (prefixes === undefined) return false;
  return prefixes.every((prefix) => matchesAnyDocIdPrefix(prefix, scope));
}

/**
 * Extract a {@link SummaryConfig} from an untyped value (the
 * `summarySetup` field of the synced setup document). Unknown properties
 * are dropped and wrongly-typed ones ignored, so a malformed document can
 * never break summary maintenance. Returns `undefined` when the value is
 * not an object (missing field, deleted document) — callers fall back to
 * the default configuration.
 */
export function sanitizeSummaryConfig(value: unknown): SummaryConfig | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const raw = value as Record<string, unknown>;
  const config: SummaryConfig = {};
  if (typeof raw.autoInclude === "boolean") {
    config.autoInclude = raw.autoInclude;
  }
  if (typeof raw.maxValueBytes === "number" && Number.isFinite(raw.maxValueBytes)) {
    config.maxValueBytes = raw.maxValueBytes;
  }
  const stringList = (input: unknown): string[] | undefined =>
    Array.isArray(input)
      ? input.filter((item): item is string => typeof item === "string")
      : undefined;
  const include = stringList(raw.include);
  if (include) {
    config.include = include;
  }
  const exclude = stringList(raw.exclude);
  if (exclude) {
    config.exclude = exclude;
  }
  if (typeof raw.includeAttachments === "boolean") {
    config.includeAttachments = raw.includeAttachments;
  }
  if (typeof raw.includeRecipients === "boolean") {
    config.includeRecipients = raw.includeRecipients;
  }
  const idPrefixes = stringList(raw.idPrefixes);
  if (idPrefixes) {
    config.idPrefixes = idPrefixes;
  }
  if (Array.isArray(raw.indexes)) {
    config.indexes = raw.indexes.flatMap((item): Array<string | string[]> =>
      typeof item === "string" ? [item] : Array.isArray(item) ? [stringList(item) ?? []] : [],
    );
  }
  return config;
}

/**
 * Deterministic fingerprint of a summary configuration. Persisted alongside
 * the summary cache; a mismatch on restore (or a config change at runtime)
 * marks the summary as `"rebuilding"` and triggers a backfill.
 *
 * Every field the extraction depends on must appear here. Adding one
 * invalidates persisted caches written by older versions — which is the
 * point: entries extracted before the field existed do not carry it, so
 * serving them while reporting the field as covered would be a coverage lie.
 */
/**
 * Bumped when extraction changes what an unchanged configuration stores, so
 * persisted buffers from older builds are rebuilt instead of silently lacking
 * fields. 2: timestamps are auto-included as ISO 8601 strings.
 */
export const SUMMARY_EXTRACTION_VERSION = 2;

export function computeSummaryConfigFingerprint(config: ResolvedSummaryConfig): string {
  return JSON.stringify({
    extractionVersion: SUMMARY_EXTRACTION_VERSION,
    autoInclude: config.autoInclude,
    maxValueBytes: config.maxValueBytes,
    include: [...config.include].sort(),
    exclude: [...config.exclude].sort(),
    includeAttachments: config.includeAttachments,
    includeRecipients: config.includeRecipients,
    // Only present when set, so unscoped caches of older builds stay valid.
    ...(config.idPrefixes ? { idPrefixes: config.idPrefixes } : {}),
  });
}

/** One document's entry in the summary buffer. */
export interface DocumentSummaryEntry {
  docId: string;
  /**
   * Flat map of extracted values. Auto-included top-level fields are keyed
   * by field name; explicitly included paths are keyed by their full
   * dot-path. Use `getSummaryFieldValue()` for path-aware lookups.
   */
  fields: Record<string, unknown>;
  lastModified: number;
  /** Changefeed sequence of the change this entry was extracted from. */
  changeSeq: number;
  decryptionKeyId: string | null;
  /**
   * The store's own modification sequence of this entry (see
   * `DocumentSummaryStore.getChangesSince`): bumped on every write of the
   * entry, including configuration backfills, unlike `changeSeq`.
   * Missing on entries persisted by older versions.
   */
  updateSeq?: number;
}

/** Position in a summary store's modification sequence. */
export interface SummaryStorePosition {
  /** Changes when the store is reset or rebuilt from scratch. */
  generation: string;
  seq: number;
}

/** Result of `DocumentSummaryStore.getChangesSince`. */
export interface SummaryStoreChanges extends SummaryStorePosition {
  /** Entries written after the given position (latest state each). */
  entries: DocumentSummaryEntry[];
  /** Documents removed after the given position. */
  removedDocIds: string[];
}

/**
 * Coverage state reported by query results: `"full"` when the summary
 * reflects the current configuration for all documents, `"rebuilding"`
 * while a config-change backfill is still in progress (entries extracted
 * with the previous configuration may still be served).
 */
export type SummaryCoverage = "full" | "rebuilding";

/** Serialized shape of one persisted summary bucket. */
export interface SummaryBucketPayload {
  entries: DocumentSummaryEntry[];
}

/** Serialized shape of the persisted summary metadata record. */
export interface SummaryMetaPayload {
  cursor: ProcessChangesCursor | null;
  configFingerprint: string;
  bucketCount: number;
  needsBackfill: boolean;
  backfillCursor: ProcessChangesCursor | null;
  /** Modification-sequence state (missing in caches of older versions). */
  generation?: string;
  updateSeq?: number;
  /** First seq the tombstone list covers completely. */
  tombstoneHorizon?: number;
  tombstones?: Array<[number, string]>;
  /** Sequence ranges (start exclusive, end inclusive) a crashed run may have handed out. */
  lostSeqRanges?: Array<[number, number]>;
  /** Journal chain continuing this snapshot (see DocumentSummaryStore.flushToCache). */
  journalWriter?: string;
  journalBase?: number;
}

/** One journal segment of the summary cache: what changed since the previous flush. */
export interface SummaryJournalSegment {
  entries: DocumentSummaryEntry[];
  removed: string[];
  /** Tombstones added since the previous flush (not the whole list). */
  tombstones: Array<[number, string]>;
  /** Meta at the time of the flush, without the tombstone list. */
  meta: Omit<SummaryMetaPayload, "tombstones">;
}
