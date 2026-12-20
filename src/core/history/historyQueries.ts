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
import { accumulate, emptyAccumulators, finish, totalInput, validateTotals, type Accumulator } from "../query/executeAggregate";
import { canonicalJson, normalizeTimePoint } from "../query/compareAt";
import { MindooQueryError, type MindooAggregateTotal, type MindooQuery, type MindooTimePoint } from "../query/types";
import { matchesAnyDocIdPrefix, normalizeDocIdPrefixes } from "../utils/idGeneration";
import type { SqliteValue } from "../appendonlystores/sqlite/SqliteDriver";
import { FIELD_ID_STRIDE, SqliteHistoryTable, versionsToSpans, type HistorySpan, type HistoryTable } from "./HistoryTable";
import type { HistoryDocument, HistoryIndexStatus, HistoryVersion, ResolvedHistoryConfig } from "./types";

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
}

export interface MindooDurationStats {
  value: unknown;
  /** Spans with this value (overlapping the range). */
  count: number;
  /** Documents that had the value. */
  docs: number;
  totalMs: number;
  avgMs: number;
  minMs: number;
  maxMs: number;
  medianMs: number;
  p90Ms: number;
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
  /** Count per author, per document or per field. */
  groupBy: "_author" | "docId" | "field";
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

export async function queryHistory(
  source: HistoryQuerySource,
  request: MindooHistoryQuery,
  options: HistoryQueryOptions = {},
): Promise<MindooHistoryQueryResult> {
  const predicate = timePredicate(request.time);
  const fields = request.fields ?? source.config.fields;
  const indexes = fields.map((field) => fieldIndex(source, field));
  const filter = compileFilter(request.filter, source.config.fields);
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
      if (filter) {
        const version = versionAt(doc.versions, span.from);
        if (!version || !filter.matches(version.values, doc.docId, span.from)) continue;
      }
      rows.push({ docId: doc.docId, field: source.config.fields[span.field], value: span.value, validFrom: span.from, validTo: span.to, author: span.author });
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
  if (sql && !normalizeDocIdPrefixes(request.idPrefix) && totals.every(([, total]) => total.op === "sum" || total.op === "count" || total.op === "avg")) {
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
 * The trend in SQL on the version table: per version +1 (and its numbers)
 * at the first bucket whose end lies after its start, −1 at the first
 * bucket whose end lies after its end, then a running sum per group (one
 * pass over the versions instead of one per bucket). Bucket ends are passed
 * as a table, so calendar buckets work too.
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
  const empty = await emptyDictIds(table);
  const g = groupIndex === null ? "NULL AS gn, NULL AS gv" : `n${groupIndex} AS gn, v${groupIndex} AS gv`;
  // Per total: the delta of the sum and of the number of inputs.
  const totalCols = totals
    .map(([, total], i) => {
      const n = `n${totalIndexes[i]}`;
      const v = `v${totalIndexes[i]}`;
      const present =
        total.op === "count"
          ? `(CASE WHEN ${n} IS NOT NULL OR (${v} IS NOT NULL${empty.length > 0 ? ` AND ${v} NOT IN (${empty.join(", ")})` : ""}) THEN 1 ELSE 0 END)`
          : `(CASE WHEN ${n} IS NOT NULL THEN 1 ELSE 0 END)`;
      return `${total.op === "count" ? "0" : `COALESCE(${n}, 0)`} AS s${i}, ${present} AS c${i}`;
    })
    .join(", ");
  const sumCols = totals.map((_, i) => `, SUM(s${i} * dn) AS s${i}, SUM(c${i} * dn) AS c${i}`).join("");
  const runCols = totals.map((_, i) => `, SUM(s${i}) OVER w AS s${i}, SUM(c${i}) OVER w AS c${i}`).join("");
  // The bucket index of a time x: the number of bucket ends <= x. Buckets
  // of one width (all but the last, which may end early): arithmetic, as in
  // the prototype; calendar buckets: a lookup in a temporary table of the
  // bucket starts (one index probe per row).
  const width = buckets.length > 1 ? buckets[0][1] - buckets[0][0] : 0;
  const fixed = buckets.slice(0, -1).every(([start, end]) => end - start === width) && width > 0;
  const s0 = buckets[0][0];
  const last = ends[ends.length - 1];
  let indexOf: (column: string) => string;
  if (fixed || buckets.length === 1) {
    const w = Math.max(1, width || last - s0);
    indexOf = (column) => `(CASE WHEN ${column} >= ${last} THEN ${ends.length} WHEN ${column} < ${s0} THEN 0 ELSE (${column} - ${s0}) / ${w} END)`;
  } else {
    await table.executor.exec(`CREATE TEMP TABLE IF NOT EXISTS hist_trend_bucket (lo INTEGER PRIMARY KEY, i INTEGER NOT NULL)`);
    await table.executor.run(`DELETE FROM hist_trend_bucket`);
    const rowsToInsert = [[-9e15, 0], ...ends.map((end, i) => [end, i + 1])];
    for (let i = 0; i < rowsToInsert.length; i += 400) {
      const chunk = rowsToInsert.slice(i, i + 400);
      await table.executor.run(`INSERT INTO hist_trend_bucket (lo, i) VALUES ${chunk.map(() => "(?, ?)").join(", ")}`, chunk.flat());
    }
    indexOf = (column) => `(SELECT i FROM hist_trend_bucket WHERE lo <= ${column} ORDER BY lo DESC LIMIT 1)`;
  }
  const sql = `
WITH v AS (SELECT valid_from, valid_to, ${g}${totalCols ? `, ${totalCols}` : ""} FROM ${ver}
      WHERE valid_from < ? AND (valid_to IS NULL OR valid_to >= ?)),
d AS (
  SELECT ${indexOf("valid_from")} AS i, gn, gv, 1 AS dn${totals.map((_, i) => `, s${i}, c${i}`).join("")} FROM v
  UNION ALL
  SELECT ${indexOf("valid_to")} AS i, gn, gv, -1 AS dn${totals.map((_, i) => `, s${i}, c${i}`).join("")} FROM v WHERE valid_to IS NOT NULL
),
agg AS (SELECT i, gn, gv, SUM(dn) AS dn${sumCols} FROM d WHERE i < ? GROUP BY i, gn, gv)
SELECT i, gn, gv, SUM(dn) OVER w AS n${runCols} FROM agg
WINDOW w AS (PARTITION BY gn, gv ORDER BY i ROWS UNBOUNDED PRECEDING)
ORDER BY i`;
  const params: SqliteValue[] = [last, ends[0], ends.length];
  const rows = await table.executor.all(sql, params);
  const dictIds = new Set<number>();
  for (const row of rows) if (row.gv !== null && row.gv !== undefined) dictIds.add(Number(row.gv));
  const dict = await table.dictLookup(dictIds);
  // Running values per group, carried forward over buckets without a change.
  const current = new Map<string, { key: unknown; n: number; s: number[]; c: number[] }>();
  let rowIndex = 0;
  for (let i = 0; i < ends.length; i++) {
    while (rowIndex < rows.length && Number(rows[rowIndex].i) === i) {
      const row = rows[rowIndex++];
      const key = row.gn !== null && row.gn !== undefined ? Number(row.gn) : row.gv === null || row.gv === undefined ? null : JSON.parse(dict.get(Number(row.gv))!);
      const id = groupKeyOf(key);
      current.set(id, {
        key,
        n: Number(row.n),
        s: totals.map((_, t) => Number(row[`s${t}`] ?? 0)),
        c: totals.map((_, t) => Number(row[`c${t}`] ?? 0)),
      });
    }
    for (const [id, state] of current) {
      if (state.n <= 0) continue;
      perBucket[i].set(id, {
        key: state.key,
        count: state.n,
        accumulators: totals.map((_, t) => ({ sum: state.s[t], min: null, max: null, n: state.c[t] })),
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
  /** Whether the span directly follows another span of the field (a change, not a first set). */
  previous: HistorySpan | null;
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
      `SELECT doc.doc_id, b.f, b.valid_from, b.valid_to, b.v, b.num, b.author,
              a.valid_from AS p_from, a.v AS p_v, a.num AS p_num, a.author AS p_author
         FROM ${t.field} b
         JOIN ${t.doc} doc ON doc.n = b.d
         LEFT JOIN ${t.field} a ON a.d = b.d AND a.f = b.f AND a.valid_to = b.valid_from
        WHERE b.f IN (${fieldIds.map(() => "?").join(", ")}) AND b.valid_from < ? AND (b.valid_to IS NULL OR b.valid_to > ?)`,
      [...fieldIds, hi, lo],
    );
    const ids = new Set<number>();
    for (const row of rows) for (const column of ["v", "p_v", "author", "p_author"]) if (row[column] !== null && row[column] !== undefined) ids.add(Number(row[column]));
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
          row.p_from === null || row.p_from === undefined
            ? null
            : { field, from: Number(row.p_from), to: Number(row.valid_from), value: sql.decode(row.p_num, row.p_v, dict), author: author(row.p_author) },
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
function percentile(sorted: number[], num: number, den: number): number {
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
    // Count, sum, extremes and the two percentiles per value in one statement.
    const rows = await sql.table.executor.all(
      `WITH s AS (
         SELECT v, num, d, MIN(COALESCE(valid_to, ?), ?) - MAX(valid_from, ?) AS ms
           FROM ${sql.table.tables.field} WHERE f = ? AND valid_from < ? AND (valid_to IS NULL OR valid_to > ?)),
       p AS (
         SELECT v, num, d, ms, ROW_NUMBER() OVER (PARTITION BY v, num ORDER BY ms) AS rn, COUNT(*) OVER (PARTITION BY v, num) AS cnt
           FROM s WHERE ms > 0)
       SELECT v, num, COUNT(*) AS count, COUNT(DISTINCT d) AS docs, SUM(ms) AS total, MIN(ms) AS mn, MAX(ms) AS mx,
              MAX(CASE WHEN rn = MAX(1, (cnt + 1) / 2) THEN ms END) AS p50,
              MAX(CASE WHEN rn = MAX(1, (9 * cnt + 9) / 10) THEN ms END) AS p90
         FROM p GROUP BY v, num`,
      [b, b, a, sql.n * FIELD_ID_STRIDE + field, b, a],
    );
    const key = await decodeKeys(sql.table, rows, [["num", "v"]]);
    const values = rows
      .map((row) => ({
        value: key(row, 0),
        count: Number(row.count),
        docs: Number(row.docs),
        totalMs: Number(row.total),
        avgMs: Number(row.total) / Number(row.count),
        minMs: Number(row.mn),
        maxMs: Number(row.mx),
        medianMs: Number(row.p50),
        p90Ms: Number(row.p90),
      }))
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
      return {
        value: group.value,
        count: sorted.length,
        docs: group.docs.size,
        totalMs: total,
        avgMs: total / sorted.length,
        minMs: sorted[0],
        maxMs: sorted[sorted.length - 1],
        medianMs: percentile(sorted, 1, 2),
        p90Ms: percentile(sorted, 9, 10),
      };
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
      `SELECT p.num AS pn, p.v AS pv, p.valid_from IS NOT NULL AS has_prev, s.num AS sn, s.v AS sv,
              COUNT(*) AS count, SUM(s.valid_from - p.valid_from) AS after, COUNT(p.valid_from) AS after_count
         FROM ${t.field} s
         LEFT JOIN ${t.field} p ON p.d = s.d AND p.f = s.f AND p.valid_to = s.valid_from
        WHERE s.f = ? AND s.valid_from >= ? AND s.valid_from < ?
        GROUP BY p.num, p.v, has_prev, s.num, s.v`,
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

export async function changeStats(
  source: HistoryQuerySource,
  request: MindooChangeStatsRequest,
  options: HistoryQueryOptions = {},
): Promise<{ stats: MindooChangeStat[]; coverage: HistoryCoverage }> {
  const [a, b] = range(request.range, "changeStats");
  if (request.groupBy !== "_author" && request.groupBy !== "docId" && request.groupBy !== "field") {
    throw new MindooQueryError('changeStats groups by "_author", "docId" or "field".');
  }
  const fields = (request.fields ?? source.config.fields).map((field) => fieldIndex(source, field));
  const sql = await fieldSql(source, request.filter, request.idPrefix, options);
  if (sql) {
    const t = sql.table.tables;
    const group = request.groupBy === "_author" ? "s.author" : request.groupBy === "docId" ? "s.d" : "s.f";
    const rows = await sql.table.executor.all(
      `SELECT ${group} AS g, COUNT(*) AS sets,
              SUM(EXISTS (SELECT 1 FROM ${t.field} p WHERE p.d = s.d AND p.f = s.f AND p.valid_to = s.valid_from)) AS changes
         FROM ${t.field} s
        WHERE s.f IN (${fields.map(() => "?").join(", ")}) AND s.valid_from >= ? AND s.valid_from < ?
        GROUP BY ${group}`,
      [...fields.map((f) => sql.n * FIELD_ID_STRIDE + f), a, b],
    );
    let names: (g: unknown) => string;
    if (request.groupBy === "_author") {
      const dict = await sql.table.dictLookup(rows.filter((row) => row.g !== null).map((row) => Number(row.g)));
      names = (g) => (g === null || g === undefined ? "" : (dict.get(Number(g)) ?? "a:").slice(2));
    } else if (request.groupBy === "docId") {
      const ids = new Map<number, string>();
      const numbers = rows.map((row) => Number(row.g));
      for (let i = 0; i < numbers.length; i += 400) {
        const chunk = numbers.slice(i, i + 400);
        for (const doc of await sql.table.executor.all(`SELECT n, doc_id FROM ${t.doc} WHERE n IN (${chunk.map(() => "?").join(", ")})`, chunk)) {
          ids.set(Number(doc.n), String(doc.doc_id));
        }
      }
      names = (g) => ids.get(Number(g)) ?? "";
    } else {
      names = (g) => source.config.fields[Number(g) - sql.n * FIELD_ID_STRIDE];
    }
    let stats = rows
      .map((row) => ({ key: names(row.g), changes: Number(row.changes), sets: Number(row.sets) }))
      .sort((x, y) => y.changes - x.changes || y.sets - x.sets || (x.key < y.key ? -1 : x.key > y.key ? 1 : 0));
    if (request.limit !== undefined) stats = stats.slice(0, Math.max(0, request.limit));
    return { stats, coverage: coverageOf(source, a, b) };
  }
  const spans = (await fieldSpans(source, fields, a - 1, b, request.filter, request.idPrefix, options)).filter(
    (span) => span.from >= a && span.from < b,
  );
  const groups = new Map<string, MindooChangeStat>();
  for (const span of spans) {
    const key =
      request.groupBy === "_author" ? span.author ?? "" : request.groupBy === "docId" ? span.docId : source.config.fields[span.field];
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
// State at a point in time (asOf aggregate and compareAt from the index)
// ---------------------------------------------------------------------------

/** The tracked values of every document at `t` (`from < t <= to`). */
export async function stateAt(source: HistoryQuerySource, t: number, idPrefix?: string | string[]): Promise<Array<{ docId: string; version: HistoryVersion }>> {
  const out: Array<{ docId: string; version: HistoryVersion }> = [];
  if (source.table instanceof SqliteHistoryTable) {
    const table = source.table;
    await table.init();
    const info = await table.keyInfo(source.historyKey);
    if (!info) return out;
    const prefixes = normalizeDocIdPrefixes(idPrefix);
    const rows = await table.executor.all(
      `SELECT doc.doc_id, v.* FROM ${table.versionTable(info.n)} v JOIN ${table.tables.doc} doc ON doc.n = v.d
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
          author: row.author === null ? null : (dict.get(Number(row.author)) ?? "a:").slice(2),
          values: columns.map(([n, v]) => table.decode(row[n], row[v], dict)),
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
