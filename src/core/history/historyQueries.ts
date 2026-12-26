/**
 * Temporal queries over the history index (docs/history-index.md#queries):
 * field history, trends, durations, transitions and change statistics.
 *
 * Every query has a JavaScript path over the stored versions (the reference,
 * and the only path of the memory table) and, on SQLite, a path that lets
 * SQL do the selection and, for trends, the aggregation (delta per version
 * and a running sum, one pass instead of one pass per bucket). Both give the
 * same result; tests compare them.
 *
 * Time semantics follow time-travel cutoffs: a value set at t belongs to
 * points in time after t, so the state "at t" is the version with
 * `from < t <= to` (`to` null: still valid).
 */
import { evaluateExpression, expressionToBoolean, getReferencedFields, parseMindooDBFormulaBooleanExpression } from "../expressions";
import type { MindooDBAppBooleanExpression } from "../expressions/types";
import { buildSummaryEvaluationDoc } from "../indexing/summary/extractSummaryFields";
import { accumulate, emptyAccumulators, finish, orderGroups, totalInput, validateTotals, type Accumulator } from "../query/executeAggregate";
import { canonicalJson, normalizeTimePoint } from "../query/compareAt";
import {
  MindooQueryError,
  type MindooAggregateGroup,
  type MindooAggregateRequest,
  type MindooAggregateTotal,
  type MindooQuery,
  type MindooTimePoint,
} from "../query/types";
import { matchesAnyDocIdPrefix, normalizeDocIdPrefixes } from "../utils/idGeneration";
import type { SqliteValue } from "../appendonlystores/sqlite/SqliteDriver";
import { decodeAgent, decodeRunInfo, FIELD_ID_STRIDE, SqliteHistoryTable, versionsToSpans, type HistorySpan, type HistoryTable } from "./HistoryTable";
import type { HistoryAgent, HistoryDocument, HistoryIndexStatus, HistoryRunRecord, HistoryVersion, ResolvedHistoryConfig } from "./types";

// ---------------------------------------------------------------------------
// Public request/result types
// ---------------------------------------------------------------------------

/** Time selection of {@link MindooHistoryQuery}, named after SQL:2011 `FOR SYSTEM_TIME`. */
export type HistoryTime =
  | { asOf: MindooTimePoint }
  /** Spans that overlap [a, b): `from < b AND to > a`. */
  | { fromTo: [MindooTimePoint, MindooTimePoint] }
  /** Spans that overlap [a, b]: `from <= b AND to > a`. */
  | { between: [MindooTimePoint, MindooTimePoint] }
  /** Spans entirely inside [a, b]: `from >= a AND to <= b` (open spans are not). */
  | { containedIn: [MindooTimePoint, MindooTimePoint] }
  | { all: true };

/** Which data answered: `full`, `partial` (outside the covered period) or `building` (first build not done). */
export type HistoryCoverage = "full" | "partial" | "building";

export interface MindooHistoryQuery {
  time: HistoryTime;
  /** Tracked fields to return (default: all tracked fields). */
  fields?: string[];
  /**
   * Condition on the tracked fields, evaluated on the document's state at
   * the start of each span (the version the span starts in).
   */
  filter?: MindooQuery["filter"];
  /** Only these documents (prefix match like `MindooQuery.idPrefix`). */
  idPrefix?: string | string[];
  /** Only this document. */
  docId?: string;
  /** `true`: only values an AI agent set; `false`: only values the user set. */
  agent?: boolean;
  /** Order by `validFrom` (then document and field). Default ascending. */
  direction?: "ascending" | "descending";
  limit?: number;
  offset?: number;
}

/** One field value over its span. */
export interface MindooHistoryRow {
  docId: string;
  field: string;
  value: unknown;
  /** The value was set at this time: valid for points in time after it. */
  validFrom: number;
  /** Replaced (or the document deleted) at this time; `null` = still valid. */
  validTo: number | null;
  /** Signing key (PEM) of the author who set the value. */
  author: string | null;
  /** The AI agent that set the value for the author, if one did. */
  agent?: HistoryAgent;
}

export interface MindooHistoryQueryResult {
  rows: MindooHistoryRow[];
  /** Matching rows before `offset`/`limit`. */
  total: number;
  coverage: HistoryCoverage;
}

export type HistoryBucket = "day" | "week" | "month" | "quarter" | "year" | number;

export interface MindooTrendRequest {
  /** Period [a, b): buckets are aligned to the calendar from the one containing a; the last ends at b. */
  range: [MindooTimePoint, MindooTimePoint];
  /** Bucket size (ISO weeks start on Monday), or a width in milliseconds (aligned to `range[0]`). */
  bucket: HistoryBucket;
  /** Calendar of the buckets: offset from UTC in minutes (default 0). */
  utcOffsetMinutes?: number;
  /** Which documents count, on the tracked fields, evaluated at each bucket end. */
  filter?: MindooQuery["filter"];
  idPrefix?: string | string[];
  /** A tracked field to group by (a list value groups by the list as a whole). */
  groupBy?: string;
  /** Totals per bucket and group, as in `db.aggregate()` (tracked fields). */
  totals?: Record<string, MindooAggregateTotal>;
}

/** The state at the end of one bucket, for one group. */
export interface MindooTrendPoint {
  /** Bucket start and end (the state is the one at `end`). */
  start: number;
  end: number;
  /** `2026-W03`, `2026-03`, `2026-Q1`, `2026-03-15`, `2026`, or the ISO time of `start` for widths. */
  label: string;
  /** The `groupBy` value (`null` without `groupBy` or for documents without the field). */
  key: unknown;
  count: number;
  totals: Record<string, number | null>;
}

export interface MindooTrendResult {
  points: MindooTrendPoint[];
  coverage: HistoryCoverage;
}

export interface MindooDurationsRequest {
  /** The tracked field whose values' durations are measured. */
  field: string;
  /** Period [a, b): spans are clipped to it (open spans end at b). */
  range: [MindooTimePoint, MindooTimePoint];
  filter?: MindooQuery["filter"];
  idPrefix?: string | string[];
  /**
   * Figures beyond count, total, average, minimum and maximum (those are
   * always there): `"median"`, `"p90"` and `"docs"` (distinct documents).
   * They need a sort of all spans, so ask only for what you show.
   */
  stats?: Array<"median" | "p90" | "docs">;
}

export interface MindooDurationStats {
  value: unknown;
  /** Spans with this value (overlapping the range). */
  count: number;
  totalMs: number;
  avgMs: number;
  minMs: number;
  maxMs: number;
  /** With `stats: ["docs"]`: documents that had the value. */
  docs?: number;
  /** With `stats: ["median"]`. */
  medianMs?: number;
  /** With `stats: ["p90"]`. */
  p90Ms?: number;
}

export interface MindooTransitionsRequest {
  field: string;
  /** Transitions whose time lies in [a, b). */
  range: [MindooTimePoint, MindooTimePoint];
  filter?: MindooQuery["filter"];
  idPrefix?: string | string[];
}

export interface MindooTransition {
  /** The value before (`null`: the field was set for the first time, e.g. the document was created). */
  from: unknown;
  to: unknown;
  count: number;
  /** Average time the `from` value had lasted (`null` for `from: null`). */
  avgAfterMs: number | null;
}

export interface MindooChangeStatsRequest {
  /** Tracked fields to count (default: all). */
  fields?: string[];
  /** Value sets whose time lies in [a, b). */
  range: [MindooTimePoint, MindooTimePoint];
  /**
   * Count per author, document or field, or by the AI agent behind the
   * change: `"_agent"` (`"agent"` or `"user"`), `"_app"`, `"_tool"`,
   * `"_runId"` (key `""` for changes without that label, user changes
   * included).
   */
  groupBy: "_author" | "docId" | "field" | "_agent" | "_app" | "_tool" | "_runId";
  filter?: MindooQuery["filter"];
  idPrefix?: string | string[];
  /** The groups with the most changes first; at most this many. */
  limit?: number;
}

export interface MindooChangeStat {
  key: string;
  /** Values that replaced an earlier value. */
  changes: number;
  /** All values set, first ones (creation) included. */
  sets: number;
}

// ---------------------------------------------------------------------------
// Buckets
// ---------------------------------------------------------------------------

const DAY = 86_400_000;

function pad(n: number, width = 2): string {
  return String(n).padStart(width, "0");
}

/** ISO week number and week-year of a (shifted) UTC date. */
function isoWeek(date: Date): [number, number] {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = Date.UTC(d.getUTCFullYear(), 0, 1);
  return [d.getUTCFullYear(), Math.ceil(((d.getTime() - yearStart) / DAY + 1) / 7)];
}

/**
 * The buckets of a trend: `[start, end, label]`, the first one containing
 * `a`, the last one ending at `b`.
 */
export function trendBuckets(a: number, b: number, bucket: HistoryBucket, utcOffsetMinutes = 0): Array<[number, number, string]> {
  if (!(b > a)) throw new MindooQueryError("A trend needs a range [a, b) with a < b.");
  const shift = utcOffsetMinutes * 60_000;
  const out: Array<[number, number, string]> = [];
  const push = (start: number, next: number, label: string) => out.push([start, Math.min(next, b), label]);
  if (typeof bucket === "number") {
    if (!(bucket > 0)) throw new MindooQueryError("A bucket width must be a positive number of milliseconds.");
    if ((b - a) / bucket > 100_000) throw new MindooQueryError("Too many buckets (at most 100000).");
    for (let start = a; start < b; start += bucket) push(start, start + bucket, new Date(start).toISOString());
    return out;
  }
  // Calendar buckets on the shifted clock.
  const local = new Date(a + shift);
  let cursor: Date;
  switch (bucket) {
    case "day":
      cursor = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()));
      break;
    case "week": {
      const day = local.getUTCDay() || 7;
      cursor = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() - (day - 1)));
      break;
    }
    case "month":
      cursor = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), 1));
      break;
    case "quarter":
      cursor = new Date(Date.UTC(local.getUTCFullYear(), Math.floor(local.getUTCMonth() / 3) * 3, 1));
      break;
    case "year":
      cursor = new Date(Date.UTC(local.getUTCFullYear(), 0, 1));
      break;
    default:
      throw new MindooQueryError(`Unknown bucket "${String(bucket)}": use day, week, month, quarter, year or a width in ms.`);
  }
  while (cursor.getTime() - shift < b) {
    if (out.length > 100_000) throw new MindooQueryError("Too many buckets (at most 100000).");
    const next = new Date(cursor.getTime());
    let label: string;
    switch (bucket) {
      case "day":
        next.setUTCDate(next.getUTCDate() + 1);
        label = `${cursor.getUTCFullYear()}-${pad(cursor.getUTCMonth() + 1)}-${pad(cursor.getUTCDate())}`;
        break;
      case "week": {
        next.setUTCDate(next.getUTCDate() + 7);
        const [year, week] = isoWeek(cursor);
        label = `${year}-W${pad(week)}`;
        break;
      }
      case "month":
        next.setUTCMonth(next.getUTCMonth() + 1);
        label = `${cursor.getUTCFullYear()}-${pad(cursor.getUTCMonth() + 1)}`;
        break;
      case "quarter":
        next.setUTCMonth(next.getUTCMonth() + 3);
        label = `${cursor.getUTCFullYear()}-Q${Math.floor(cursor.getUTCMonth() / 3) + 1}`;
        break;
      default:
        next.setUTCFullYear(next.getUTCFullYear() + 1);
        label = String(cursor.getUTCFullYear());
    }
    push(cursor.getTime() - shift, next.getTime() - shift, label);
    cursor = next;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

/** Where a query reads: the table and the index's state. */
export interface HistoryQuerySource {
  table: HistoryTable;
  historyKey: string;
  config: ResolvedHistoryConfig;
  status: HistoryIndexStatus;
}

/** `full` / `partial` / `building` of a query over [a, b]. */
function coverageOf(source: HistoryQuerySource, a: number | null, b: number | null): HistoryCoverage {
  const { status } = source;
  if (status.state !== "ready" && status.coveredUntil === null) return "building";
  if (status.undecidedDocs > 0) return "partial";
  if (status.coveredFrom !== null && (a === null || a < status.coveredFrom)) return "partial";
  if (status.coveredUntil !== null && b !== null && b > status.coveredUntil) return "partial";
  return status.state === "ready" ? "full" : "partial";
}

interface CompiledFilter {
  matches(values: unknown[], docId: string, at: number): boolean;
}

function compileFilter(filter: MindooQuery["filter"], fields: string[]): CompiledFilter | null {
  if (filter === undefined || filter === null) return null;
  let expression: MindooDBAppBooleanExpression;
  if (typeof filter === "string") {
    try {
      expression = parseMindooDBFormulaBooleanExpression(filter);
    } catch (error) {
      throw new MindooQueryError(`History filter: ${error instanceof Error ? error.message : String(error)}`);
    }
  } else {
    expression = filter;
  }
  for (const path of getReferencedFields(expression)) {
    if (!fields.includes(path)) {
      throw new MindooQueryError(`Field "${path}" is not tracked by the history index (historySetup.fields).`);
    }
  }
  return {
    matches(values, docId, at) {
      const map: Record<string, unknown> = {};
      fields.forEach((field, i) => {
        if (values[i] !== undefined) map[field] = values[i];
      });
      return expressionToBoolean(
        evaluateExpression(expression, {
          doc: buildSummaryEvaluationDoc(map, at),
          values: {},
          origin: "history",
          docId,
          lastModifiedAt: new Date(at).toISOString(),
          decryptionKeyId: null,
          variables: {},
        } as never),
      );
    },
  };
}

function fieldIndex(source: HistoryQuerySource, field: string): number {
  const index = source.config.fields.indexOf(field);
  if (index < 0) throw new MindooQueryError(`Field "${field}" is not tracked by the history index (historySetup.fields).`);
  return index;
}

function range(value: [MindooTimePoint, MindooTimePoint] | undefined, label: string): [number, number] {
  if (!Array.isArray(value) || value.length !== 2) throw new MindooQueryError(`${label} needs a range [from, to].`);
  const a = normalizeTimePoint(value[0], `${label} start`);
  const b = normalizeTimePoint(value[1], `${label} end`);
  if (!(b > a)) throw new MindooQueryError(`${label} needs a range with start < end.`);
  return [a, b];
}

/** Every stored document (paged reads). */
async function* allDocuments(source: HistoryQuerySource, idPrefix?: string | string[]): AsyncGenerator<HistoryDocument> {
  const prefixes = normalizeDocIdPrefixes(idPrefix);
  let after: string | null = null;
  for (;;) {
    const page = await source.table.readDocuments(source.historyKey, after, 2000);
    for (const doc of page) {
      if (!prefixes || matchesAnyDocIdPrefix(doc.docId, prefixes)) yield doc;
    }
    if (page.length < 2000) return;
    after = page[page.length - 1].docId;
  }
}

/** Whether SQL should answer (SQLite table, no filter). `useSql: false` forces the JS path (tests). */
function sqlTable(source: HistoryQuerySource, filter: unknown, useSql: boolean | undefined): SqliteHistoryTable | null {
  if (useSql === false || (filter !== undefined && filter !== null)) return null;
  return source.table instanceof SqliteHistoryTable ? source.table : null;
}

export interface HistoryQueryOptions {
  /** `false`: answer in JavaScript even on SQLite (tests, comparisons). */
  useSql?: boolean;
}

/** A selection on spans: rows per (time) predicate. */
function timePredicate(time: HistoryTime): { test(from: number, to: number | null): boolean; a: number | null; b: number | null } {
  if (!time || typeof time !== "object") throw new MindooQueryError("queryHistory needs a time selection.");
  if ("asOf" in time) {
    const t = normalizeTimePoint(time.asOf, "asOf");
    return { test: (from, to) => from < t && (to === null || to >= t), a: t, b: t };
  }
  if ("fromTo" in time) {
    const [a, b] = range(time.fromTo, "fromTo");
    return { test: (from, to) => from < b && (to === null || to > a), a, b };
  }
  if ("between" in time) {
    const [a, b] = range(time.between, "between");
    return { test: (from, to) => from <= b && (to === null || to > a), a, b };
  }
  if ("containedIn" in time) {
    const [a, b] = range(time.containedIn, "containedIn");
    return { test: (from, to) => from >= a && to !== null && to <= b, a, b };
  }
  if ("all" in time && time.all === true) return { test: () => true, a: null, b: null };
  throw new MindooQueryError("Unknown time selection: use asOf, fromTo, between, containedIn or all.");
}

/** The version a span started in (for filters on the state at the span's start). */
function versionAt(versions: HistoryVersion[], from: number): HistoryVersion | undefined {
  return versions.find((version) => version.from === from) ?? versions.find((version) => version.from <= from && (version.to === null || version.to > from));
}

/** The span condition of a time selection in SQL (columns `valid_from`, `valid_to`). */
function timeConditionSql(time: HistoryTime): { sql: string; params: SqliteValue[] } {
  if ("asOf" in time) {
    const t = normalizeTimePoint(time.asOf, "asOf");
    return { sql: "s.valid_from < ? AND (s.valid_to IS NULL OR s.valid_to >= ?)", params: [t, t] };
  }
  if ("fromTo" in time) {
    const [a, b] = range(time.fromTo, "fromTo");
    return { sql: "s.valid_from < ? AND (s.valid_to IS NULL OR s.valid_to > ?)", params: [b, a] };
  }
  if ("between" in time) {
    const [a, b] = range(time.between, "between");
    return { sql: "s.valid_from <= ? AND (s.valid_to IS NULL OR s.valid_to > ?)", params: [b, a] };
  }
  if ("containedIn" in time) {
    const [a, b] = range(time.containedIn, "containedIn");
    return { sql: "s.valid_from >= ? AND s.valid_to IS NOT NULL AND s.valid_to <= ?", params: [a, b] };
  }
  return { sql: "1", params: [] };
}

/**
 * queryHistory in SQL (no filter, no id prefixes): count and one page of the
 * field spans, in the order of the JavaScript path (validFrom, document id,
 * field name).
 */
async function queryHistorySql(
  source: HistoryQuerySource,
  sql: { table: SqliteHistoryTable; n: number },
  request: MindooHistoryQuery,
  predicate: { a: number | null; b: number | null },
  indexes: number[],
): Promise<MindooHistoryQueryResult> {
  const t = sql.table.tables;
  const time = timeConditionSql(request.time);
  const conditions = [`s.f IN (${indexes.map(() => "?").join(", ")})`, time.sql];
  const params: SqliteValue[] = [...indexes.map((i) => sql.n * FIELD_ID_STRIDE + i), ...time.params];
  if (request.agent !== undefined) conditions.push(request.agent ? "s.agent IS NOT NULL" : "s.agent IS NULL");
  if (request.docId !== undefined) {
    conditions.push(`s.d = (SELECT n FROM ${t.doc} WHERE k = ? AND doc_id = ?)`);
    params.push(sql.n, request.docId);
  }
  const where = conditions.join(" AND ");
  const total = Number(
    (await sql.table.executor.get(`SELECT count(*) AS c FROM ${t.field} s WHERE ${where}`, params))?.c ?? 0,
  );
  // Field order by name, as the JavaScript path sorts.
  const byName = source.config.fields
    .map((field, i) => ({ field, f: sql.n * FIELD_ID_STRIDE + i }))
    .sort((x, y) => (x.field < y.field ? -1 : x.field > y.field ? 1 : 0));
  const fieldRank = `CASE s.f ${byName.map((entry, rank) => `WHEN ${entry.f} THEN ${rank}`).join(" ")} END`;
  const direction = request.direction === "descending" ? "DESC" : "ASC";
  const offset = Math.max(0, request.offset ?? 0);
  const limit = request.limit === undefined ? -1 : Math.max(0, request.limit);
  const rows = await sql.table.executor.all(
    `SELECT doc.doc_id, s.f, s.valid_from, s.valid_to, s.v, s.num, s.author, s.agent, s.agent_run
       FROM ${t.field} s JOIN ${t.doc} doc ON doc.n = s.d
      WHERE ${where}
      ORDER BY s.valid_from ${direction}, doc.doc_id, ${fieldRank}
      LIMIT ? OFFSET ?`,
    [...params, limit, offset],
  );
  const ids = new Set<number>();
  for (const row of rows) for (const column of ["v", "author", "agent", "agent_run"]) if (row[column] !== null && row[column] !== undefined) ids.add(Number(row[column]));
  const dict = await sql.table.dictLookup(ids);
  return {
    rows: rows.map((row) => {
      const agent = decodeAgent(row.agent, row.agent_run, dict);
      return {
        docId: String(row.doc_id),
        field: source.config.fields[Number(row.f) - sql.n * FIELD_ID_STRIDE],
        value: sql.table.decode(row.num, row.v, dict),
        validFrom: Number(row.valid_from),
        validTo: row.valid_to === null ? null : Number(row.valid_to),
        author: row.author === null ? null : (dict.get(Number(row.author)) ?? "a:").slice(2),
        ...(agent ? { agent } : {}),
      };
    }),
    total,
    coverage: coverageOf(source, predicate.a, predicate.b),
  };
}

export async function queryHistory(
  source: HistoryQuerySource,
  request: MindooHistoryQuery,
  options: HistoryQueryOptions = {},
): Promise<MindooHistoryQueryResult> {
  const predicate = timePredicate(request.time);
  const fields = request.fields ?? source.config.fields;
  const indexes = fields.map((field) => fieldIndex(source, field));
  const filter = compileFilter(request.filter, source.config.fields);
  const sql = await fieldSql(source, request.filter, request.idPrefix, options);
  if (sql) return queryHistorySql(source, sql, request, predicate, indexes);
  const rows: MindooHistoryRow[] = [];
  const docs: AsyncIterable<HistoryDocument> = request.docId
    ? (async function* () {
        const doc = await source.table.readDocument(source.historyKey, request.docId!);
        if (doc) yield doc;
      })()
    : allDocuments(source, request.idPrefix);
  for await (const doc of docs) {
    for (const span of versionsToSpans(source.config.fields.length, doc.versions)) {
      if (!indexes.includes(span.field) || !predicate.test(span.from, span.to)) continue;
      if (request.agent !== undefined && request.agent !== (span.agent !== undefined)) continue;
      if (filter) {
        const version = versionAt(doc.versions, span.from);
        if (!version || !filter.matches(version.values, doc.docId, span.from)) continue;
      }
      rows.push({
        docId: doc.docId,
        field: source.config.fields[span.field],
        value: span.value,
        validFrom: span.from,
        validTo: span.to,
        author: span.author,
        ...(span.agent ? { agent: span.agent } : {}),
      });
    }
  }
  void options;
  const sign = request.direction === "descending" ? -1 : 1;
  rows.sort(
    (x, y) =>
      sign * (x.validFrom - y.validFrom) ||
      (x.docId < y.docId ? -1 : x.docId > y.docId ? 1 : 0) ||
      (x.field < y.field ? -1 : x.field > y.field ? 1 : 0),
  );
  const offset = Math.max(0, request.offset ?? 0);
  const paged = request.limit === undefined ? rows.slice(offset) : rows.slice(offset, offset + Math.max(0, request.limit));
  return { rows: paged, total: rows.length, coverage: coverageOf(source, predicate.a, predicate.b) };
}

// ---------------------------------------------------------------------------
// Trend
// ---------------------------------------------------------------------------

function groupKeyOf(value: unknown): string {
  return value === undefined ? "null" : canonicalJson(value);
}

/** Groups and totals at one point in time per group (state at `t`). */
interface GroupState {
  key: unknown;
  count: number;
  accumulators: Accumulator[];
}

function finishPoints(
  buckets: Array<[number, number, string]>,
  perBucket: Array<Map<string, GroupState>>,
  totals: Array<[string, MindooAggregateTotal]>,
): MindooTrendPoint[] {
  const points: MindooTrendPoint[] = [];
  buckets.forEach(([start, end, label], i) => {
    const groups = [...perBucket[i].values()].filter((group) => group.count > 0);
    groups.sort((x, y) => (groupKeyOf(x.key) < groupKeyOf(y.key) ? -1 : groupKeyOf(x.key) > groupKeyOf(y.key) ? 1 : 0));
    for (const group of groups) {
      points.push({ start, end, label, key: group.key, count: group.count, totals: finish(group.accumulators, totals) });
    }
  });
  return points;
}

export async function trend(source: HistoryQuerySource, request: MindooTrendRequest, options: HistoryQueryOptions = {}): Promise<MindooTrendResult> {
  const [a, b] = range(request.range, "trend");
  const buckets = trendBuckets(a, b, request.bucket, request.utcOffsetMinutes ?? 0);
  const totals = validateTotals(request.totals);
  const groupIndex = request.groupBy === undefined ? null : fieldIndex(source, request.groupBy);
  const totalIndexes = totals.map(([, total]) => fieldIndex(source, total.field));
  const filter = compileFilter(request.filter, source.config.fields);
  const sql = sqlTable(source, request.filter, options.useSql);
  const ends = buckets.map((bucket) => bucket[1]);
  let perBucket: Array<Map<string, GroupState>>;
  if (sql && !normalizeDocIdPrefixes(request.idPrefix)) {
    perBucket = await trendSql(sql, source, buckets, groupIndex, totals, totalIndexes);
  } else {
    perBucket = ends.map(() => new Map());
    for await (const doc of allDocuments(source, request.idPrefix)) {
      for (const version of doc.versions) {
        // Buckets whose end lies in (from, to].
        let lo = 0;
        let hi = ends.length;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (ends[mid] > version.from) hi = mid;
          else lo = mid + 1;
        }
        if (lo >= ends.length || (version.to !== null && ends[lo] > version.to)) continue;
        // The state is constant over the version: decide the filter once.
        if (filter && !filter.matches(version.values, doc.docId, version.from)) continue;
        const key = groupIndex === null ? null : version.values[groupIndex] ?? null;
        const id = groupKeyOf(key);
        const inputs = totals.map(([, total], i) => totalInput(version.values[totalIndexes[i]], total.op));
        for (let i = lo; i < ends.length && (version.to === null || ends[i] <= version.to); i++) {
          let group = perBucket[i].get(id);
          if (!group) perBucket[i].set(id, (group = { key, count: 0, accumulators: emptyAccumulators(totals.length) }));
          group.count++;
          inputs.forEach((input, t) => accumulate(group!.accumulators[t], input));
        }
      }
    }
  }
  return { points: finishPoints(buckets, perBucket, totals), coverage: coverageOf(source, a, b) };
}

/**
 * The trend in SQL on the version table. A version counts for the buckets
 * from the first one ending after its start up to the last one ending at or
 * before its end, so SQL groups the versions by (first bucket, bucket after
 * the last, group) in one pass, with count, sum, extremes and number of
 * inputs per total; JavaScript then spreads the (few) groups over their
 * buckets. Bucket indexes come from arithmetic for buckets of one width and
 * from a lookup table of bucket ends for calendar buckets.
 */
async function trendSql(
  table: SqliteHistoryTable,
  source: HistoryQuerySource,
  buckets: Array<[number, number, string]>,
  groupIndex: number | null,
  totals: Array<[string, MindooAggregateTotal]>,
  totalIndexes: number[],
): Promise<Array<Map<string, GroupState>>> {
  await table.init();
  const ends = buckets.map((bucket) => bucket[1]);
  const info = await table.keyInfo(source.historyKey);
  const perBucket: Array<Map<string, GroupState>> = ends.map(() => new Map());
  if (!info) return perBucket;
  const ver = table.versionTable(info.n);
  const empty = totals.some(([, total]) => total.op === "count") ? await emptyDictIds(table) : [];
  const g = groupIndex === null ? "NULL AS gn, NULL AS gv" : `n${groupIndex} AS gn, v${groupIndex} AS gv`;
  const totalCols = totals
    .map(([, total], i) => {
      const n = `n${totalIndexes[i]}`;
      const v = `v${totalIndexes[i]}`;
      if (total.op === "count") {
        const present = `${n} IS NOT NULL OR (${v} IS NOT NULL${empty.length > 0 ? ` AND ${v} NOT IN (${empty.join(", ")})` : ""})`;
        return `, SUM(CASE WHEN ${present} THEN 1 ELSE 0 END) AS c${i}, NULL AS s${i}, NULL AS mn${i}, NULL AS mx${i}`;
      }
      const extremes = total.op === "min" || total.op === "max" ? `MIN(${n}) AS mn${i}, MAX(${n}) AS mx${i}` : `NULL AS mn${i}, NULL AS mx${i}`;
      return `, COUNT(${n}) AS c${i}, SUM(${n}) AS s${i}, ${extremes}`;
    })
    .join("");
  const width = buckets.length > 1 ? buckets[0][1] - buckets[0][0] : 0;
  const fixed = buckets.slice(0, -1).every(([start, end]) => end - start === width) && width > 0;
  const s0 = buckets[0][0];
  const last = ends[ends.length - 1];
  const count = ends.length;
  let indexOf: (column: string) => string;
  if (fixed || buckets.length === 1) {
    const w = Math.max(1, width || last - s0);
    indexOf = (column) =>
      `(CASE WHEN ${column} IS NULL OR ${column} >= ${last} THEN ${count} WHEN ${column} < ${s0} THEN 0 ELSE (${column} - ${s0}) / ${w} END)`;
  } else {
    await table.executor.exec(`CREATE TEMP TABLE IF NOT EXISTS hist_trend_bucket (lo INTEGER PRIMARY KEY, i INTEGER NOT NULL)`);
    await table.executor.run(`DELETE FROM hist_trend_bucket`);
    const rowsToInsert = [[-9e15, 0], ...ends.map((end, i) => [end, i + 1])];
    for (let i = 0; i < rowsToInsert.length; i += 400) {
      const chunk = rowsToInsert.slice(i, i + 400);
      await table.executor.run(`INSERT INTO hist_trend_bucket (lo, i) VALUES ${chunk.map(() => "(?, ?)").join(", ")}`, chunk.flat());
    }
    indexOf = (column) =>
      `COALESCE((SELECT i FROM hist_trend_bucket WHERE lo <= ${column} ORDER BY lo DESC LIMIT 1), ${count})`;
  }
  const rows = await table.executor.all(
    `SELECT ${indexOf("valid_from")} AS i0, ${indexOf("valid_to")} AS i1, ${g}, COUNT(*) AS n${totalCols}
       FROM ${ver}
      WHERE valid_from < ? AND (valid_to IS NULL OR valid_to >= ?)
      GROUP BY i0, i1, gn, gv`,
    [last, ends[0]],
  );
  const dictIds = new Set<number>();
  for (const row of rows) if (row.gv !== null && row.gv !== undefined) dictIds.add(Number(row.gv));
  const dict = await table.dictLookup(dictIds);
  for (const row of rows) {
    const i0 = Number(row.i0);
    const i1 = Math.min(Number(row.i1), count);
    if (i0 >= i1) continue;
    const key = row.gn !== null && row.gn !== undefined ? Number(row.gn) : row.gv === null || row.gv === undefined ? null : JSON.parse(dict.get(Number(row.gv))!);
    const id = groupKeyOf(key);
    for (let i = i0; i < i1; i++) {
      let group = perBucket[i].get(id);
      if (!group) perBucket[i].set(id, (group = { key, count: 0, accumulators: emptyAccumulators(totals.length) }));
      group.count += Number(row.n);
      totals.forEach((_, t) => {
        const a = group!.accumulators[t];
        const n = Number(row[`c${t}`] ?? 0);
        if (n === 0) return;
        a.n += n;
        a.sum += Number(row[`s${t}`] ?? 0);
        const mn = row[`mn${t}`];
        const mx = row[`mx${t}`];
        if (mn !== null && mn !== undefined) a.min = a.min === null ? Number(mn) : Math.min(a.min, Number(mn));
        if (mx !== null && mx !== undefined) a.max = a.max === null ? Number(mx) : Math.max(a.max, Number(mx));
      });
    }
  }
  return perBucket;
}

/** Dictionary numbers of `null` and `""` (values `count` leaves out). */
async function emptyDictIds(table: SqliteHistoryTable): Promise<number[]> {
  const rows = await table.executor.all(`SELECT n FROM ${table.tables.dict} WHERE v IN ('null', '""')`);
  return rows.map((row) => Number(row.n));
}

// ---------------------------------------------------------------------------
// Spans of one field (durations, transitions, change statistics)
// ---------------------------------------------------------------------------

interface FieldSpan extends HistorySpan {
  docId: string;
  /** The span this one directly follows (a change, not a first set). */
  previous: { from: number; value: unknown } | null;
}

/**
 * The spans of `fields` overlapping (lo, hi], with their predecessor. SQL
 * selects them on SQLite (no filter); the JS path derives them from the
 * versions (and applies the filter on the state at the span start).
 */
async function fieldSpans(
  source: HistoryQuerySource,
  fields: number[],
  lo: number,
  hi: number,
  filterSource: MindooQuery["filter"],
  idPrefix: string | string[] | undefined,
  options: HistoryQueryOptions,
): Promise<FieldSpan[]> {
  const sql = sqlTable(source, filterSource, options.useSql);
  const prefixes = normalizeDocIdPrefixes(idPrefix);
  if (sql) {
    await sql.init();
    const info = await sql.keyInfo(source.historyKey);
    if (!info) return [];
    const t = sql.tables;
    const fieldIds = fields.map((f) => info.n * FIELD_ID_STRIDE + f);
    const rows = await sql.executor.all(
      `SELECT doc.doc_id, b.f, b.valid_from, b.valid_to, b.v, b.num, b.author, b.pv, b.pnum, b.pdur, b.agent, b.agent_run
         FROM ${t.field} b
         JOIN ${t.doc} doc ON doc.n = b.d
        WHERE b.f IN (${fieldIds.map(() => "?").join(", ")}) AND b.valid_from < ? AND (b.valid_to IS NULL OR b.valid_to > ?)`,
      [...fieldIds, hi, lo],
    );
    const ids = new Set<number>();
    for (const row of rows) for (const column of ["v", "pv", "author", "agent", "agent_run"]) if (row[column] !== null && row[column] !== undefined) ids.add(Number(row[column]));
    const dict = await sql.dictLookup(ids);
    const author = (id: unknown) => (id === null || id === undefined ? null : (dict.get(Number(id)) ?? "a:").slice(2));
    const out: FieldSpan[] = [];
    for (const row of rows) {
      const docId = String(row.doc_id);
      if (prefixes && !matchesAnyDocIdPrefix(docId, prefixes)) continue;
      const field = Number(row.f) - info.n * FIELD_ID_STRIDE;
      const span: FieldSpan = {
        docId,
        field,
        from: Number(row.valid_from),
        to: row.valid_to === null ? null : Number(row.valid_to),
        value: sql.decode(row.num, row.v, dict),
        author: author(row.author),
        previous:
          row.pdur === null || row.pdur === undefined
            ? null
            : { from: Number(row.valid_from) - Number(row.pdur), value: sql.decode(row.pnum, row.pv, dict) },
        ...(row.agent === null || row.agent === undefined ? {} : { agent: decodeAgent(row.agent, row.agent_run, dict)! }),
      };
      out.push(span);
    }
    return out;
  }
  const filter = compileFilter(filterSource, source.config.fields);
  const out: FieldSpan[] = [];
  for await (const doc of allDocuments(source, idPrefix)) {
    const spans = versionsToSpans(source.config.fields.length, doc.versions);
    const byField = new Map<number, HistorySpan[]>();
    for (const span of spans) {
      let list = byField.get(span.field);
      if (!list) byField.set(span.field, (list = []));
      list.push(span);
    }
    for (const field of fields) {
      const list = byField.get(field) ?? [];
      list.forEach((span, i) => {
        if (!(span.from < hi && (span.to === null || span.to > lo))) return;
        if (filter) {
          const version = versionAt(doc.versions, span.from);
          if (!version || !filter.matches(version.values, doc.docId, span.from)) return;
        }
        const before = i > 0 && list[i - 1].to === span.from ? list[i - 1] : null;
        out.push({ ...span, docId: doc.docId, previous: before });
      });
    }
  }
  return out;
}

/** The value at rank ceil(n * num / den) (1-based), in integers like the SQL path. */
function percentile(sorted: ArrayLike<number>, num: number, den: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.floor((sorted.length * num + den - 1) / den);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1];
}

/** SQL selection of one field's spans of a key (`f`), or `null` when JS must answer. */
async function fieldSql(
  source: HistoryQuerySource,
  filter: unknown,
  idPrefix: string | string[] | undefined,
  options: HistoryQueryOptions,
): Promise<{ table: SqliteHistoryTable; n: number } | null> {
  const table = sqlTable(source, filter, options.useSql);
  if (!table || normalizeDocIdPrefixes(idPrefix)) return null;
  await table.init();
  const info = await table.keyInfo(source.historyKey);
  return info ? { table, n: info.n } : null;
}

/** Decoded group keys of `(num, v)` pairs. */
async function decodeKeys(table: SqliteHistoryTable, rows: Record<string, unknown>[], columns: Array<[string, string]>): Promise<(row: Record<string, unknown>, i: number) => unknown> {
  const ids = new Set<number>();
  for (const row of rows) for (const [, v] of columns) if (row[v] !== null && row[v] !== undefined) ids.add(Number(row[v]));
  const dict = await table.dictLookup(ids);
  return (row, i) => table.decode(row[columns[i][0]], row[columns[i][1]], dict);
}

export async function durations(
  source: HistoryQuerySource,
  request: MindooDurationsRequest,
  options: HistoryQueryOptions = {},
): Promise<{ values: MindooDurationStats[]; coverage: HistoryCoverage }> {
  const [a, b] = range(request.range, "durations");
  const field = fieldIndex(source, request.field);
  const sql = await fieldSql(source, request.filter, request.idPrefix, options);
  if (sql) {
    const extras = new Set(request.stats ?? []);
    const ms = `MIN(COALESCE(valid_to, ?), ?) - MAX(valid_from, ?)`;
    const where = `f = ? AND valid_from < ? AND (valid_to IS NULL OR valid_to > ?)`;
    const params: SqliteValue[] = [b, b, a, sql.n * FIELD_ID_STRIDE + field, b, a];
    const rows =
      extras.size === 0
        ? // One pass, one GROUP BY.
          await sql.table.executor.all(
            `SELECT v, num, COUNT(*) AS count, SUM(ms) AS total, MIN(ms) AS mn, MAX(ms) AS mx
               FROM (SELECT v, num, ${ms} AS ms FROM ${sql.table.tables.field} WHERE ${where}) WHERE ms > 0
              GROUP BY v, num`,
            params,
          )
        : null;
    if (!rows) {
      // Percentiles and distinct documents: SQL selects the clipped spans,
      // JavaScript groups and sorts them (cheaper than ranking with window
      // functions in SQLite).
      const spans = await sql.table.executor.all(
        `SELECT v, num, ${extras.has("docs") ? "d" : "NULL AS d"}, ${ms} AS ms FROM ${sql.table.tables.field} WHERE ${where}`,
        params,
      );
      const groups = new Map<string, { row: Record<string, unknown>; ms: number[]; docs: Set<number> }>();
      for (const span of spans) {
        const length = Number(span.ms);
        if (length <= 0) continue;
        const id = `${span.v ?? ""}|${span.num ?? ""}`;
        let group = groups.get(id);
        if (!group) groups.set(id, (group = { row: span, ms: [], docs: new Set() }));
        group.ms.push(length);
        if (extras.has("docs")) group.docs.add(Number(span.d));
      }
      const keyOf = await decodeKeys(sql.table, [...groups.values()].map((group) => group.row), [["num", "v"]]);
      const values = [...groups.values()]
        .map((group) => {
          const sorted = Float64Array.from(group.ms).sort();
          let total = 0;
          for (const length of sorted) total += length;
          const stats: MindooDurationStats = {
            value: keyOf(group.row, 0),
            count: sorted.length,
            totalMs: total,
            avgMs: total / sorted.length,
            minMs: sorted[0],
            maxMs: sorted[sorted.length - 1],
          };
          if (extras.has("docs")) stats.docs = group.docs.size;
          if (extras.has("median")) stats.medianMs = percentile(sorted, 1, 2);
          if (extras.has("p90")) stats.p90Ms = percentile(sorted, 9, 10);
          return stats;
        })
        .sort((x, y) => (groupKeyOf(x.value) < groupKeyOf(y.value) ? -1 : groupKeyOf(x.value) > groupKeyOf(y.value) ? 1 : 0));
      return { values, coverage: coverageOf(source, a, b) };
    }
    const key = await decodeKeys(sql.table, rows, [["num", "v"]]);
    const values = rows
      .map((row) => {
        const stats: MindooDurationStats = {
          value: key(row, 0),
          count: Number(row.count),
          totalMs: Number(row.total),
          avgMs: Number(row.total) / Number(row.count),
          minMs: Number(row.mn),
          maxMs: Number(row.mx),
        };
        if (extras.has("docs")) stats.docs = Number(row.docs);
        if (extras.has("median")) stats.medianMs = Number(row.p50);
        if (extras.has("p90")) stats.p90Ms = Number(row.p90);
        return stats;
      })
      .sort((x, y) => (groupKeyOf(x.value) < groupKeyOf(y.value) ? -1 : groupKeyOf(x.value) > groupKeyOf(y.value) ? 1 : 0));
    return { values, coverage: coverageOf(source, a, b) };
  }
  const spans = await fieldSpans(source, [field], a, b, request.filter, request.idPrefix, options);
  const groups = new Map<string, { value: unknown; ms: number[]; docs: Set<string> }>();
  for (const span of spans) {
    const ms = Math.min(span.to ?? b, b) - Math.max(span.from, a);
    if (ms <= 0) continue;
    const id = groupKeyOf(span.value);
    let group = groups.get(id);
    if (!group) groups.set(id, (group = { value: span.value, ms: [], docs: new Set() }));
    group.ms.push(ms);
    group.docs.add(span.docId);
  }
  const values = [...groups.entries()]
    .sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))
    .map(([, group]) => {
      const sorted = group.ms.sort((x, y) => x - y);
      const total = sorted.reduce((sum, ms) => sum + ms, 0);
      const extras = new Set(request.stats ?? []);
      const stats: MindooDurationStats = {
        value: group.value,
        count: sorted.length,
        totalMs: total,
        avgMs: total / sorted.length,
        minMs: sorted[0],
        maxMs: sorted[sorted.length - 1],
      };
      if (extras.has("docs")) stats.docs = group.docs.size;
      if (extras.has("median")) stats.medianMs = percentile(sorted, 1, 2);
      if (extras.has("p90")) stats.p90Ms = percentile(sorted, 9, 10);
      return stats;
    });
  return { values, coverage: coverageOf(source, a, b) };
}

export async function transitions(
  source: HistoryQuerySource,
  request: MindooTransitionsRequest,
  options: HistoryQueryOptions = {},
): Promise<{ transitions: MindooTransition[]; coverage: HistoryCoverage }> {
  const [a, b] = range(request.range, "transitions");
  const field = fieldIndex(source, request.field);
  const sql = await fieldSql(source, request.filter, request.idPrefix, options);
  if (sql) {
    const t = sql.table.tables;
    const rows = await sql.table.executor.all(
      `SELECT pnum AS pn, pv, MAX(pdur IS NOT NULL) AS has_prev, num AS sn, v AS sv,
              COUNT(*) AS count, SUM(pdur) AS after, COUNT(pdur) AS after_count
         FROM ${t.field}
        WHERE f = ? AND valid_from >= ? AND valid_from < ?
        GROUP BY pv, pnum, v, num`,
      [sql.n * FIELD_ID_STRIDE + field, a, b],
    );
    const key = await decodeKeys(sql.table, rows, [["pn", "pv"], ["sn", "sv"]]);
    const out = rows
      .map((row) => {
        const hasPrevious = Number(row.has_prev) === 1;
        const from = hasPrevious ? key(row, 0) : null;
        const to = key(row, 1);
        return {
          sort: `${hasPrevious ? groupKeyOf(from) : "\u0000"}\u0001${groupKeyOf(to)}`,
          transition: {
            from,
            to,
            count: Number(row.count),
            avgAfterMs: Number(row.after_count) > 0 ? Number(row.after) / Number(row.after_count) : null,
          },
        };
      })
      .sort((x, y) => (x.sort < y.sort ? -1 : x.sort > y.sort ? 1 : 0))
      .map((entry) => entry.transition);
    return { transitions: out, coverage: coverageOf(source, a, b) };
  }
  // Spans starting in [a, b): their start is the transition.
  const spans = (await fieldSpans(source, [field], a - 1, b, request.filter, request.idPrefix, options)).filter(
    (span) => span.from >= a && span.from < b,
  );
  const groups = new Map<string, { from: unknown; to: unknown; count: number; after: number; afterCount: number }>();
  for (const span of spans) {
    const from = span.previous ? span.previous.value : null;
    const id = `${span.previous ? groupKeyOf(from) : "\u0000"}\u0001${groupKeyOf(span.value)}`;
    let group = groups.get(id);
    if (!group) groups.set(id, (group = { from, to: span.value, count: 0, after: 0, afterCount: 0 }));
    group.count++;
    if (span.previous) {
      group.after += span.from - span.previous.from;
      group.afterCount++;
    }
  }
  const out = [...groups.entries()]
    .sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))
    .map(([, group]) => ({ from: group.from, to: group.to, count: group.count, avgAfterMs: group.afterCount > 0 ? group.after / group.afterCount : null }));
  return { transitions: out, coverage: coverageOf(source, a, b) };
}

/** Keys of the agent groupings of changeStats. */
const AGENT_GROUPS = {
  _agent: (agent: HistoryAgent | undefined) => (agent ? "agent" : "user"),
  _app: (agent: HistoryAgent | undefined) => agent?.app ?? "",
  _tool: (agent: HistoryAgent | undefined) => agent?.tool ?? "",
  _runId: (agent: HistoryAgent | undefined) => agent?.runId ?? "",
} as const;

export async function changeStats(
  source: HistoryQuerySource,
  request: MindooChangeStatsRequest,
  options: HistoryQueryOptions = {},
): Promise<{ stats: MindooChangeStat[]; coverage: HistoryCoverage }> {
  const [a, b] = range(request.range, "changeStats");
  const agentGroup: ((agent: HistoryAgent | undefined) => string) | undefined = Object.prototype.hasOwnProperty.call(AGENT_GROUPS, request.groupBy)
    ? AGENT_GROUPS[request.groupBy as keyof typeof AGENT_GROUPS]
    : undefined;
  if (request.groupBy !== "_author" && request.groupBy !== "docId" && request.groupBy !== "field" && !agentGroup) {
    throw new MindooQueryError('changeStats groups by "_author", "docId", "field", "_agent", "_app", "_tool" or "_runId".');
  }
  const fields = (request.fields ?? source.config.fields).map((field) => fieldIndex(source, field));
  const sql = await fieldSql(source, request.filter, request.idPrefix, options);
  if (sql) {
    const t = sql.table.tables;
    // Agent groupings read the label and the run id (two dictionary
    // numbers); several of those map to one key, regrouped below.
    const group = agentGroup ? "agent, agent_run" : request.groupBy === "_author" ? "author" : request.groupBy === "docId" ? "d" : "f";
    const rows = await sql.table.executor.all(
      `SELECT ${agentGroup ? "agent AS g, agent_run AS gr" : `${group} AS g`}, COUNT(*) AS sets, COUNT(pdur) AS changes
         FROM ${t.field}
        WHERE f IN (${fields.map(() => "?").join(", ")}) AND valid_from >= ? AND valid_from < ?
        GROUP BY ${group}`,
      [...fields.map((f) => sql.n * FIELD_ID_STRIDE + f), a, b],
    );
    let keyOf: (row: Record<string, unknown>) => string;
    if (agentGroup) {
      const dict = await sql.table.dictLookup(rows.flatMap((row) => [row.g, row.gr].filter((x) => x !== null && x !== undefined).map(Number)));
      keyOf = (row) => agentGroup(decodeAgent(row.g, row.gr, dict));
    } else if (request.groupBy === "_author") {
      const dict = await sql.table.dictLookup(rows.filter((row) => row.g !== null).map((row) => Number(row.g)));
      keyOf = (row) => (row.g === null || row.g === undefined ? "" : (dict.get(Number(row.g)) ?? "a:").slice(2));
    } else if (request.groupBy === "docId") {
      const ids = new Map<number, string>();
      const numbers = rows.map((row) => Number(row.g));
      for (let i = 0; i < numbers.length; i += 400) {
        const chunk = numbers.slice(i, i + 400);
        for (const doc of await sql.table.executor.all(`SELECT n, doc_id FROM ${t.doc} WHERE n IN (${chunk.map(() => "?").join(", ")})`, chunk)) {
          ids.set(Number(doc.n), String(doc.doc_id));
        }
      }
      keyOf = (row) => ids.get(Number(row.g)) ?? "";
    } else {
      keyOf = (row) => source.config.fields[Number(row.g) - sql.n * FIELD_ID_STRIDE];
    }
    // Several stored values can map to one key (e.g. one app, different tools).
    const merged = new Map<string, MindooChangeStat>();
    for (const row of rows) {
      const key = keyOf(row);
      const stat = merged.get(key) ?? { key, changes: 0, sets: 0 };
      stat.changes += Number(row.changes);
      stat.sets += Number(row.sets);
      merged.set(key, stat);
    }
    let stats = [...merged.values()]
      .sort((x, y) => y.changes - x.changes || y.sets - x.sets || (x.key < y.key ? -1 : x.key > y.key ? 1 : 0));
    if (request.limit !== undefined) stats = stats.slice(0, Math.max(0, request.limit));
    return { stats, coverage: coverageOf(source, a, b) };
  }
  const spans = (await fieldSpans(source, fields, a - 1, b, request.filter, request.idPrefix, options)).filter(
    (span) => span.from >= a && span.from < b,
  );
  const groups = new Map<string, MindooChangeStat>();
  for (const span of spans) {
    const key = agentGroup
      ? agentGroup(span.agent)
      : request.groupBy === "_author"
        ? span.author ?? ""
        : request.groupBy === "docId"
          ? span.docId
          : source.config.fields[span.field];
    let group = groups.get(key);
    if (!group) groups.set(key, (group = { key, changes: 0, sets: 0 }));
    group.sets++;
    if (span.previous) group.changes++;
  }
  let stats = [...groups.values()].sort((x, y) => y.changes - x.changes || y.sets - x.sets || (x.key < y.key ? -1 : x.key > y.key ? 1 : 0));
  if (request.limit !== undefined) stats = stats.slice(0, Math.max(0, request.limit));
  return { stats, coverage: coverageOf(source, a, b) };
}

// ---------------------------------------------------------------------------
// Agent runs (the run index)
// ---------------------------------------------------------------------------

export interface MindooAgentRunsRequest {
  /** Runs overlapping [a, b) (first change before b, last change at or after a). Default: all. */
  range?: [MindooTimePoint, MindooTimePoint];
  /** Only runs that changed this document. */
  docId?: string;
  /** Only runs on documents with these id prefixes. */
  idPrefix?: string | string[];
  /** Only runs through this channel (`ChangeAttribution.via`) or of this app. */
  via?: string;
  app?: string;
  /** Runs per page, newest first (default 100, at most 1000). */
  limit?: number;
  /** `nextCursor` of the previous page. */
  after?: string;
}

/** One agent run: every change it made, on every document (any field). */
export interface MindooAgentRun {
  /** The `runId`, or `~<entry id>` for a single change without one. */
  run: string;
  runId: string | null;
  /** First and last change of the run. */
  from: number;
  to: number;
  /** Signing key (PEM) of the user the agent acted for. */
  author: string | null;
  via: string;
  app?: string;
  model?: string;
  /** Tools the run used, in order of first use. */
  tools: string[];
  /** Number of changes. */
  entries: number;
  /** Every change was confirmed by the user before it ran. */
  confirmed: boolean;
  /** The documents the run changed, with their top-level fields. */
  docs: Array<{ docId: string; from: number; to: number; fields: string[]; tools: string[]; entries: number }>;
}

export interface MindooAgentRunsResult {
  runs: MindooAgentRun[];
  /** Pass as `after` for the next page; absent on the last page. */
  nextCursor?: string;
  coverage: HistoryCoverage;
}

const MAX_RUNS_PAGE = 1000;

function encodeRunCursor(cursor: { e: number; r: string | number }): string {
  return encodeURIComponent(JSON.stringify(cursor));
}

function decodeRunCursor(value: string | undefined): { e: number; r: string | number } | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(decodeURIComponent(value)) as { e: unknown; r: unknown };
    if (typeof parsed.e === "number" && (typeof parsed.r === "number" || typeof parsed.r === "string")) return { e: parsed.e, r: parsed.r };
  } catch {
    // invalid
  }
  throw new MindooQueryError("Invalid agentRuns cursor.");
}

/** Records of one run (one per document) combined. */
function combineRun(records: Array<HistoryRunRecord & { docId: string }>): MindooAgentRun {
  // In order of the run's changes, so "first use" is the same on every path.
  records = records.slice().sort((a, b) => a.from - b.from || (a.docId < b.docId ? -1 : a.docId > b.docId ? 1 : 0));
  const first = records[0];
  const tools: string[] = [];
  const docs = records
    .map((record) => {
      for (const tool of record.tools) if (!tools.includes(tool)) tools.push(tool);
      return { docId: record.docId, from: record.from, to: record.to, fields: record.fields, tools: record.tools, entries: record.entries };
    })
    .sort((a, b) => a.from - b.from || (a.docId < b.docId ? -1 : a.docId > b.docId ? 1 : 0));
  return {
    run: first.run,
    runId: first.runId,
    from: Math.min(...records.map((r) => r.from)),
    to: Math.max(...records.map((r) => r.to)),
    author: first.author,
    via: first.via,
    ...(first.app ? { app: first.app } : {}),
    ...(first.model ? { model: first.model } : {}),
    tools,
    entries: records.reduce((sum, r) => sum + r.entries, 0),
    confirmed: records.every((r) => r.confirmed),
    docs,
  };
}

/**
 * The agent runs of the database, newest first, from the run index: every
 * agent change on every document, whatever field it touched.
 */
export async function agentRuns(
  source: HistoryQuerySource,
  request: MindooAgentRunsRequest = {},
  options: HistoryQueryOptions = {},
): Promise<MindooAgentRunsResult> {
  const [a, b] = request.range ? range(request.range, "agentRuns") : [Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER];
  const limit = Math.max(1, Math.min(MAX_RUNS_PAGE, Math.floor(request.limit ?? 100)));
  const cursor = decodeRunCursor(request.after);
  const prefixes = normalizeDocIdPrefixes(request.idPrefix);
  const keep = (record: HistoryRunRecord) =>
    record.from < b && record.to >= a && (request.via === undefined || record.via === request.via) && (request.app === undefined || record.app === request.app);
  const coverage = coverageOf(source, request.range ? a : null, request.range ? b : null);

  if (source.table instanceof SqliteHistoryTable && options.useSql !== false && !prefixes) {
    const table = source.table;
    await table.init();
    const info = await table.keyInfo(source.historyKey);
    if (!info) return { runs: [], coverage };
    const t = table.tables;
    const conditions = ["r.k = ?", "r.ended >= ?", "r.started < ?"];
    const params: SqliteValue[] = [info.n, a, b];
    if (request.via !== undefined) {
      conditions.push("json_extract(r.info, '$.v') = ?");
      params.push(request.via);
    }
    if (request.app !== undefined) {
      conditions.push("json_extract(r.info, '$.a') = ?");
      params.push(request.app);
    }
    if (request.docId !== undefined) {
      conditions.push(`r.d = (SELECT n FROM ${t.doc} WHERE k = ? AND doc_id = ?)`);
      params.push(info.n, request.docId);
    }
    // One page of runs, newest last change first; then all their rows.
    const having = cursor ? "HAVING e < ? OR (e = ? AND run < ?)" : "";
    const page = await table.executor.all(
      `SELECT run, MAX(ended) AS e FROM ${t.run} r WHERE ${conditions.join(" AND ")} GROUP BY run ${having} ORDER BY e DESC, run DESC LIMIT ?`,
      [...params, ...(cursor ? [cursor.e, cursor.e, Number(cursor.r)] : []), limit + 1],
    );
    const more = page.length > limit;
    const runNumbers = page.slice(0, limit).map((row) => Number(row.run));
    if (runNumbers.length === 0) return { runs: [], coverage };
    const rows = await table.executor.all(
      `SELECT r.run, doc.doc_id, r.started, r.ended, r.author, r.info FROM ${t.run} r JOIN ${t.doc} doc ON doc.n = r.d
        WHERE ${conditions.join(" AND ")} AND r.run IN (${runNumbers.map(() => "?").join(", ")})`,
      [...params, ...runNumbers],
    );
    const dict = await table.dictLookup([...runNumbers, ...rows.filter((row) => row.author !== null).map((row) => Number(row.author))]);
    const byRun = new Map<number, Array<HistoryRunRecord & { docId: string }>>();
    for (const row of rows) {
      const run = Number(row.run);
      const record = decodeRunInfo(
        (dict.get(run) ?? "r:").slice(2),
        Number(row.started),
        Number(row.ended),
        row.author === null ? null : (dict.get(Number(row.author)) ?? "a:").slice(2),
        String(row.info),
      );
      let list = byRun.get(run);
      if (!list) byRun.set(run, (list = []));
      list.push({ ...record, docId: String(row.doc_id) });
    }
    const runs = runNumbers.filter((run) => byRun.has(run)).map((run) => combineRun(byRun.get(run)!));
    const last = page[limit - 1];
    return { runs, ...(more && last ? { nextCursor: encodeRunCursor({ e: Number(last.e), r: Number(last.run) }) } : {}), coverage };
  }

  // JavaScript: every run record of every document.
  const byRun = new Map<string, Array<HistoryRunRecord & { docId: string }>>();
  const docs: AsyncIterable<HistoryDocument> = request.docId
    ? (async function* () {
        const doc = await source.table.readDocument(source.historyKey, request.docId!);
        if (doc) yield doc;
      })()
    : allDocuments(source, request.idPrefix);
  for await (const doc of docs) {
    for (const record of doc.runs ?? []) {
      if (!keep(record)) continue;
      let list = byRun.get(record.run);
      if (!list) byRun.set(record.run, (list = []));
      list.push({ ...record, docId: doc.docId });
    }
  }
  let runs = [...byRun.values()].map(combineRun).sort((x, y) => y.to - x.to || (x.run < y.run ? 1 : x.run > y.run ? -1 : 0));
  if (cursor) runs = runs.filter((run) => run.to < cursor.e || (run.to === cursor.e && run.run < String(cursor.r)));
  const more = runs.length > limit;
  runs = runs.slice(0, limit);
  const last = runs[runs.length - 1];
  return { runs, ...(more && last ? { nextCursor: encodeRunCursor({ e: last.to, r: last.run }) } : {}), coverage };
}

// ---------------------------------------------------------------------------
// State at a point in time (asOf aggregate and compareAt from the index)
// ---------------------------------------------------------------------------

/** The tracked values of every document at `t` (`from < t <= to`). */
export async function stateAt(
  source: HistoryQuerySource,
  t: number,
  idPrefix?: string | string[],
  /** Only these tracked fields (names); the others come back `undefined`. Default: all. */
  onlyFields?: string[],
): Promise<Array<{ docId: string; version: HistoryVersion }>> {
  const out: Array<{ docId: string; version: HistoryVersion }> = [];
  if (source.table instanceof SqliteHistoryTable) {
    const table = source.table;
    await table.init();
    const info = await table.keyInfo(source.historyKey);
    if (!info) return out;
    const prefixes = normalizeDocIdPrefixes(idPrefix);
    const wanted = info.fields.map((field) => !onlyFields || onlyFields.includes(field));
    const selected = info.fields.flatMap((_, i) => (wanted[i] ? [`v.n${i}`, `v.v${i}`] : []));
    const rows = await table.executor.all(
      `SELECT doc.doc_id, v.valid_from, v.valid_to${onlyFields ? "" : ", v.author"}${selected.length > 0 ? `, ${selected.join(", ")}` : ""}
         FROM ${table.versionTable(info.n)} v JOIN ${table.tables.doc} doc ON doc.n = v.d
        WHERE v.valid_from < ? AND (v.valid_to IS NULL OR v.valid_to >= ?)`,
      [t, t],
    );
    const columns: Array<[string, string]> = info.fields.map((_, i) => [`n${i}`, `v${i}`]);
    const ids = new Set<number>();
    for (const row of rows) {
      for (const [, v] of columns) if (row[v] !== null && row[v] !== undefined) ids.add(Number(row[v]));
      if (row.author !== null && row.author !== undefined) ids.add(Number(row.author));
    }
    const dict = await table.dictLookup(ids);
    for (const row of rows) {
      const docId = String(row.doc_id);
      if (prefixes && !matchesAnyDocIdPrefix(docId, prefixes)) continue;
      out.push({
        docId,
        version: {
          from: Number(row.valid_from),
          to: row.valid_to === null ? null : Number(row.valid_to),
          author: row.author === null || row.author === undefined ? null : (dict.get(Number(row.author)) ?? "a:").slice(2),
          values: columns.map(([n, v], i) => (wanted[i] ? table.decode(row[n], row[v], dict) : undefined)),
        },
      });
    }
    return out;
  }
  for await (const doc of allDocuments(source, idPrefix)) {
    const version = doc.versions.find((v) => v.from < t && (v.to === null || v.to >= t));
    if (version) out.push({ docId: doc.docId, version });
  }
  return out;
}

/**
 * `db.aggregate({ asOf })` in one SQL `GROUP BY` over the versions valid at
 * `t`, or `null` when that would not give the exact groups (memory table,
 * filter, id prefixes, or a list value among the group keys: aggregate
 * groups list elements).
 */
export async function aggregateAtSql(
  source: HistoryQuerySource,
  t: number,
  request: MindooAggregateRequest,
): Promise<{ groups: MindooAggregateGroup[]; total: number } | null> {
  if (!(source.table instanceof SqliteHistoryTable) || request.filter || normalizeDocIdPrefixes(request.idPrefix)) return null;
  // Merged changes spanning t: those documents are replayed (the caller's row path).
  if ((await docsWithRunAt(source, t)).length > 0) return null;
  const table = source.table;
  await table.init();
  const info = await table.keyInfo(source.historyKey);
  if (!info) return null;
  const totals = validateTotals(request.totals);
  const groupIndexes = request.groupBy.map((field) => fieldIndex(source, field));
  const totalIndexes = totals.map(([, total]) => fieldIndex(source, total.field));
  const empty = totals.some(([, total]) => total.op === "count") ? await emptyDictIds(table) : [];
  const groupCols = groupIndexes.map((g, i) => `n${g} AS gn${i}, v${g} AS gv${i}`).join(", ");
  const totalCols = totals
    .map(([, total], i) => {
      const n = `n${totalIndexes[i]}`;
      const v = `v${totalIndexes[i]}`;
      if (total.op === "count") {
        return `, SUM(CASE WHEN ${n} IS NOT NULL OR (${v} IS NOT NULL${empty.length > 0 ? ` AND ${v} NOT IN (${empty.join(", ")})` : ""}) THEN 1 ELSE 0 END) AS c${i}, NULL AS s${i}, NULL AS mn${i}, NULL AS mx${i}`;
      }
      const extremes = total.op === "min" || total.op === "max" ? `MIN(${n}) AS mn${i}, MAX(${n}) AS mx${i}` : `NULL AS mn${i}, NULL AS mx${i}`;
      return `, COUNT(${n}) AS c${i}, SUM(${n}) AS s${i}, ${extremes}`;
    })
    .join("");
  const rows = await table.executor.all(
    `SELECT ${groupCols}, COUNT(*) AS n${totalCols} FROM ${table.versionTable(info.n)}
      WHERE valid_from < ? AND (valid_to IS NULL OR valid_to >= ?)
      GROUP BY ${groupIndexes.map((_, i) => `gn${i}, gv${i}`).join(", ")}`,
    [t, t],
  );
  const ids = new Set<number>();
  for (const row of rows) groupIndexes.forEach((_, i) => row[`gv${i}`] !== null && row[`gv${i}`] !== undefined && ids.add(Number(row[`gv${i}`])));
  const dict = await table.dictLookup(ids);
  const groups: MindooAggregateGroup[] = [];
  let total = 0;
  for (const row of rows) {
    const key = groupIndexes.map((_, i) => {
      const value = table.decode(row[`gn${i}`], row[`gv${i}`], dict);
      return value === undefined ? null : value;
    });
    if (key.some((value) => Array.isArray(value))) return null;
    const accumulators = totals.map((_, i) => ({
      sum: Number(row[`s${i}`] ?? 0),
      min: row[`mn${i}`] === null || row[`mn${i}`] === undefined ? null : Number(row[`mn${i}`]),
      max: row[`mx${i}`] === null || row[`mx${i}`] === undefined ? null : Number(row[`mx${i}`]),
      n: Number(row[`c${i}`] ?? 0),
    }));
    groups.push({ key, count: Number(row.n), totals: finish(accumulators, totals) });
    total += Number(row.n);
  }
  return { groups: orderGroups(groups, request), total };
}

/**
 * Documents whose merged changes (agent runs, `coalesceSeconds`) span `t`:
 * the index does not hold their state at `t` (see `HistoryVersion.runFrom`).
 */
export async function docsWithRunAt(source: HistoryQuerySource, t: number): Promise<string[]> {
  if (source.table instanceof SqliteHistoryTable) return source.table.docsWithRunAt(source.historyKey, t);
  const out: string[] = [];
  for await (const doc of allDocuments(source)) {
    if (doc.versions.some((v) => v.runFrom !== undefined && v.runFrom < t && v.from >= t)) out.push(doc.docId);
  }
  return out;
}

/** Whether every field an expression references is tracked. */
export function filterCovered(filter: MindooQuery["filter"], fields: string[]): boolean {
  try {
    compileFilter(filter, fields);
    return true;
  } catch {
    return false;
  }
}

export { compileFilter as compileHistoryFilter };
