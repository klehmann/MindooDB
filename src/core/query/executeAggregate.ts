import type { MindooDB } from "../types";
import type { DocumentSummaryStore } from "../indexing/summary/DocumentSummaryStore";
import { getSummaryFieldValue } from "../indexing/summary/extractSummaryFields";
import { compileAggregateFields, compileIdPrefixes, compileSummaryFilter, type CompiledSqlCondition } from "../indexing/summary/summarySql";
import { compareValues } from "../indexing/virtualviews/types";
import {
  MindooQueryError,
  type MindooAggregateGroup,
  type MindooAggregateRequest,
  type MindooAggregateResult,
  type MindooAggregateTotal,
  type MindooQueryOptions,
} from "./types";
import { checkSummaryQuery, executeQuery, parseQuery } from "./executeQuery";
import { getSummarySqlMinEntries } from "./queryInternals";

const TOTAL_OPS = new Set(["sum", "avg", "min", "max", "count"]);

/** Running numbers of one total in one group. */
export interface Accumulator {
  sum: number;
  min: number | null;
  max: number | null;
  /** Documents with a number (`count`: with a value). */
  n: number;
}

/**
 * Facets and totals per group of the matching documents (see
 * {@link MindooAggregateRequest}), answered from the summary buffer.
 *
 * With the summary in SQLite, a filter that is exact in SQL and top-level
 * fields, SQLite groups, counts and totals in one query (`GROUP BY` over
 * `json_each`, so list values fall into a group per element). Otherwise the
 * matching documents are selected like `db.query()` and grouped here. Both
 * give the same groups.
 */
export async function executeAggregate(
  db: MindooDB,
  summary: DocumentSummaryStore,
  request: MindooAggregateRequest,
  options?: MindooQueryOptions
): Promise<MindooAggregateResult> {
  if (!Array.isArray(request.groupBy) || request.groupBy.length === 0) {
    throw new MindooQueryError("An aggregation needs at least one groupBy field.");
  }
  const totals = validateTotals(request.totals);
  if (options?.allowFullScan) {
    throw new MindooQueryError("Aggregations are answered from the summary buffer: allowFullScan is not supported.");
  }
  const query = parseQuery({ filter: request.filter, text: request.text, idPrefix: request.idPrefix });
  await summary.ensureConfigLoaded?.();
  const idPrefixes = await checkSummaryQuery(summary, query);
  for (const path of [...request.groupBy, ...totals.map(([, total]) => total.field)]) {
    if (!summary.isFieldCovered(path)) {
      throw new MindooQueryError(
        `Field "${path}" is not covered by the summary configuration (check include/exclude in SummaryConfig).`
      );
    }
  }

  const sql = request.text ? null : await aggregateWithSql(summary, request, totals, query.filter ?? null, idPrefixes, options);
  const { groups, total, coverage } = sql ?? (await aggregateInMemory(db, summary, request, totals, options));
  return { groups: orderGroups(groups, request), total, coverage };
}

/** The named totals as entries, each checked for an op and a field. */
export function validateTotals(
  totals: Record<string, MindooAggregateTotal> | undefined,
  label = ""
): Array<[string, MindooAggregateTotal]> {
  const entries = Object.entries(totals ?? {});
  for (const [name, total] of entries) {
    if (!total || !TOTAL_OPS.has(total.op) || typeof total.field !== "string" || total.field.length === 0) {
      throw new MindooQueryError(`${label}Total "${name}" needs an op (sum, avg, min, max or count) and a field.`);
    }
  }
  return entries;
}

/** A fresh accumulator per total. */
export function emptyAccumulators(count: number): Accumulator[] {
  return Array.from({ length: count }, () => ({ sum: 0, min: null, max: null, n: 0 }));
}

/**
 * What a document's value adds to a total: a number for `sum`, `avg`,
 * `min` and `max` (finite numbers only), `1` for `count` when the value is
 * not missing, null or "". `null` when it adds nothing.
 */
export function totalInput(value: unknown, op: MindooAggregateTotal["op"]): number | null {
  if (op === "count") return value === undefined || value === null || value === "" ? null : 1;
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Adds one input (see {@link totalInput}) to an accumulator. */
export function accumulate(a: Accumulator, number: number | null): void {
  if (number === null) return;
  a.sum += number;
  a.n++;
  a.min = a.min === null ? number : Math.min(a.min, number);
  a.max = a.max === null ? number : Math.max(a.max, number);
}

/** Identity of a group key part (1, "1" and true differ). */
function keyPart(value: unknown): string {
  return value === undefined ? "null" : JSON.stringify(value);
}

/** Values a document groups under for a field: a list's distinct elements, else the value. */
function groupValues(value: unknown): unknown[] {
  if (Array.isArray(value)) {
    const seen = new Set<string>();
    const out: unknown[] = [];
    for (const item of value) {
      const normalized = item === undefined ? null : item;
      const id = keyPart(normalized);
      if (!seen.has(id)) {
        seen.add(id);
        out.push(normalized);
      }
    }
    return out;
  }
  return [value === undefined ? null : value];
}

export function finish(accumulators: Accumulator[], totals: Array<[string, MindooAggregateTotal]>): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  totals.forEach(([name, total], i) => {
    const a = accumulators[i];
    switch (total.op) {
      case "count":
        out[name] = a.n;
        break;
      case "sum":
        out[name] = a.n > 0 ? a.sum : null;
        break;
      case "avg":
        out[name] = a.n > 0 ? a.sum / a.n : null;
        break;
      case "min":
        out[name] = a.min;
        break;
      case "max":
        out[name] = a.max;
        break;
    }
  });
  return out;
}

/**
 * Groups rows (their `fields`) like db.aggregate() does in JavaScript, and
 * orders the groups. For callers that select the rows themselves (the
 * history index answering `asOf`).
 */
export function aggregateRows(
  rows: Array<{ fields: Record<string, unknown> }>,
  request: MindooAggregateRequest,
): MindooAggregateGroup[] {
  const totals = validateTotals(request.totals);
  const groups = new Map<string, { key: unknown[]; count: number; accumulators: Accumulator[] }>();
  for (const row of rows) {
    let combinations: unknown[][] = [[]];
    for (const field of request.groupBy) {
      const values = groupValues(getSummaryFieldValue(row.fields, field));
      combinations = combinations.flatMap((prefix) => values.map((value) => [...prefix, value]));
    }
    const numbers = totals.map(([, total]) => totalInput(getSummaryFieldValue(row.fields, total.field), total.op));
    for (const key of combinations) {
      const id = key.map(keyPart).join("\u0000");
      let group = groups.get(id);
      if (!group) {
        group = { key, count: 0, accumulators: emptyAccumulators(totals.length) };
        groups.set(id, group);
      }
      group.count++;
      numbers.forEach((number, i) => accumulate(group!.accumulators[i], number));
    }
  }
  return orderGroups(
    [...groups.values()].map((group) => ({ key: group.key, count: group.count, totals: finish(group.accumulators, totals) })),
    request,
  );
}

/** The matching documents selected like db.query(), grouped here. */
async function aggregateInMemory(
  db: MindooDB,
  summary: DocumentSummaryStore,
  request: MindooAggregateRequest,
  totals: Array<[string, MindooAggregateTotal]>,
  options?: MindooQueryOptions
): Promise<{ groups: MindooAggregateGroup[]; total: number; coverage: MindooAggregateResult["coverage"] }> {
  const result = await executeQuery(db, summary, { filter: request.filter, text: request.text, idPrefix: request.idPrefix }, options);
  const groups = new Map<string, { key: unknown[]; count: number; accumulators: Accumulator[] }>();
  for (const row of result.rows) {
    // Every combination of the fields' values.
    let combinations: unknown[][] = [[]];
    for (const field of request.groupBy) {
      const values = groupValues(getSummaryFieldValue(row.fields, field));
      combinations = combinations.flatMap((prefix) => values.map((value) => [...prefix, value]));
    }
    const numbers = totals.map(([, total]) => totalInput(getSummaryFieldValue(row.fields, total.field), total.op));
    for (const key of combinations) {
      const id = key.map(keyPart).join("\u0000");
      let group = groups.get(id);
      if (!group) {
        group = { key, count: 0, accumulators: emptyAccumulators(totals.length) };
        groups.set(id, group);
      }
      group.count++;
      numbers.forEach((number, i) => accumulate(group!.accumulators[i], number));
    }
  }
  return {
    groups: [...groups.values()].map((group) => ({ key: group.key, count: group.count, totals: finish(group.accumulators, totals) })),
    total: result.total,
    coverage: result.coverage,
  };
}

/** A key part from SQLite (JSON type and value of `json_each`). */
function decodeKeyPart(part: { type: string; value: unknown }): unknown {
  switch (part.type) {
    case "null":
      return null;
    case "true":
      return true;
    case "false":
      return false;
    case "integer":
    case "real":
      return Number(part.value);
    case "object":
    case "array":
      return JSON.parse(String(part.value));
    default:
      return part.value;
  }
}

/** The aggregation in one SQL query, or `null` when SQL cannot answer it exactly. */
async function aggregateWithSql(
  summary: DocumentSummaryStore,
  request: MindooAggregateRequest,
  totals: Array<[string, MindooAggregateTotal]>,
  filter: ReturnType<typeof parseQuery>["filter"] | null,
  idPrefixes: string[] | undefined,
  options?: MindooQueryOptions
): Promise<{ groups: MindooAggregateGroup[]; total: number; coverage: MindooAggregateResult["coverage"] } | null> {
  if (typeof summary.syncTable !== "function") return null;
  await summary.update(options);
  if (summary.getSize() < getSummarySqlMinEntries()) return null;
  const config = summary.getConfig();
  const isPlainField = (path: string) => !config.include.some((included) => included.startsWith(`${path}.`));
  if (![...request.groupBy, ...totals.map(([, total]) => total.field)].every(isPlainField)) return null;
  const fields = compileAggregateFields(request.groupBy, totals.map(([, total]) => total));
  if (!fields) return null;
  const table = await summary.syncTable();
  if (!table || typeof table.aggregate !== "function") return null;
  const conditions: CompiledSqlCondition[] = [];
  if (idPrefixes) conditions.push(compileIdPrefixes(idPrefixes));
  if (filter) {
    const sortFields = new Set(summary.getSortFields());
    const compiled = compileSummaryFilter(filter, {
      isPlainField,
      isSortField: (field: string) => sortFields.has(field),
      collation: table.collation,
    });
    if (!compiled.exact) return null;
    conditions.push(compiled);
  }
  const where = conditions.length > 0 ? conditions.map((c) => `(${c.sql})`).join(" AND ") : null;
  const params = conditions.flatMap((c) => c.params);
  const key = summary.getCachePrefix();
  const rows = await table.aggregate(key, { where, params, sources: fields.sources, totals: fields.totals });
  const total = await table.count(key, { where, params, orderBy: null });
  const groups = rows.map((row) => ({
    key: row.key.map(decodeKeyPart),
    count: row.count,
    totals: finish(
      row.totals.map((t) => ({ sum: t.sum ?? 0, min: t.min, max: t.max, n: t.n })),
      totals
    ),
  }));
  return { groups, total, coverage: summary.getCoverage() };
}

export function orderGroups(groups: MindooAggregateGroup[], request: MindooAggregateRequest): MindooAggregateGroup[] {
  const descending = request.direction === "descending";
  const byKey = (a: MindooAggregateGroup, b: MindooAggregateGroup) => {
    for (let i = 0; i < a.key.length; i++) {
      const result = compareValues(a.key[i], b.key[i], false);
      if (result !== 0) return result;
      // compareValues can call different values equal (1 and "1"): keep a total order.
      const ids = [keyPart(a.key[i]), keyPart(b.key[i])];
      if (ids[0] !== ids[1]) return ids[0] < ids[1] ? -1 : 1;
    }
    return 0;
  };
  const sorted = groups.slice().sort((a, b) => {
    const result = request.orderBy === "count" ? a.count - b.count || 0 : byKey(a, b);
    if (result !== 0) return descending ? -result : result;
    return byKey(a, b);
  });
  return request.limit === undefined ? sorted : sorted.slice(0, Math.max(0, request.limit));
}
