import { matchesAnyDocIdPrefix, normalizeDocIdPrefixes } from "../utils/idGeneration";
import { selectTopK } from "./topK";
import { decodeQueryCursor, encodeQueryCursor } from "./queryCursor";
import { isIdPrefixFilterCoveredByScope } from "../indexing/summary/types";
import type { MindooDB, MindooDoc } from "../types";
import type { MindooDBAppExpression } from "../expressions/types";
import {
  analyzeExpressionRequirements,
  collectDecryptRequests,
  evaluateExpression,
  expressionToBoolean,
  findUnknownExpressionNode,
  getReferencedFields,
  parseMindooDBFormulaBooleanExpression,
  type DecryptRequest,
  type ExpressionEvaluationContext,
} from "../expressions";
import { decryptEncryptedField } from "../crypto/encryptedFields";
import type { DocumentSummaryStore } from "../indexing/summary/DocumentSummaryStore";
import type { DocumentSummaryEntry } from "../indexing/summary/types";
import type { SqliteValue } from "../appendonlystores/sqlite/SqliteDriver";
import {
  compileAfter,
  compileIdPrefixes,
  compileOrderBy,
  compileSummaryFilter,
  toSqlSortKeys,
  type CompiledSqlCondition,
} from "../indexing/summary/summarySql";
import { buildSummaryEvaluationDoc } from "../indexing/summary/extractSummaryFields";
import type { DocumentFullTextIndex } from "../indexing/fulltext/DocumentFullTextIndex";
import { DEFAULT_NEAR_LIMIT, MAX_VECTOR_LENGTH } from "../indexing/fulltext/VectorIndex";
import { prepareGeo, type GeoCondition } from "./geo";
import type { FulltextSqlSource } from "../cache/FulltextTable";
import type { SummaryTableSelect } from "../cache/SummaryTable";
import {
  MindooQueryError,
  type MindooQuery,
  type MindooQueryInclude,
  type ParsedMindooQuery,
  type ParsedMindooQueryInclude,
  type MindooQueryOptions,
  type MindooQueryResult,
  type MindooQueryRow,
  type MindooQuerySortKey,
} from "./types";
import {
  compareCandidates,
  computeSortValues,
  effectiveSortKeys,
  mergeCoverage,
  toResultRow,
  projectFields,
  queryOrigin,
  type CandidateRow,
  getSummarySqlMinEntries,
} from "./queryInternals";
import { resolveQueryRelated, validateQueryRelated, type RelatedResolution } from "./executeQueryRelated";
import {
  hydrateQueryIncludes,
  validateQueryIncludes,
  type IncludeParentBinding,
} from "./executeQueryInclude";

/**
 * Resolve and prepare the full-text index for a query with a `text`
 * clause: brings the index up to date, verifies indexing is enabled, and
 * returns the docId→score map of the matching documents. Queries on
 * databases without an enabled full-text index fail with
 * `fulltext-not-enabled` — there is deliberately no silent fallback scan
 * over document bodies.
 */
async function resolveTextClauseScores(
  db: MindooDB,
  query: ParsedMindooQuery,
  options?: MindooQueryOptions
): Promise<{ scores: Map<string, number>; index: DocumentFullTextIndex } | null> {
  const index = await prepareTextIndex(db, query, options);
  if (!index) {
    return null;
  }
  return { scores: await searchTextScores(index, query), index };
}

/** The docId→score map of every match of the query's text clause. */
async function searchTextScores(index: DocumentFullTextIndex, query: ParsedMindooQuery): Promise<Map<string, number>> {
  const text = query.text!;
  const hits = await index.searchHits(text.query, textSearchOptions(query));
  const scores = new Map<string, number>();
  for (const hit of hits) {
    scores.set(hit.docId, hit.score);
  }
  return scores;
}

function textSearchOptions(query: ParsedMindooQuery) {
  const text = query.text!;
  return { fields: text.fields, prefix: text.prefix, fuzzy: text.fuzzy, combineWith: text.combineWith };
}

/**
 * The full-text index for a query with a `text` clause, brought up to
 * date; `null` without a text clause. Fails with `fulltext-not-enabled`
 * when the database has no enabled full-text index.
 */
async function prepareTextIndex(
  db: MindooDB,
  query: ParsedMindooQuery,
  options?: MindooQueryOptions
): Promise<DocumentFullTextIndex | null> {
  const text = query.text;
  if (!text) {
    return null;
  }
  if (!db.getFullTextIndex) {
    throw new MindooQueryError(
      `This MindooDB instance does not support full-text search.`,
      "fulltext-not-enabled"
    );
  }
  const index = db.getFullTextIndex();
  await index.update(options);
  if (!index.isEnabled()) {
    throw new MindooQueryError(
      `Query has a text clause, but full-text indexing is not enabled for this database ` +
      `(enable it via setFulltextSetup({ enabled: true }), see docs/fulltext-search.md).`,
      "fulltext-not-enabled"
    );
  }
  return index;
}

/**
 * The index for a query with a `near` clause, brought up to date; `null`
 * without one. Fails with `fulltext-not-enabled` when the field's vectors
 * are not indexed.
 */
async function prepareVectorIndex(
  db: MindooDB,
  query: ParsedMindooQuery,
  options?: MindooQueryOptions
): Promise<DocumentFullTextIndex | null> {
  const near = query.near;
  if (!near) {
    return null;
  }
  const size = near.vector?.length;
  if (typeof near.field !== "string" || !(size >= 1 && size <= MAX_VECTOR_LENGTH) || !Array.from(near.vector).every(Number.isFinite)) {
    throw new MindooQueryError(`A near clause needs a field and a vector with 1 to ${MAX_VECTOR_LENGTH} numbers.`);
  }
  const index = db.getFullTextIndex?.();
  await index?.update(options);
  if (!index?.hasVectors(near.field)) {
    throw new MindooQueryError(
      `Query has a near clause, but the vectors in "${near.field}" are not indexed for this database ` +
      `(name the field in the vectors of setFulltextSetup(), see docs/vector-search.md).`,
      "fulltext-not-enabled"
    );
  }
  return index;
}

/**
 * Turn a caller's query into one the evaluator can run: formula source text
 * becomes an expression, and anything that is neither is rejected here.
 *
 * Both matter for the same reason. The evaluator returns `undefined` for a
 * node it does not recognize, and `undefined` as a filter means "no match" —
 * so a filter handed over as source text, or built by hand with a typo,
 * used to come back as an empty result set with `coverage: "full"`, which
 * reads exactly like a correct query over data that isn't there.
 */
export function parseQuery(query: MindooQuery): ParsedMindooQuery {
  return {
    ...query,
    filter: parseFilter(query.filter, "Query filter"),
    include: query.include ? parseIncludes(query.include, "") : undefined,
    related: query.related ? parseRelated(query.related) : undefined,
  } as ParsedMindooQuery;
}

function parseFilter(
  filter: MindooQuery["filter"],
  label: string
): ParsedMindooQuery["filter"] {
  if (typeof filter !== "string") {
    return filter;
  }
  try {
    return parseMindooDBFormulaBooleanExpression(filter);
  } catch (error) {
    throw new MindooQueryError(
      `${label} is not valid formula source: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

/** Formula-source filters are supported at every include level, not just the root. */
function parseIncludes(
  includes: Record<string, MindooQueryInclude>,
  slotPath: string
): Record<string, ParsedMindooQueryInclude> {
  const parsed: Record<string, ParsedMindooQueryInclude> = {};
  for (const [slot, include] of Object.entries(includes)) {
    const label = slotPath ? `${slotPath}.${slot}` : slot;
    parsed[slot] = {
      ...include,
      filter: parseFilter(include.filter, `Filter of include "${label}"`),
      include: include.include ? parseIncludes(include.include, label) : undefined,
    };
  }
  return parsed;
}

/** Formula-source filter and having of every related entry. */
function parseRelated(related: NonNullable<MindooQuery["related"]>): ParsedMindooQuery["related"] {
  if (typeof related !== "object" || related === null || Array.isArray(related)) {
    throw new MindooQueryError("related must be an object of named entries.");
  }
  const parsed: NonNullable<ParsedMindooQuery["related"]> = {};
  for (const [name, entry] of Object.entries(related)) {
    if (!entry || typeof entry !== "object") {
      throw new MindooQueryError(`Related "${name}" must be an object.`);
    }
    const { filter, having, ...rest } = entry;
    parsed[name] = {
      ...rest,
      ...(filter !== undefined ? { filter: parseFilter(filter, `Filter of related "${name}"`) } : {}),
      ...(having !== undefined ? { having: parseFilter(having, `Having of related "${name}"`) } : {}),
    };
  }
  return parsed;
}

/** All expressions a query references (filter + expression sort keys). */
function collectQueryExpressions(query: ParsedMindooQuery): MindooDBAppExpression[] {
  const expressions: MindooDBAppExpression[] = [];
  if (query.filter) {
    expressions.push(query.filter);
  }
  for (const sortKey of query.sortBy ?? []) {
    if (sortKey.expression) {
      expressions.push(sortKey.expression);
    }
  }
  return expressions;
}

/**
 * Guardrails shared by both execution paths: view-tree operations are never
 * answerable outside a materialized view, `decrypt` only with a full scan.
 */
function validateQueryExpressions(expressions: MindooDBAppExpression[], allowFullScan: boolean): void {
  for (const expression of expressions) {
    const unknown = findUnknownExpressionNode(expression);
    if (unknown !== null) {
      throw new MindooQueryError(
        `Query expression contains ${unknown}, which the expression language does not define. ` +
        `Build expressions with createViewLanguage() (or pass the filter as formula source text).`
      );
    }
    const requirements = analyzeExpressionRequirements(expression);
    if (requirements.filingStores.length > 0) {
      throw new MindooQueryError(
        `Query expressions cannot use folders() / inFolder(); they need a view that joins the filing store (VirtualViewBuilder.withFilingStore); ` +
        `ad-hoc queries and ephemeral query views cannot evaluate them.`
      );
    }
    if (requirements.needsViewContext) {
      throw new MindooQueryError(
        `Query expressions cannot use view-tree operations (${requirements.viewContextOperations.join(", ")}); ` +
        `these only evaluate inside a materialized view (use db.queryView() with categories instead).`
      );
    }
    if (requirements.needsDecryption && !allowFullScan) {
      throw new MindooQueryError(
        `Query expressions reference encrypted fields (decrypt), which the summary buffer does not store. ` +
        `Re-run with allowFullScan: true to evaluate them against materialized documents (expensive).`
      );
    }
    if (requirements.needsParentContext) {
      throw new MindooQueryError(
        `Query expressions cannot use v.parent(); there is no parent document at the top level of a query. ` +
        `It only resolves inside the filter of an include lookup.`
      );
    }
  }
}

/**
 * Sorts, pages, and turns candidates into result rows. The paged
 * candidates are returned alongside so include hydration can reach their
 * unprojected values without scanning again.
 */
function sortAndPage(
  candidates: CandidateRow[],
  query: ParsedMindooQuery,
  sortKeys: MindooQuerySortKey[]
): { rows: MindooQueryRow[]; total: number; paged: CandidateRow[]; nextCursor?: string } {
  const total = candidates.length;
  const offset = Math.max(0, query.offset ?? 0);
  const limit = query.limit;
  const compare = (left: CandidateRow, right: CandidateRow) => compareCandidates(left, right, sortKeys);

  // Keyset paging: continue right after the last row of the previous page.
  let remaining = candidates;
  if (query.after !== undefined) {
    const position = decodeQueryCursor(query.after, sortKeys);
    const anchor = { ...position, fields: {}, lastModified: 0, evaluationDoc: {} } as CandidateRow;
    remaining = candidates.filter((candidate) => compare(candidate, anchor) > 0);
  }

  let paged: CandidateRow[];
  // A page needs a total order to be continued: without sortBy it is the
  // document id (compareCandidates' tie-breaker).
  if (limit !== undefined || query.after !== undefined) {
    if (limit !== undefined) {
      // Only the rows up to the end of the page need an order: select them
      // with a bounded heap instead of sorting every candidate.
      paged = selectTopK(remaining, offset + Math.max(0, limit), compare).slice(offset);
    } else {
      paged = remaining.slice().sort(compare).slice(offset);
    }
  } else {
    if (sortKeys.length > 0) {
      remaining.sort(compare);
    }
    paged = remaining.slice(offset);
  }

  let nextCursor: string | undefined;
  const last = paged[paged.length - 1];
  if (limit !== undefined && last && remaining.length > offset + paged.length) {
    nextCursor = encodeQueryCursor(sortKeys, { sortValues: last.sortValues, docId: last.docId });
  }

  return {
    rows: paged.map(toResultRow),
    total,
    paged,
    nextCursor,
  };
}

export { setSummarySqlMinEntries } from "./queryInternals";

type QueryPage = { rows: MindooQueryRow[]; total: number; paged: CandidateRow[]; nextCursor?: string };

function toRows(paged: CandidateRow[]): MindooQueryRow[] {
  return paged.map(toResultRow);
}

/**
 * Answer the query with the summary's SQL table (see summarySql.ts), or
 * `null` when the summary has no table (or is small) and the entries are
 * scanned instead. The result is the same as the scan's:
 *
 * - When the filter compiles exactly and the order is plain fields, SQL
 *   counts, sorts and pages; only the rows of the page are built.
 * - Otherwise SQL narrows the candidates (its condition is never stricter
 *   than the filter), and they are filtered, sorted and paged like a scan.
 */
async function selectWithSql(
  summary: DocumentSummaryStore,
  query: ParsedMindooQuery,
  sortKeys: MindooQuerySortKey[],
  idPrefixes: string[] | undefined,
  toCandidate: (entry: DocumentSummaryEntry, textScore?: number) => CandidateRow | null,
  text: FulltextSqlSource | null = null,
  rowsLeftOutInJs = false,
  geo: GeoCondition | null = null
): Promise<QueryPage | null> {
  if (summary.getSize() < getSummarySqlMinEntries() || typeof summary.syncTable !== "function") {
    return null;
  }
  const table = await summary.syncTable();
  if (!table) {
    return null;
  }
  // A text clause: the full-text matches join the rows in the same query,
  // when the summary's connection sees the full-text tables.
  if (text && (typeof table.selectRows !== "function" || typeof table.canJoin !== "function" || !(await table.canJoin(text.tables)))) {
    return null;
  }
  const selectRows = async (select: SummaryTableSelect): Promise<Array<{ docId: string; score?: number }>> =>
    text
      ? table.selectRows!(key, { ...select, text })
      : (await table.selectDocIds(key, select)).map((docId) => ({ docId }));
  const config = summary.getConfig();
  const sortFields = new Set(summary.getSortFields());
  const sqlContext = {
    // A configured nested path below `path` makes the evaluator see an object there.
    isPlainField: (path: string) => !config.include.some((included) => included.startsWith(`${path}.`)),
    isSortField: (field: string) => sortFields.has(field),
    collation: table.collation,
    textScore: text !== null,
  };
  const conditions: CompiledSqlCondition[] = [];
  if (idPrefixes) {
    conditions.push(compileIdPrefixes(idPrefixes));
  }
  const filter = query.filter ? compileSummaryFilter(query.filter, sqlContext) : null;
  if (filter && (filter.exact || filter.sql !== "1")) {
    conditions.push(filter);
  }
  const place = geo?.sql((field) => sortFields.has(field) && sqlContext.isPlainField(field), table.collation) ?? null;
  if (place) {
    conditions.push(place);
  }
  // Rows left out in JavaScript (related figures, places) make SQL's count and page wrong.
  const filterExact = (filter === null || filter.exact) && !rowsLeftOutInJs && !geo;
  const sqlSortKeys = toSqlSortKeys(sortKeys, sqlContext);

  // SQL only pays off where an index finds the rows: a scan of the table is
  // slower than the scan of the entries in memory.
  const leadingFields = new Set(config.indexes.map((index) => index[0]));
  const indexed =
    text !== null ||
    idPrefixes !== undefined ||
    [...(filter?.pinned ?? []), ...(place?.pinned ?? [])].some((field) => leadingFields.has(field)) ||
    (filterExact && sqlSortKeys !== null && sqlSortKeys.length > 0 && leadingFields.has(sqlSortKeys[0].key));
  if (!indexed) {
    return null;
  }

  const key = summary.getCachePrefix();
  const where = conditions.length > 0 ? conditions.map((c) => `(${c.sql})`).join(" AND ") : null;
  const params: SqliteValue[] = conditions.flatMap((c) => c.params);

  const pageFromIds = async (selected: Array<{ docId: string; score?: number }>): Promise<CandidateRow[]> => {
    // From memory, or from the table after a restore that left the rows there.
    const entries = await summary.getEntries(selected.map((row) => row.docId));
    const rows: CandidateRow[] = [];
    for (const { docId, score } of selected) {
      const entry = entries.get(docId);
      // Re-checked in JavaScript: a document that changed after the table
      // write is judged by its current entry.
      const candidate = entry ? toCandidate(entry, score) : null;
      if (candidate) rows.push(candidate);
    }
    return rows;
  };

  if (filterExact && sqlSortKeys) {
    const after = query.after !== undefined
      ? compileAfter(sqlSortKeys, decodeQueryCursor(query.after, sortKeys), table.collation)
      : null;
    if (query.after === undefined || after) {
      const total = await table.count(key, { where, params, orderBy: null, ...(text ? { text } : {}) });
      const offset = Math.max(0, query.offset ?? 0);
      const limit = query.limit === undefined ? undefined : Math.max(0, query.limit);
      const pageWhere = after ? (where ? `${where} AND (${after.sql})` : after.sql) : where;
      const pageParams = after ? [...params, ...after.params] : params;
      const ids = await selectRows({
        where: pageWhere,
        params: pageParams,
        orderBy: compileOrderBy(sqlSortKeys),
        // One row more tells whether another page follows.
        limit: limit === undefined ? undefined : limit + 1,
        offset,
      });
      const hasMore = limit !== undefined && ids.length > limit;
      const paged = await pageFromIds(limit === undefined ? ids : ids.slice(0, limit));
      const last = paged[paged.length - 1];
      const nextCursor = hasMore && last
        ? encodeQueryCursor(sortKeys, { sortValues: last.sortValues, docId: last.docId })
        : undefined;
      return { rows: toRows(paged), total, paged, nextCursor };
    }
  }

  return sortAndPage(await pageFromIds(await selectRows({ where, params, orderBy: null })), query, sortKeys);
}

/**
 * The checks a query on a summary passes before it runs (expressions,
 * include shapes, field coverage, id-prefix scope). Returns the query's
 * normalized id prefixes.
 */
export async function checkSummaryQuery(
  summary: DocumentSummaryStore,
  query: ParsedMindooQuery,
  expressions: MindooDBAppExpression[] = collectQueryExpressions(query)
): Promise<string[] | undefined> {
  validateQueryExpressions(expressions, false);
  if (query.include) {
    validateQueryIncludes(query.include);
  }
  validateQueryRelated(query);

  // Coverage check: every field referenced by filter/sort expressions and
  // plain-field sort keys must be answerable from the summary. It is decided
  // against the settled configuration: a fresh instance only learns nested
  // includes from the synced setup document, so the first query must not be
  // judged by the defaults.
  await summary.ensureConfigLoaded?.();
  const referencedPaths = new Set<string>();
  for (const expression of expressions) {
    for (const path of getReferencedFields(expression)) {
      referencedPaths.add(path);
    }
  }
  for (const sortKey of query.sortBy ?? []) {
    if (!sortKey.expression && sortKey.field) {
      referencedPaths.add(sortKey.field);
    }
  }
  const geo = prepareGeo(query.geo);
  for (const path of geo ? [geo.fields.lat, geo.fields.lng] : []) {
    referencedPaths.add(path);
  }
  for (const path of referencedPaths) {
    if (!summary.isFieldCovered(path)) {
      throw new MindooQueryError(
        `Field "${path}" is not covered by the summary configuration ` +
        `(check include/exclude in SummaryConfig, or re-run with allowFullScan: true).`
      );
    }
  }

  const idPrefixes = normalizeDocIdPrefixes(query.idPrefix);
  const scope = summary.getIdPrefixScope?.() ?? null;
  if (!isIdPrefixFilterCoveredByScope(idPrefixes, scope)) {
    throw new MindooQueryError(
      `The summary of this database only covers documents with id prefix ` +
      `${scope!.map((p) => `"${p}"`).join(", ")}: pass an idPrefix inside that scope ` +
      `(or re-run with allowFullScan: true).`
    );
  }

  return idPrefixes;
}

/**
 * Execute an ad-hoc query against the document summary buffer.
 *
 * Ensures the summary is up to date (passing through progress/cancellation
 * options), verifies that every referenced field is covered by the summary
 * configuration, then filters/sorts/pages the in-memory summary entries.
 * Documents are never materialized on this path.
 *
 * A `text` clause additionally restricts matches through the full-text
 * index (which is brought up to date first) and provides the relevance
 * score for `{ special: "textScore" }` sorting — the default ordering
 * when a `text` clause is present without an explicit `sortBy`.
 *
 * With a `near` clause everything else is answered first; the nearest
 * vectors are then looked for among those documents only.
 */
export async function executeQuery(
  db: MindooDB,
  summary: DocumentSummaryStore,
  input: MindooQuery,
  options?: MindooQueryOptions
): Promise<MindooQueryResult> {
  const query = parseQuery(input);
  for (const { special } of query.sortBy ?? []) {
    if (special === "nearness" && !query.near) {
      throw new MindooQueryError(`Query sorts by nearness, but has no near clause.`);
    }
    if (special === "distance" && !query.geo?.around) {
      throw new MindooQueryError(`Query sorts by distance, but has no geo clause with a point (around).`);
    }
  }
  const expressions = collectQueryExpressions(query);

  if (options?.allowFullScan) {
    if (query.near) {
      throw new MindooQueryError(
        `Queries cannot combine allowFullScan with a near clause: the nearest are looked for among the ` +
        `documents of the summary buffer, which is exactly what allowFullScan bypasses.`
      );
    }
    if (query.related) {
      throw new MindooQueryError(
        `Queries cannot combine allowFullScan with related entries: their figures are computed from the ` +
        `summary buffer of every involved database, which is exactly what allowFullScan bypasses.`
      );
    }
    if (query.include) {
      throw new MindooQueryError(
        `Queries cannot combine allowFullScan with include lookups: includes are answered from the ` +
        `summary buffer of every involved database, which is exactly what allowFullScan bypasses.`
      );
    }
    validateQueryExpressions(expressions, true);
    return executeFullScanQuery(db, query, expressions, options);
  }

  const idPrefixes = await checkSummaryQuery(summary, query, expressions);

  const textIndex = await prepareTextIndex(db, query, options);
  const vectorIndex = await prepareVectorIndex(db, query, options);
  if (options?.signal?.aborted) {
    throw new MindooQueryError("Query aborted while updating the full-text index.");
  }

  await summary.update(options);
  if (options?.signal?.aborted) {
    throw new MindooQueryError("Query aborted while updating the summary buffer.");
  }

  const origin = queryOrigin(db);
  const sortKeys = effectiveSortKeys(query);

  // Figures about related documents, before any row is selected: they can
  // leave rows out and order them.
  const related: RelatedResolution | null = query.related
    ? await resolveQueryRelated(db, summary, query.related, sortKeys.some((key) => key.related !== undefined), options)
    : null;
  if (options?.signal?.aborted) {
    throw new MindooQueryError("Query aborted while computing related figures.");
  }

  /** Full-text scores of the matches, when they were searched apart from SQL. */
  let textScores: Map<string, number> | null = null;
  /** The nearest documents of the `near` clause, once they are known. */
  let nearness: Map<string, number> | null = null;

  /**
   * The entry as a result candidate, or `null` when the query does not
   * select it. `sqlTextScore`: the entry's score from a query that joined
   * the full-text matches in SQL.
   */
  const toCandidate = (entry: DocumentSummaryEntry, sqlTextScore?: number): CandidateRow | null => {
    if (idPrefixes && !matchesAnyDocIdPrefix(entry.docId, idPrefixes)) {
      return null;
    }
    let textScore: number | undefined;
    if (textIndex) {
      textScore = sqlTextScore ?? textScores?.get(entry.docId);
      if (textScore === undefined) {
        return null;
      }
    }

    const near = nearness?.get(entry.docId);
    if (nearness && near === undefined) {
      return null;
    }

    const place = geo?.test(entry.fields);
    if (place === null) {
      return null;
    }

    const evaluationDoc = buildSummaryEvaluationDoc(entry.fields, entry.lastModified);
    const context: ExpressionEvaluationContext = {
      doc: evaluationDoc,
      values: {},
      origin,
      docId: entry.docId,
      lastModifiedAt: new Date(entry.lastModified).toISOString(),
      decryptionKeyId: entry.decryptionKeyId,
      variables: {},
    };

    if (query.filter && !expressionToBoolean(evaluateExpression(query.filter, context))) {
      return null;
    }

    const figures = related ? related.figuresFor(entry.docId, evaluationDoc) : undefined;
    if (figures === null) {
      return null;
    }

    return {
      docId: entry.docId,
      fields: projectFields(evaluationDoc, query.fields),
      lastModified: entry.lastModified,
      textScore,
      ...(near !== undefined ? { nearness: near } : {}),
      ...(place?.distance !== undefined ? { distance: place.distance } : {}),
      sortValues: computeSortValues(sortKeys, context, textScore, figures, near, place?.distance),
      evaluationDoc,
      ...(figures ? { related: figures } : {}),
    };
  };

  const rowsLeftOutInJs = related?.selects ?? false;
  const geo = prepareGeo(query.geo);

  /** Everything the query asks for, except for the nearest vectors. */
  const selectPage = async (query: ParsedMindooQuery, sortKeys: MindooQuerySortKey[]): Promise<QueryPage> => {
    let page: QueryPage | null;
    if (!textIndex && related?.candidateIds && typeof summary.getEntries === "function") {
      // Only rows with related documents can pass: read just those.
      const entries = await summary.getEntries(related.candidateIds);
      const candidates: CandidateRow[] = [];
      for (const entry of entries.values()) {
        const candidate = toCandidate(entry);
        if (candidate) candidates.push(candidate);
      }
      page = sortAndPage(candidates, query, sortKeys);
    } else if (!textIndex) {
      page = await selectWithSql(summary, query, sortKeys, idPrefixes, toCandidate, null, rowsLeftOutInJs, geo);
    } else {
      // Full-text matches, filter, order (also by score) and page in one SQL
      // query when the index and the summary are tables of one database.
      const source = await textIndex.sqlSource(query.text!.query, textSearchOptions(query));
      page =
        source === "none"
          ? { rows: [], total: 0, paged: [] }
          : source
            ? await selectWithSql(summary, query, sortKeys, idPrefixes, toCandidate, source, rowsLeftOutInJs, geo)
            : null;
      if (!page) {
        textScores = await searchTextScores(textIndex, query);
      }
    }
    if (!page) {
      await summary.ensureAllEntries?.();
      const candidates: CandidateRow[] = [];
      for (const entry of summary.getAllEntries()) {
        const candidate = toCandidate(entry);
        if (candidate) candidates.push(candidate);
      }
      page = sortAndPage(candidates, query, sortKeys);
    }
    return page;
  };

  let page: QueryPage;
  if (vectorIndex) {
    const near = { ...query.near!, limit: query.near!.limit ?? DEFAULT_NEAR_LIMIT };
    // The nearest of the documents that everything else allows.
    let among: string[] | null = null;
    if (query.filter || idPrefixes || textIndex || rowsLeftOutInJs || geo) {
      const { sortBy: _sortBy, limit: _limit, offset: _offset, after: _after, ...rest } = query;
      const allowed = await selectPage({ ...rest, fields: [] }, []);
      among = allowed.paged.map((candidate) => candidate.docId);
      if (textIndex) {
        textScores = new Map(allowed.paged.map((candidate) => [candidate.docId, candidate.textScore!]));
      }
    }
    nearness = new Map((await vectorIndex.nearest(near, among)).map((hit) => [hit.docId, hit.nearness]));
    const candidates: CandidateRow[] = [];
    for (const entry of (await summary.getEntries([...nearness.keys()])).values()) {
      const candidate = toCandidate(entry);
      if (candidate) candidates.push(candidate);
    }
    page = sortAndPage(candidates, query, sortKeys);
  } else {
    page = await selectPage(query, sortKeys);
  }
  const { rows, total, paged, nextCursor } = page;
  // Coverage is the minimum of the summary and full-text coverage: while
  // either side is still backfilling, results may be incomplete.
  let coverage: MindooQueryResult["coverage"] =
    (textIndex ?? vectorIndex)?.getCoverage() === "rebuilding"
      ? "rebuilding"
      : summary.getCoverage();
  if (related) {
    coverage = mergeCoverage(coverage, related.coverage);
  }

  // Includes are hydrated AFTER paging: only the rows actually returned
  // get related documents, so a `limit: 20` page costs 20 rows' worth of
  // joins regardless of how many documents matched.
  if (query.include) {
    const parents: IncludeParentBinding[] = rows.map((row, index) => ({
      row,
      docId: row.docId,
      doc: paged[index]!.evaluationDoc,
    }));
    const includeCoverage = await hydrateQueryIncludes({
      parentDb: db,
      parentSummary: summary,
      includes: query.include,
      parents,
      depth: 1,
      options,
    });
    coverage = mergeCoverage(coverage, includeCoverage);
  }

  return nextCursor === undefined ? { rows, total, coverage } : { rows, total, coverage, nextCursor };
}

/** Resolve the plaintext for every `decrypt` node before evaluating a document. */
async function resolveDecryptedFields(
  db: MindooDB,
  requests: DecryptRequest[],
  data: Record<string, unknown>,
  context: ExpressionEvaluationContext
): Promise<Record<string, unknown> | undefined> {
  if (requests.length === 0) {
    return undefined;
  }
  const decrypted: Record<string, unknown> = {};
  for (const request of requests) {
    if (request.field in decrypted) {
      continue;
    }
    const keyOverride = request.key
      ? String(evaluateExpression(request.key, context) ?? "") || null
      : null;
    decrypted[request.field] = await decryptEncryptedField(
      db.getTenant(),
      data,
      request.field,
      keyOverride
    );
  }
  return decrypted;
}

/**
 * The `allowFullScan` path: materialize every document via the changefeed
 * and evaluate expressions against the full document payload (including
 * `decrypt` nodes, resolved against the tenant key bag). Expensive by
 * design — the summary path is the default for a reason.
 */
async function executeFullScanQuery(
  db: MindooDB,
  query: ParsedMindooQuery,
  expressions: MindooDBAppExpression[],
  options?: MindooQueryOptions
): Promise<MindooQueryResult> {
  // The text clause is answered by the full-text index even on the
  // full-scan path — scanning document bodies cannot compute relevance
  // scores, and the index requirement stays consistent between paths.
  const textMatch = await resolveTextClauseScores(db, query, options);

  const origin = queryOrigin(db);
  const sortKeys = effectiveSortKeys(query);
  const geo = prepareGeo(query.geo);
  const decryptRequests: DecryptRequest[] = [];
  for (const expression of expressions) {
    decryptRequests.push(...collectDecryptRequests(expression));
  }

  const onProgress = options?.onProgress;
  const signal = options?.signal;
  const scan = { idPrefix: normalizeDocIdPrefixes(query.idPrefix) };
  const total = onProgress ? (db.countChangesSince?.(null, scan) ?? 0) : 0;
  let processed = 0;

  const candidates: CandidateRow[] = [];

  for await (const { doc } of db.iterateChangesSince(null, scan)) {
    processed++;
    if (signal?.aborted) {
      throw new MindooQueryError("Query aborted during full scan.");
    }
    if (onProgress && onProgress({ processed, total, origin }) === false) {
      throw new MindooQueryError("Query cancelled by progress callback during full scan.");
    }
    if (doc.isDeleted()) {
      continue;
    }

    const mindooDoc = doc as MindooDoc;

    let textScore: number | undefined;
    if (textMatch) {
      textScore = textMatch.scores.get(mindooDoc.getId());
      if (textScore === undefined) {
        continue;
      }
    }

    const data = mindooDoc.getData() as Record<string, unknown>;
    const place = geo?.test(data);
    if (place === null) {
      continue;
    }
    const baseContext: ExpressionEvaluationContext = {
      doc: data,
      values: {},
      origin,
      docId: mindooDoc.getId(),
      createdAt: new Date(mindooDoc.getCreatedAt()).toISOString(),
      lastModifiedAt: new Date(mindooDoc.getLastModified()).toISOString(),
      decryptionKeyId: mindooDoc.getDecryptionKeyId(),
      witnessed: mindooDoc.isWitnessed(),
      awaitingWitness: mindooDoc.isAwaitingWitness(),
      variables: {},
    };
    const decrypted = await resolveDecryptedFields(db, decryptRequests, data, baseContext);
    const context: ExpressionEvaluationContext = { ...baseContext, decrypted };

    if (query.filter && !expressionToBoolean(evaluateExpression(query.filter, context))) {
      continue;
    }

    candidates.push({
      docId: mindooDoc.getId(),
      fields: projectFields(data, query.fields),
      lastModified: mindooDoc.getLastModified(),
      textScore,
      ...(place?.distance !== undefined ? { distance: place.distance } : {}),
      sortValues: computeSortValues(sortKeys, context, textScore, undefined, undefined, place?.distance),
      evaluationDoc: data,
    });
  }

  const { rows, total: matchTotal, nextCursor } = sortAndPage(candidates, query, sortKeys);
  return nextCursor === undefined
    ? { rows, total: matchTotal, coverage: "full-scan" }
    : { rows, total: matchTotal, coverage: "full-scan", nextCursor };
}
