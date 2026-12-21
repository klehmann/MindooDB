import { getSummaryFieldValue } from "../indexing/summary/extractSummaryFields";
import { accumulate, emptyAccumulators, finish, totalInput, validateTotals } from "./executeAggregate";
import {
  MindooQueryError,
  type MindooAggregateTotal,
  type MindooQuery,
  type MindooQueryCoverage,
  type MindooQueryRow,
  type MindooTimePoint,
  type TimeBasis,
  type TimeRounding,
} from "./types";

/**
 * Compare the matching documents at two points in time (`db.compareAt()`,
 * see docs/timetravel.md): which documents were added, which were removed,
 * and which changed in the compared fields.
 */
export interface MindooCompareAtRequest {
  /** The earlier point in time. */
  from: MindooTimePoint;
  /** The later point in time. Omit for the live state (now). */
  to?: MindooTimePoint;
  /**
   * Which documents count, as in {@link MindooQuery.filter}. Evaluated at
   * each point in time on its own: a deal that left the filter (its
   * `type` changed, or it no longer matches `stage = "open"`) is reported
   * as removed.
   */
  filter?: MindooQuery["filter"];
  /** Id-prefix restriction, as in {@link MindooQuery.idPrefix}. */
  idPrefix?: string | string[];
  /**
   * The summary fields to compare and to return in `before`/`after`.
   * Defaults to all summary fields.
   */
  fields?: string[];
  /**
   * Clock for both points in time. Default: the clock of the database's
   * history index when one is enabled, else `"author"`.
   */
  timeBasis?: TimeBasis;
  /** Round `from` and `to` down (see {@link TimeRounding}). */
  roundTo?: TimeRounding;
  /**
   * Named totals over all matching documents at each point in time, as in
   * `db.aggregate()` (e.g. `{ amount: { op: "sum", field: "amount" } }`).
   */
  totals?: Record<string, MindooAggregateTotal>;
}

/** A document that matched at both points in time with different field values. */
export interface MindooCompareAtChange {
  docId: string;
  /** The compared fields at `from`. */
  before: Record<string, unknown>;
  /** The compared fields at `to`. */
  after: Record<string, unknown>;
  /** The compared fields whose value differs, in field order. */
  changedFields: string[];
}

export interface MindooCompareAtResult {
  /** `from` in epoch milliseconds. */
  from: number;
  /** `to` in epoch milliseconds; `null` for the live state. */
  to: number | null;
  /** Matching at `to`, not at `from` (created, undeleted or newly matching). */
  added: MindooQueryRow[];
  /** Matching at `from`, not at `to` (deleted or no longer matching). */
  removed: MindooQueryRow[];
  /** Matching at both with different compared fields. Ordered by `docId`. */
  changed: MindooCompareAtChange[];
  /** Number of documents that match at both with equal compared fields. */
  unchanged: number;
  /** The requested totals at both points in time. */
  totals?: Record<string, { before: number | null; after: number | null }>;
  /** The lower coverage of the two summaries that answered (see `MindooQueryCoverage`). */
  coverage: MindooQueryCoverage;
}

/** Epoch milliseconds of a time point; throws for an invalid one. */
export function normalizeTimePoint(value: MindooTimePoint, label: string): number {
  const timestamp =
    value instanceof Date ? value.getTime() : typeof value === "number" ? value : Date.parse(value);
  if (!Number.isFinite(timestamp)) {
    throw new MindooQueryError(`Invalid ${label}: ${String(value)}`);
  }
  return timestamp;
}

const ROUNDING_MS: Record<TimeRounding, number> = { minute: 60_000, hour: 3_600_000, day: 86_400_000 };

/** `t` rounded down to its UTC minute, hour or day (unchanged without `roundTo`). */
export function roundTimePoint(t: number, roundTo: TimeRounding | undefined): number {
  if (roundTo === undefined || roundTo === null) return t;
  const unit = ROUNDING_MS[roundTo];
  if (!unit) throw new MindooQueryError(`Invalid roundTo "${String(roundTo)}": use "minute", "hour" or "day".`);
  return Math.floor(t / unit) * unit;
}

/** Validated time basis (default `"author"`). */
export function normalizeTimeBasis(value: unknown): TimeBasis {
  if (value === undefined || value === null) return "author";
  if (value === "author" || value === "trusted") return value;
  throw new MindooQueryError(`Invalid timeBasis "${String(value)}": use "author" or "trusted".`);
}

/** Canonical JSON (sorted object keys), for value equality. */
export function canonicalJson(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`)
    .join(",")}}`;
}

function pickFields(fields: Record<string, unknown>, paths: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const path of paths) {
    const value = getSummaryFieldValue(fields, path);
    if (value !== undefined) out[path] = value;
  }
  return out;
}

const COVERAGE_RANK: Record<string, number> = { "full-scan": 3, full: 2, rebuilding: 1 };

function lowerCoverage(a: MindooQueryCoverage, b: MindooQueryCoverage): MindooQueryCoverage {
  return (COVERAGE_RANK[a] ?? 0) <= (COVERAGE_RANK[b] ?? 0) ? a : b;
}

/**
 * The diff of two query results (rows of the same query at `from` and
 * `to`). `fields` lists the compared fields; without it every field of
 * either row is compared.
 */
export function diffQueryResults(
  before: { rows: MindooQueryRow[]; coverage: MindooQueryCoverage },
  after: { rows: MindooQueryRow[]; coverage: MindooQueryCoverage },
  request: { fields?: string[]; totals?: Record<string, MindooAggregateTotal> },
  range: { from: number; to: number | null },
): MindooCompareAtResult {
  const totals = validateTotals(request.totals);
  const beforeById = new Map(before.rows.map((row) => [row.docId, row]));
  const afterById = new Map(after.rows.map((row) => [row.docId, row]));
  const added: MindooQueryRow[] = [];
  const removed: MindooQueryRow[] = [];
  const changed: MindooCompareAtChange[] = [];
  let unchanged = 0;
  for (const row of after.rows) {
    if (!beforeById.has(row.docId)) added.push(row);
  }
  for (const row of before.rows) {
    const later = afterById.get(row.docId);
    if (!later) {
      removed.push(row);
      continue;
    }
    const fields =
      request.fields ?? [...new Set([...Object.keys(row.fields), ...Object.keys(later.fields)])].sort();
    const changedFields = fields.filter(
      (field) =>
        canonicalJson(getSummaryFieldValue(row.fields, field)) !==
        canonicalJson(getSummaryFieldValue(later.fields, field)),
    );
    if (changedFields.length === 0) {
      unchanged++;
      continue;
    }
    changed.push({
      docId: row.docId,
      before: request.fields ? pickFields(row.fields, request.fields) : row.fields,
      after: request.fields ? pickFields(later.fields, request.fields) : later.fields,
      changedFields,
    });
  }
  const byDocId = (a: { docId: string }, b: { docId: string }) => (a.docId < b.docId ? -1 : a.docId > b.docId ? 1 : 0);
  added.sort(byDocId);
  removed.sort(byDocId);
  changed.sort(byDocId);
  const result: MindooCompareAtResult = {
    from: range.from,
    to: range.to,
    added,
    removed,
    changed,
    unchanged,
    coverage: lowerCoverage(before.coverage, after.coverage),
  };
  if (totals.length > 0) {
    const sum = (rows: MindooQueryRow[]) => {
      const accumulators = emptyAccumulators(totals.length);
      for (const row of rows) {
        totals.forEach(([, total], i) =>
          accumulate(accumulators[i], totalInput(getSummaryFieldValue(row.fields, total.field), total.op)),
        );
      }
      return finish(accumulators, totals);
    };
    const b = sum(before.rows);
    const a = sum(after.rows);
    result.totals = Object.fromEntries(totals.map(([name]) => [name, { before: b[name], after: a[name] }]));
  }
  return result;
}
