import type { MindooDB } from "../types";
import type { MindooDBAppBooleanExpression } from "../expressions/types";
import { evaluateExpression, expressionToBoolean, type ExpressionEvaluationContext } from "../expressions";
import type { DocumentSummaryStore } from "../indexing/summary/DocumentSummaryStore";
import type { DocumentSummaryEntry } from "../indexing/summary/types";
import { buildSummaryEvaluationDoc } from "../indexing/summary/extractSummaryFields";
import {
  compileAfter,
  compileIdPrefixes,
  compileOrderBy,
  compileSummaryFilter,
  toSqlSortKeys,
  type CompiledSqlCondition,
} from "../indexing/summary/summarySql";
import type { SqliteValue } from "../appendonlystores/sqlite/SqliteDriver";
import { DEFAULT_NEAR_LIMIT } from "../indexing/fulltext/VectorIndex";
import { matchesAnyDocIdPrefix } from "../utils/idGeneration";
import { MindooQueryError, type MindooQuery, type MindooQueryOptions, type MindooQueryResult, type MindooQueryRow, type MindooQueryTextClause } from "./types";
import { checkSummaryQuery, executeQuery, parseQuery } from "./executeQuery";
import {
  compareCandidates,
  computeSortValues,
  effectiveSortKeys,
  getSummarySqlMinEntries,
  mergeCoverage,
  projectFields,
  queryOrigin,
} from "./queryInternals";
import { decodeQueryCursor, encodeQueryCursor } from "./queryCursor";

/** One database of a query across several ({@link queryAcross}). */
export interface MindooQueryAcrossSource {
  db: MindooDB;
  /** Replaces the query's `filter` for this source. */
  filter?: MindooDBAppBooleanExpression | string;
  /** Replaces the query's `idPrefix` for this source. */
  idPrefix?: string | string[];
  /** Replaces the query's `text` clause for this source. */
  text?: MindooQueryTextClause;
  /**
   * Name of the source in the rows (`row.origin`) and the last tie-breaker
   * of the order. Must be unique. Defaults to `<tenantId>/<dbId>`.
   */
  origin?: string;
}

interface Source {
  db: MindooDB;
  summary: DocumentSummaryStore;
  origin: string;
  query: MindooQuery;
}

/** A row while the query runs: its sort values and source. */
type Candidate = MindooQueryRow & { sortValues: unknown[]; origin: string };

const CURSOR_ORIGIN_SEPARATOR = "\u0000";

/**
 * One query over several databases (also of different tenants): the rows
 * of every source in one order, counted and paged together, each row
 * carrying its source's `origin`. Every source answers from its summary
 * buffer, like `db.query()`.
 *
 * When the summaries are rows of one SQLite table (the databases share a
 * local cache), the filters are exact in SQL and the order is plain
 * fields, SQLite selects, counts, orders and pages across all sources in
 * one query. Otherwise each source is queried and the rows are merged.
 *
 * Rows with equal sort values are ordered by document id, then by origin.
 * `include` is not supported (query a source's rows' related documents
 * with `db.query()`), nor `allowFullScan`.
 */
export async function queryAcross(
  sources: MindooQueryAcrossSource[],
  query: MindooQuery,
  options?: MindooQueryOptions
): Promise<MindooQueryResult> {
  if (sources.length === 0) {
    throw new MindooQueryError("A query across databases needs at least one source database.");
  }
  if (query.include) {
    throw new MindooQueryError("Queries across databases do not support include lookups: query a source with db.query() for those.");
  }
  if (query.related) {
    throw new MindooQueryError("Queries across databases do not support related entries: query a source with db.query() for those.");
  }
  if (options?.allowFullScan) {
    throw new MindooQueryError("Queries across databases are answered from summary buffers: allowFullScan is not supported.");
  }
  const resolved: Source[] = [];
  const origins = new Set<string>();
  for (const source of sources) {
    if (!source.db.getSummaryStore) {
      throw new MindooQueryError("A source database does not support summary stores.");
    }
    const origin = source.origin ?? `${source.db.getTenant().getId()}/${source.db.getStore().getId()}`;
    if (origins.has(origin)) {
      throw new MindooQueryError(`Duplicate source origin "${origin}": pass distinct 'origin' values when querying the same database twice.`);
    }
    origins.add(origin);
    resolved.push({
      db: source.db,
      summary: source.db.getSummaryStore(),
      origin,
      query: {
        ...query,
        ...(source.filter !== undefined ? { filter: source.filter } : {}),
        ...(source.idPrefix !== undefined ? { idPrefix: source.idPrefix } : {}),
        ...(source.text !== undefined ? { text: source.text } : {}),
      },
    });
  }
  const sortKeys = effectiveSortKeys(parseQuery(query));
  // Sources in origin order: the last tie-breaker, the same on both paths.
  resolved.sort((a, b) => (a.origin < b.origin ? -1 : a.origin > b.origin ? 1 : 0));

  return (await selectAcrossWithSql(resolved, query, options)) ?? (await mergeAcross(resolved, query, sortKeys, options));
}

/** Total order of rows across sources: sort values, document id, origin. */
function compareAcross(a: Candidate, b: Candidate, sortKeys: ReturnType<typeof effectiveSortKeys>): number {
  const result = compareCandidates(
    { ...a, evaluationDoc: {} },
    { ...b, evaluationDoc: {} },
    sortKeys
  );
  if (result !== 0) return result;
  return a.origin < b.origin ? -1 : a.origin > b.origin ? 1 : 0;
}

function encodeAcrossCursor(sortKeys: ReturnType<typeof effectiveSortKeys>, row: Candidate): string {
  return encodeQueryCursor(sortKeys, { sortValues: row.sortValues, docId: `${row.docId}${CURSOR_ORIGIN_SEPARATOR}${row.origin}` });
}

function decodeAcrossCursor(cursor: string, sortKeys: ReturnType<typeof effectiveSortKeys>): { sortValues: unknown[]; docId: string; origin: string } {
  const position = decodeQueryCursor(cursor, sortKeys);
  const at = position.docId.lastIndexOf(CURSOR_ORIGIN_SEPARATOR);
  if (at < 0) {
    throw new MindooQueryError("Query cursor is not valid: pass the nextCursor of a previous result unchanged.");
  }
  return { sortValues: position.sortValues, docId: position.docId.slice(0, at), origin: position.docId.slice(at + 1) };
}

function toRow(candidate: Candidate, fields: string[] | undefined): MindooQueryRow {
  const row: MindooQueryRow = {
    docId: candidate.docId,
    fields: projectFields(candidate.fields, fields),
    lastModified: candidate.lastModified,
    origin: candidate.origin,
  };
  if (candidate.textScore !== undefined) row.textScore = candidate.textScore;
  if (candidate.nearness !== undefined) row.nearness = candidate.nearness;
  if (candidate.distance !== undefined) row.distance = candidate.distance;
  return row;
}

/**
 * Every source queried on its own (unpaged, unprojected), the rows merged
 * in the order across sources and paged.
 */
async function mergeAcross(
  sources: Source[],
  query: MindooQuery,
  sortKeys: ReturnType<typeof effectiveSortKeys>,
  options?: MindooQueryOptions
): Promise<MindooQueryResult> {
  const candidates: Candidate[] = [];
  let coverage: MindooQueryResult["coverage"] = "full";
  for (const source of sources) {
    const { limit: _limit, offset: _offset, after: _after, fields: _fields, ...unpaged } = source.query;
    const result = await executeQuery(source.db, source.summary, unpaged, options);
    coverage = mergeCoverage(coverage, result.coverage);
    const origin = queryOrigin(source.db);
    for (const row of result.rows) {
      const doc = buildSummaryEvaluationDoc(row.fields, row.lastModified);
      const context: ExpressionEvaluationContext = {
        doc,
        values: {},
        origin,
        docId: row.docId,
        lastModifiedAt: new Date(row.lastModified).toISOString(),
        decryptionKeyId: null,
        variables: {},
      };
      candidates.push({ ...row, origin: source.origin, sortValues: computeSortValues(sortKeys, context, row.textScore, undefined, row.nearness, row.distance) });
    }
  }
  if (query.near) {
    // Each source found its nearest: keep the nearest of all of them.
    candidates.sort((a, b) => b.nearness! - a.nearness! || (a.docId < b.docId ? -1 : a.docId > b.docId ? 1 : 0));
    candidates.splice(Math.max(0, query.near.limit ?? DEFAULT_NEAR_LIMIT));
  }
  candidates.sort((a, b) => compareAcross(a, b, sortKeys));
  const total = candidates.length;
  let remaining = candidates;
  if (query.after !== undefined) {
    const position = decodeAcrossCursor(query.after, sortKeys);
    const anchor = { ...position, fields: {}, lastModified: 0 } as Candidate;
    remaining = candidates.filter((candidate) => compareAcross(candidate, anchor, sortKeys) > 0);
  }
  const offset = Math.max(0, query.offset ?? 0);
  const limit = query.limit === undefined ? undefined : Math.max(0, query.limit);
  const paged = remaining.slice(offset, limit === undefined ? undefined : offset + limit);
  const last = paged[paged.length - 1];
  const nextCursor = limit !== undefined && last && remaining.length > offset + paged.length ? encodeAcrossCursor(sortKeys, last) : undefined;
  const rows = paged.map((candidate) => toRow(candidate, query.fields));
  return nextCursor === undefined ? { rows, total, coverage } : { rows, total, coverage, nextCursor };
}

/**
 * The query in one SQL statement over the summary table the sources share,
 * or `null` when that is not possible (see {@link queryAcross}).
 */
async function selectAcrossWithSql(
  sources: Source[],
  query: MindooQuery,
  options?: MindooQueryOptions
): Promise<MindooQueryResult | null> {
  if (query.near || query.geo || sources.some((source) => source.query.text)) return null;
  // The same checks as db.query(), for every source.
  const parsed = sources.map((source) => parseQuery(source.query));
  const idPrefixesBySource: Array<string[] | undefined> = [];
  for (const [i, source] of sources.entries()) {
    await source.summary.ensureConfigLoaded?.();
    idPrefixesBySource.push(await checkSummaryQuery(source.summary, parsed[i]));
  }
  let size = 0;
  for (const source of sources) {
    if (typeof source.summary.syncTable !== "function") return null;
    await source.summary.update(options);
    size += source.summary.getSize();
  }
  if (size < getSummarySqlMinEntries()) return null;
  const tables = await Promise.all(sources.map((source) => source.summary.syncTable()));
  const table = tables[0];
  if (!table || tables.some((other) => other !== table) || typeof table.selectRows !== "function") return null;
  const keys = sources.map((source) => source.summary.getCachePrefix());
  if (new Set(keys).size !== keys.length) return null;

  // Per source: its rows and exactly its filter.
  const sortKeys = effectiveSortKeys(parsed[0]);
  const alternatives: string[] = [];
  const params: SqliteValue[] = [];
  for (const [i, source] of sources.entries()) {
    const config = source.summary.getConfig();
    const sortFields = new Set(source.summary.getSortFields());
    const context = {
      isPlainField: (path: string) => !config.include.some((included) => included.startsWith(`${path}.`)),
      isSortField: (field: string) => sortFields.has(field),
      collation: table.collation,
    };
    if (toSqlSortKeys(sortKeys, context) === null) return null;
    const conditions: CompiledSqlCondition[] = [];
    if (idPrefixesBySource[i]) conditions.push(compileIdPrefixes(idPrefixesBySource[i]!));
    if (parsed[i].filter) {
      const filter = compileSummaryFilter(parsed[i].filter!, context);
      if (!filter.exact) return null;
      conditions.push(filter);
    }
    alternatives.push(`(summary_key = ?${conditions.map((c) => ` AND (${c.sql})`).join("")})`);
    params.push(keys[i], ...conditions.flatMap((c) => c.params));
  }
  const sqlSortKeys = toSqlSortKeys(sortKeys, {
    isPlainField: () => true,
    isSortField: () => true,
    collation: table.collation,
  })!;
  // The source's rank (origin order) as the last tie-breaker.
  const rank = `CASE summary_key ${keys.map((key, i) => `WHEN '${key.replace(/'/g, "''")}' THEN ${i}`).join(" ")} END`;
  const where = alternatives.join(" OR ");

  let pageWhere = where;
  let pageParams = params;
  if (query.after !== undefined) {
    const position = decodeAcrossCursor(query.after, sortKeys);
    const sourceRank = sources.findIndex((source) => source.origin === position.origin);
    const after = compileAfter(sqlSortKeys, position, table.collation, [{ column: `(${rank})`, value: sourceRank }]);
    if (!after || sourceRank < 0) return null;
    pageWhere = `(${where}) AND (${after.sql})`;
    pageParams = [...params, ...after.params];
  }
  const total = await table.count(keys[0], { where, params, orderBy: null, summaryKeys: keys });
  const offset = Math.max(0, query.offset ?? 0);
  const limit = query.limit === undefined ? undefined : Math.max(0, query.limit);
  const orderBy = `${compileOrderBy(sqlSortKeys)}, ${rank}`;
  const rows = await table.selectRows!(keys[0], {
    where: pageWhere,
    params: [...pageParams],
    orderBy,
    summaryKeys: keys,
    limit: limit === undefined ? undefined : limit + 1,
    offset,
  });
  const hasMore = limit !== undefined && rows.length > limit;
  const pageRows = limit === undefined ? rows : rows.slice(0, limit);

  // Rows re-checked in JavaScript (a document that changed after the table write).
  const bySource = new Map<string, string[]>();
  for (const row of pageRows) {
    if (!bySource.has(row.summaryKey!)) bySource.set(row.summaryKey!, []);
    bySource.get(row.summaryKey!)!.push(row.docId);
  }
  const entries = new Map<string, DocumentSummaryEntry>();
  for (const [i, source] of sources.entries()) {
    const ids = bySource.get(keys[i]);
    if (!ids) continue;
    for (const [docId, entry] of await source.summary.getEntries(ids)) entries.set(`${keys[i]}\u0000${docId}`, entry);
  }
  const candidates: Candidate[] = [];
  let coverage: MindooQueryResult["coverage"] = "full";
  for (const source of sources) coverage = mergeCoverage(coverage, source.summary.getCoverage());
  for (const row of pageRows) {
    const i = keys.indexOf(row.summaryKey!);
    const entry = entries.get(`${row.summaryKey}\u0000${row.docId}`);
    if (!entry) continue;
    const candidate = toCandidate(sources[i], parsed[i].filter ?? null, idPrefixesBySource[i], sortKeys, entry);
    if (candidate) candidates.push(candidate);
  }
  const last = candidates[candidates.length - 1];
  const nextCursor = hasMore && last ? encodeAcrossCursor(sortKeys, last) : undefined;
  const result = candidates.map((candidate) => toRow(candidate, query.fields));
  return nextCursor === undefined ? { rows: result, total, coverage } : { rows: result, total, coverage, nextCursor };
}

function toCandidate(
  source: Source,
  filter: MindooDBAppBooleanExpression | null,
  idPrefixes: string[] | undefined,
  sortKeys: ReturnType<typeof effectiveSortKeys>,
  entry: DocumentSummaryEntry
): Candidate | null {
  if (idPrefixes && !matchesAnyDocIdPrefix(entry.docId, idPrefixes)) return null;
  const doc = buildSummaryEvaluationDoc(entry.fields, entry.lastModified);
  const context: ExpressionEvaluationContext = {
    doc,
    values: {},
    origin: queryOrigin(source.db),
    docId: entry.docId,
    lastModifiedAt: new Date(entry.lastModified).toISOString(),
    decryptionKeyId: entry.decryptionKeyId,
    variables: {},
  };
  if (filter && !expressionToBoolean(evaluateExpression(filter, context))) return null;
  return {
    docId: entry.docId,
    fields: doc,
    lastModified: entry.lastModified,
    origin: source.origin,
    sortValues: computeSortValues(sortKeys, context),
  };
}
