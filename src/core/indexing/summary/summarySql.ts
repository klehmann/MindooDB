import type { SqliteValue } from "../../appendonlystores/sqlite/SqliteDriver";
import type { MindooDBAppExpression } from "../../expressions/types";
import { compareOrdered, expressionToNumber } from "../../expressions/evaluateExpression";
import { collationKey, type CollationName } from "../../collation/collationKey";
import { summarySortKey } from "./summarySortKey";
import { summaryIndexColumn, summaryValueColumn } from "../../cache/SummaryTable";
import { isIndexableSummaryField, summaryFieldPathLiteral } from "./types";

/**
 * Compiles query filters and sort orders to SQL over the summary rows of a
 * SqliteSummaryTable (columns `doc_id`, `doc_key`, `last_modified`, `fields`
 * as JSON, `sort_keys` as JSON).
 *
 * A compiled filter is never stricter than the JavaScript evaluator: every
 * row the evaluator accepts also matches the SQL condition. When the SQL
 * condition is not exactly the evaluator's (`exact: false`), the caller
 * evaluates the filter again on the rows SQL returns. Parts the compiler does
 * not understand compile to "true".
 */

export interface CompiledSqlCondition {
  /** SQL expression that is 0 or 1 for every row (NULL only when `nullable`, meaning false). */
  sql: string;
  /** `sql` can be NULL (for false): wrap it (see strict) before negating or combining with OR. */
  nullable?: boolean;
  params: SqliteValue[];
  /** The condition matches exactly the rows the evaluator accepts. */
  exact: boolean;
  /**
   * Sort fields the condition pins to one sort key (an `eq` that every
   * matching row must meet), which an index can look up.
   */
  pinned?: string[];
}

export interface SummarySqlContext {
  /**
   * Whether a field path reads exactly the row's `fields[path]` (a top-level
   * key; no configured include path below it builds a nested object there).
   */
  isPlainField(path: string): boolean;
  /** Whether the rows carry a sort key for `field` (see SummaryTableWrite.sortFields). */
  isSortField(field: string): boolean;
  /** Collation of the stored sort keys. */
  collation: CollationName;
  /** The rows are joined with full-text matches: `{ special: "textScore" }` sorts by `fts_score`. */
  textScore?: boolean;
}

const TRUE: CompiledSqlCondition = { sql: "1", params: [], exact: false };

/** SQL string literal of the JSON path of a top-level key (quotes included), e.g. `'$."status"'`. */
function jsonPath(key: string): string {
  return summaryFieldPathLiteral(key);
}

/**
 * Keys the compiler can address with a JSON path literal (see
 * isIndexableSummaryField). Keys inherited from Object.prototype resolve to
 * functions in the evaluator (`"toString" in {}`), never to a missing value,
 * so they are left to it as well.
 */
function isAddressableKey(key: string): boolean {
  return isIndexableSummaryField(key);
}

type Operand =
  | { kind: "literal"; value: unknown }
  | { kind: "field"; key: string }
  | { kind: "lastModified" }
  | { kind: "docId" };

function operand(expression: MindooDBAppExpression, context: SummarySqlContext): Operand | null {
  switch (expression.kind) {
    case "literal":
      return { kind: "literal", value: expression.value };
    case "field":
      if (expression.path === "_lastModified") return { kind: "lastModified" };
      return isAddressableKey(expression.path) && context.isPlainField(expression.path)
        ? { kind: "field", key: expression.path }
        : null;
    case "operation":
      return expression.op === "docId" && expression.args.length === 0 ? { kind: "docId" } : null;
    default:
      return null;
  }
}

/** SQL for `value === literal` (`null` when the literal type is not supported). */
function equalsLiteral(target: Operand, literal: unknown, context: SummarySqlContext): CompiledSqlCondition | null {
  if (target.kind === "field" && typeof literal === "string" && !/^[\[{]/.test(literal)) {
    // json_extract yields TEXT only for JSON strings (numbers and booleans
    // are numbers, arrays and objects JSON text starting with [ or {), so
    // comparing it with the text is exact, and an index on it finds and
    // counts the rows without reading them.
    return {
      sql: `${summaryValueColumn(target.key)} = ?`,
      params: [literal],
      exact: true,
      // NULL for a missing field: an index can only use the bare comparison.
      nullable: true,
      ...(context.isSortField(target.key) ? { pinned: [target.key] } : {}),
    };
  }
  return equalsLiteralByValue(target, literal);
}

function equalsLiteralByValue(target: Operand, literal: unknown): CompiledSqlCondition | null {
  if (target.kind === "docId") {
    return typeof literal === "string" ? { sql: "doc_id = ?", params: [literal], exact: true } : { sql: "0", params: [], exact: true };
  }
  if (target.kind === "lastModified") {
    return typeof literal === "number" && Number.isFinite(literal)
      ? { sql: "last_modified = ?", params: [literal], exact: true }
      : { sql: "0", params: [], exact: true };
  }
  if (target.kind !== "field") return null;
  const path = jsonPath(target.key);
  if (typeof literal === "string") {
    return {
      sql: `IFNULL(json_type(fields, ${path}) = 'text' AND json_extract(fields, ${path}) = ?, 0)`,
      params: [literal],
      exact: true,
    };
  }
  if (typeof literal === "number") {
    if (!Number.isFinite(literal)) return { sql: "0", params: [], exact: true };
    return {
      sql: `IFNULL(json_type(fields, ${path}) IN ('integer', 'real') AND json_extract(fields, ${path}) = ?, 0)`,
      params: [literal],
      exact: true,
    };
  }
  if (typeof literal === "boolean") {
    return { sql: `IFNULL(json_type(fields, ${path}) = '${literal ? "true" : "false"}', 0)`, params: [], exact: true };
  }
  if (literal === null) {
    return { sql: `IFNULL(json_type(fields, ${path}) = 'null', 0)`, params: [], exact: true };
  }
  return null;
}

/** Whether every character sorts the same in UTF-16 (JavaScript) and UTF-8 (SQLite) order. */
function isBmpBelowSurrogates(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) >= 0xd800) return false;
  }
  return true;
}

type OrderOp = "gt" | "gte" | "lt" | "lte";

const SQL_ORDER_OP: Record<OrderOp, string> = { gt: ">", gte: ">=", lt: "<", lte: "<=" };

function mirror(op: OrderOp): OrderOp {
  return op === "gt" ? "lt" : op === "lt" ? "gt" : op === "gte" ? "lte" : "gte";
}

function holds(op: OrderOp, comparison: number): boolean {
  return op === "gt" ? comparison > 0 : op === "gte" ? comparison >= 0 : op === "lt" ? comparison < 0 : comparison <= 0;
}

/**
 * SQL for `compareOrdered(value, literal) <op> 0`. Rows whose outcome
 * depends on JavaScript string formatting (reals compared as text, arrays,
 * objects) stay in the result (inexact).
 */
function compareLiteral(target: Operand, op: OrderOp, literal: unknown): CompiledSqlCondition | null {
  const sqlOp = SQL_ORDER_OP[op];
  const constant = (value: unknown) => (holds(op, compareOrdered(value, literal)) ? "1" : "0");
  if (literal instanceof Date || (literal !== null && typeof literal === "object")) return null;

  if (typeof literal === "number") {
    if (!Number.isFinite(literal)) return null;
    if (target.kind === "lastModified") {
      return { sql: `last_modified ${sqlOp} ?`, params: [literal], exact: true };
    }
    if (target.kind !== "field") return null;
    const path = jsonPath(target.key);
    // Numbers compare numerically; empty values and booleans as text
    // (constant per value); strings may be numeric: decided in JavaScript.
    return {
      sql:
        `CASE json_type(fields, ${path}) ` +
        `WHEN 'integer' THEN json_extract(fields, ${path}) ${sqlOp} ? ` +
        `WHEN 'real' THEN json_extract(fields, ${path}) ${sqlOp} ? ` +
        `WHEN 'null' THEN ${constant(null)} ` +
        `WHEN 'true' THEN ${constant(true)} ` +
        `WHEN 'false' THEN ${constant(false)} ` +
        `WHEN 'text' THEN 1 ` +
        `WHEN 'array' THEN 1 WHEN 'object' THEN 1 ` +
        `ELSE ${constant(undefined)} END`,
      params: [literal, literal],
      exact: false,
    };
  }

  if (typeof literal === "string") {
    if (expressionToNumber(literal) !== null || !isBmpBelowSurrogates(literal)) {
      // A numeric literal compares numbers numerically and everything else
      // as text: leave it to JavaScript.
      return null;
    }
    if (target.kind === "docId") {
      return { sql: `doc_id ${sqlOp} ?`, params: [literal], exact: true };
    }
    if (target.kind !== "field") return null;
    const path = jsonPath(target.key);
    // Text compares by code unit in JavaScript and by UTF-8 byte in SQLite:
    // the same order as long as one side has no character from U+D800 up.
    return {
      sql:
        `CASE json_type(fields, ${path}) ` +
        `WHEN 'text' THEN json_extract(fields, ${path}) ${sqlOp} ? ` +
        `WHEN 'integer' THEN 1 WHEN 'real' THEN 1 ` +
        `WHEN 'null' THEN ${constant(null)} ` +
        `WHEN 'true' THEN ${constant(true)} ` +
        `WHEN 'false' THEN ${constant(false)} ` +
        `WHEN 'array' THEN 1 WHEN 'object' THEN 1 ` +
        `ELSE ${constant(undefined)} END`,
      params: [literal],
      exact: false,
    };
  }
  return null;
}

/** SQL for `exists(value)` (not null, undefined or ""). */
function existsCondition(target: Operand): CompiledSqlCondition | null {
  if (target.kind === "docId" || target.kind === "lastModified") return { sql: "1", params: [], exact: true };
  if (target.kind !== "field") return null;
  const path = jsonPath(target.key);
  return {
    sql: `IFNULL(json_type(fields, ${path}) NOT IN ('null') AND NOT (json_type(fields, ${path}) = 'text' AND json_extract(fields, ${path}) = ''), 0)`,
    params: [],
    exact: true,
  };
}

/** The condition's SQL, never NULL. */
function strict(condition: CompiledSqlCondition): string {
  return condition.nullable ? `IFNULL((${condition.sql}), 0)` : condition.sql;
}

function negate(condition: CompiledSqlCondition): CompiledSqlCondition {
  if (!condition.exact) return TRUE;
  return { sql: `NOT (${strict(condition)})`, params: condition.params, exact: true };
}

function withoutPins(condition: CompiledSqlCondition): CompiledSqlCondition {
  return condition.pinned
    ? { sql: condition.sql, params: condition.params, exact: condition.exact, ...(condition.nullable ? { nullable: true } : {}) }
    : condition;
}

/**
 * Compile a filter expression to an SQL condition that matches at least the
 * rows the evaluator accepts.
 */
export function compileSummaryFilter(
  expression: MindooDBAppExpression,
  context: SummarySqlContext,
): CompiledSqlCondition {
  if (expression.kind === "literal") {
    // Constant filters: compareOrdered/expressionToBoolean semantics are not
    // needed here, only "everything" or "nothing" for booleans.
    if (expression.value === true) return { sql: "1", params: [], exact: true };
    if (expression.value === false) return { sql: "0", params: [], exact: true };
    return TRUE;
  }
  if (expression.kind !== "operation") return TRUE;
  const args = expression.args;
  switch (expression.op) {
    case "and": {
      const parts = args.map((arg) => compileSummaryFilter(arg, context));
      const useful = parts.filter((part) => part.sql !== "1" || part.exact);
      if (useful.length === 0) return parts.length === 0 ? { sql: "1", params: [], exact: true } : TRUE;
      const pinned = useful.flatMap((part) => part.pinned ?? []);
      return {
        // Top-level terms joined with AND, so SQLite sees the index terms.
        sql: useful.map((part) => (part.pinned ? part.sql : `(${part.sql})`)).join(" AND "),
        params: useful.flatMap((part) => part.params),
        exact: parts.every((part) => part.exact),
        ...(useful.some((part) => part.nullable) ? { nullable: true } : {}),
        ...(pinned.length > 0 ? { pinned } : {}),
      };
    }
    case "or": {
      if (args.length === 0) return { sql: "0", params: [], exact: true };
      const parts = args.map((arg) => compileSummaryFilter(arg, context));
      if (parts.some((part) => part.sql === "1")) return parts.every((part) => part.exact) ? { sql: "1", params: [], exact: true } : TRUE;
      return {
        // (no pins: a row may match another alternative)
        sql: parts.map((part) => `(${strict(part)})`).join(" OR "),
        params: parts.flatMap((part) => part.params),
        exact: parts.every((part) => part.exact),
      };
    }
    case "not":
      return args.length === 1 ? negate(withoutPins(compileSummaryFilter(args[0], context))) : TRUE;
    case "eq":
    case "neq": {
      if (args.length !== 2) return TRUE;
      const left = operand(args[0], context);
      const right = operand(args[1], context);
      if (!left || !right) return TRUE;
      let condition: CompiledSqlCondition | null = null;
      if (left.kind === "literal" && right.kind !== "literal") condition = equalsLiteral(right, left.value, context);
      else if (right.kind === "literal" && left.kind !== "literal") condition = equalsLiteral(left, right.value, context);
      if (!condition) return TRUE;
      return expression.op === "eq" ? condition : negate(withoutPins(condition));
    }
    case "gt":
    case "gte":
    case "lt":
    case "lte": {
      if (args.length !== 2) return TRUE;
      const left = operand(args[0], context);
      const right = operand(args[1], context);
      if (!left || !right) return TRUE;
      let condition: CompiledSqlCondition | null = null;
      if (right.kind === "literal" && left.kind !== "literal") {
        condition = compareLiteral(left, expression.op, right.value);
      } else if (left.kind === "literal" && right.kind !== "literal") {
        // literal <op> value  ⇔  value <mirrored op> literal (compareOrdered is antisymmetric)
        condition = compareLiteral(right, mirror(expression.op), left.value);
      }
      return condition ?? TRUE;
    }
    case "exists":
    case "notExists": {
      if (args.length !== 1) return TRUE;
      const target = operand(args[0], context);
      if (!target || target.kind === "literal") return TRUE;
      const condition = existsCondition(target);
      if (!condition) return TRUE;
      return expression.op === "exists" ? condition : negate(condition);
    }
    default:
      return TRUE;
  }
}

/** SQL condition for documents with one of the (normalized) id prefixes (see matchesDocIdPrefix). */
export function compileIdPrefixes(prefixes: readonly string[]): CompiledSqlCondition {
  const parts: string[] = [];
  const params: SqliteValue[] = [];
  for (const prefix of prefixes) {
    // `prefix` itself, or anything starting with `prefix_`: in binary order
    // exactly the ids in [prefix_, prefix`) ("`" follows "_").
    parts.push("(doc_id = ? OR (doc_id >= ? AND doc_id < ?))");
    params.push(prefix, `${prefix}_`, `${prefix}\``);
  }
  return { sql: parts.join(" OR "), params, exact: true };
}

/**
 * Conditions that find the rows whose field `key` holds one of `values`,
 * or a list containing one (an include's join, see executeQueryInclude):
 * the first looks the values up (an index on the field's value answers
 * it), the second finds lists. Rows may match more than the join (true for
 * 1); the caller checks them. `null` when a value has no SQL form.
 */
export function compileJoinKeyConditions(key: string, values: readonly unknown[]): CompiledSqlCondition[] | null {
  if (!isAddressableKey(key)) return null;
  const params: SqliteValue[] = [];
  for (const value of values) {
    if (typeof value === "string") params.push(value);
    else if (typeof value === "number" && Number.isFinite(value)) params.push(value);
    else if (typeof value === "boolean") params.push(value ? 1 : 0);
    else return null;
  }
  if (params.length === 0) return [{ sql: "0", params: [], exact: true }];
  const path = jsonPath(key);
  const list = params.map(() => "?").join(", ");
  return [
    { sql: `${summaryValueColumn(key)} IN (${list})`, params, exact: false },
    {
      sql: `json_type(fields, ${path}) = 'array' AND EXISTS (SELECT 1 FROM json_each(fields, ${path}) WHERE value IN (${list}))`,
      params,
      exact: false,
    },
  ];
}

/**
 * SQL pieces of an aggregation over the row table: per group field a
 * `json_each` source yielding every value (a list's elements, else the
 * value; booleans and objects kept as JSON), and per total its expression.
 * `null` when a field cannot be addressed (nested paths).
 */
export function compileAggregateFields(
  groupBy: readonly string[],
  totals: ReadonlyArray<{ op: string; field: string }>,
): { sources: string[]; totals: string[] } | null {
  if (!groupBy.every(isAddressableKey) || !totals.every((total) => isAddressableKey(total.field))) return null;
  const sources = groupBy.map((key) => {
    const p = jsonPath(key);
    return (
      `json_each(CASE json_type(fields, ${p}) ` +
      `WHEN 'array' THEN json_extract(fields, ${p}) ` +
      `WHEN 'true' THEN '[true]' WHEN 'false' THEN '[false]' ` +
      `WHEN 'object' THEN json_array(json(json_extract(fields, ${p}))) ` +
      `ELSE json_array(json_extract(fields, ${p})) END)`
    );
  });
  const expressions = totals.map(({ op, field }) => {
    const p = jsonPath(field);
    return op === "count"
      ? `CASE WHEN json_type(fields, ${p}) IS NULL OR json_type(fields, ${p}) = 'null' OR (json_type(fields, ${p}) = 'text' AND json_extract(fields, ${p}) = '') THEN NULL ELSE 1 END`
      : `CASE WHEN json_type(fields, ${p}) IN ('integer', 'real') THEN json_extract(fields, ${p}) END`;
  });
  return { sources, totals: expressions };
}

/** A sort key the SQL order can follow: a plain field, `_lastModified` or `_textScore` (see SummarySqlContext.textScore). */
export interface SqlSortKey {
  key: string;
  descending: boolean;
}

/** SQL expression of a row's sort key for `key` (the index expression). */
function sortKeyColumn(key: string): string {
  return key === TEXT_SCORE_KEY ? "fts_score" : summaryIndexColumn(key);
}

/** Sort key of the full-text score (a key no field can have: fields do not start with "\u0000"). */
const TEXT_SCORE_KEY = "\u0000textScore";

/**
 * The SQL sort keys of a query's `sortBy`, or `null` when an order cannot be
 * expressed in SQL (expressions, text score, nested paths).
 */
export function toSqlSortKeys(
  sortBy: ReadonlyArray<{ field?: string; expression?: unknown; special?: string; direction?: string }>,
  context: SummarySqlContext,
): SqlSortKey[] | null {
  const keys: SqlSortKey[] = [];
  for (const sortKey of sortBy) {
    if (sortKey.special === "textScore" && context.textScore && !sortKey.expression) {
      keys.push({ key: TEXT_SCORE_KEY, descending: sortKey.direction === "descending" });
      continue;
    }
    if (sortKey.expression || sortKey.special || !sortKey.field || !isAddressableKey(sortKey.field)) return null;
    if (sortKey.field !== "_lastModified" && (!context.isPlainField(sortKey.field) || !context.isSortField(sortKey.field))) {
      return null;
    }
    keys.push({ key: sortKey.field, descending: sortKey.direction === "descending" });
  }
  return keys;
}

/** `ORDER BY` terms: the sort keys, then the document id like compareCandidates. */
export function compileOrderBy(keys: SqlSortKey[]): string {
  return [...keys.map((key) => `${sortKeyColumn(key.key)} ${key.descending ? "DESC" : "ASC"}`), "doc_key ASC", "doc_id ASC"].join(", ");
}

/**
 * Condition for the rows after a keyset cursor position in the order of
 * {@link compileOrderBy}. `null` when a cursor value has no sort key.
 */
export function compileAfter(
  keys: SqlSortKey[],
  position: { sortValues: unknown[]; docId: string },
  collation: CollationName,
  /** Further tie-breakers after the document id (ascending), e.g. the source of a query across databases. */
  tail: Array<{ column: string; value: SqliteValue }> = [],
): CompiledSqlCondition | null {
  const anchors: SqliteValue[] = [];
  for (let i = 0; i < keys.length; i++) {
    const value = position.sortValues[i];
    if (keys[i].key === "_lastModified" || keys[i].key === TEXT_SCORE_KEY) {
      // The column holds the number itself.
      if (typeof value !== "number" || !Number.isFinite(value)) return null;
      anchors.push(value);
      continue;
    }
    const anchor = summarySortKey(value, collation);
    if (anchor === null) return null;
    anchors.push(anchor);
  }
  const terms: Array<{ column: string; descending: boolean; value: SqliteValue }> = keys.map((key, i) => ({
    column: sortKeyColumn(key.key),
    descending: key.descending,
    value: anchors[i],
  }));
  terms.push({ column: "doc_key", descending: false, value: collationKey(position.docId, collation, 3) });
  terms.push({ column: "doc_id", descending: false, value: position.docId });
  for (const term of tail) terms.push({ column: term.column, descending: false, value: term.value });

  const alternatives: string[] = [];
  const params: SqliteValue[] = [];
  for (let i = 0; i < terms.length; i++) {
    const conditions: string[] = [];
    for (let j = 0; j < i; j++) {
      conditions.push(`${terms[j].column} = ?`);
      params.push(terms[j].value);
    }
    conditions.push(`${terms[i].column} ${terms[i].descending ? "<" : ">"} ?`);
    params.push(terms[i].value);
    alternatives.push(`(${conditions.join(" AND ")})`);
  }
  return { sql: alternatives.join(" OR "), params, exact: true };
}
