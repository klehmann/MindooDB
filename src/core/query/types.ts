import type { MindooDBAppBooleanExpression, MindooDBAppExpression } from "../expressions/types";
import type { SummaryCoverage } from "../indexing/summary/types";
import type { VirtualViewUpdateOptions } from "../indexing/virtualviews/IVirtualViewDataProvider";
import type { MindooDB } from "../types";

/**
 * Which clock decides whether a store entry lies before a time-travel
 * cutoff (see docs/timetravel.md):
 *
 * - `"author"`: the entry's `createdAt`, the clock of the device that wrote
 *   it. Right for "when did Anna write this", also offline; but an entry an
 *   offline device delivers late can still change the past.
 * - `"trusted"`: the witness time (`receivedAt`), or `createdAt` for legacy
 *   entries written before witnessing. Entries that are not yet witnessed
 *   count as "now", so they never fall into the past: a cutoff in the past
 *   shows what the organization knew then and stays stable.
 */
export type TimeBasis = "author" | "trusted";

/**
 * A point in time for {@link MindooQuery.asOf} and friends: epoch
 * milliseconds, a `Date`, or a string `Date.parse` accepts.
 */
export type MindooTimePoint = number | Date | string;

/**
 * Round a point in time down to the start of its UTC minute, hour or day.
 * Relative points ("7 days ago") then repeat exactly, so repeated queries
 * reuse the same time-travel instance instead of opening a new one per
 * millisecond.
 */
export type TimeRounding = "minute" | "hour" | "day";

/**
 * One sort key of a {@link MindooQuery}. Either a plain summary field
 * path, a computed expression (evaluated per row before comparison), or a
 * special pseudo-key (`{ special: "textScore" }` sorts by the full-text
 * relevance score of the {@link MindooQuery.text} clause, `"nearness"` by
 * that of the {@link MindooQuery.near} clause).
 */
export interface MindooQuerySortKey {
  field?: string;
  expression?: MindooDBAppExpression;
  /**
   * `"textScore"`: sort by the relevance score of the query's `text`
   * clause (only meaningful together with one). Direction defaults to the
   * regular `direction` field — note that for pure relevance ranking you
   * usually want `descending` (best match first), which is also the
   * implicit default ordering when a `text` clause is present and no
   * `sortBy` was given.
   *
   * `"nearness"`: the same for the query's `near` clause.
   * `"distance"`: meters to the point of the query's `geo` clause; the
   * nearest place first is `ascending`.
   */
  special?: "textScore" | "nearness" | "distance";
  /**
   * Sort by a figure of a {@link MindooQuery.related} entry (named here):
   * its {@link total} or, without one, its document count.
   */
  related?: string;
  /**
   * With {@link related}: the name of the total to sort by; omit for the
   * count. Rows whose total is `null` come last in either direction.
   */
  total?: string;
  direction?: "ascending" | "descending";
}

/**
 * Full-text clause of a {@link MindooQuery}: matches documents through
 * the database's full-text index (see docs/fulltext-search.md) and makes
 * a relevance score available for sorting (`{ special: "textScore" }`).
 * Requires full-text indexing to be enabled for the database — otherwise
 * the query fails with `fulltext-not-enabled` (no silent full scan).
 */
export interface MindooQueryTextClause {
  /** The search string (tokenized like indexed content). */
  query: string;
  /**
   * Restrict matching to these index fields (document field paths, plus
   * the synthetic `_attachments` field). Default: all indexed fields.
   */
  fields?: string[];
  /** Match term prefixes (`"drag"` matches `"dragon"`). Default: `true`. */
  prefix?: boolean;
  /** Fuzzy matching tolerance (see `FulltextSearchOptions.fuzzy`). Default: `false`. */
  fuzzy?: boolean | number;
  /** How multiple terms combine: `"AND"` (default) or `"OR"`. */
  combineWith?: "AND" | "OR";
}

/**
 * Vector clause of a {@link MindooQuery}: only the documents whose vector
 * is nearest to this one, of those that everything else in the query
 * allows. Needs the field in the `vectors` of the database's full-text
 * setup, otherwise the query fails with `fulltext-not-enabled`. See
 * docs/vector-search.md.
 */
export interface MindooQueryNearClause {
  /** The document field with the vector. */
  field: string;
  /** What to look for, from the same model as the stored vectors. */
  vector: number[] | Float32Array;
  /**
   * At most this many documents are found (before the query's own `limit`
   * and `offset`, which page through them). Default: 100.
   */
  limit?: number;
}

/** A place in degrees (WGS 84, as GPS gives it). */
export interface MindooGeoPoint {
  /** Latitude, -90 to 90. */
  lat: number;
  /** Longitude, -180 to 180. */
  lng: number;
}

/**
 * A box on the map. `west` may be greater than `east` (or `east` beyond 180):
 * the box then crosses the 180th meridian.
 */
export interface MindooGeoBox {
  south: number;
  west: number;
  north: number;
  east: number;
}

/**
 * Place clause of a {@link MindooQuery}: only documents at a place inside a
 * circle, inside a box, or both. The document has latitude and longitude as
 * numbers in two fields that the summary covers; documents without a valid
 * place never match. See docs/geo-search.md.
 */
export interface MindooQueryGeoClause {
  /** The fields with the coordinates. Default: `lat` and `lng`. */
  fields?: { lat: string; lng: string };
  /**
   * A point, and how far from it documents may be, in meters. Without a
   * radius every document with a place matches. Rows get their distance
   * (`MindooQueryRow.distance`), and without `sortBy` the nearest come first.
   */
  around?: MindooGeoPoint & { radius?: number };
  /** For example the part of the map that is on the screen. */
  within?: MindooGeoBox;
}

/**
 * Whether an include slot resolves to a single related row or a list of
 * them. Always explicit: a lookup that happens to match exactly one
 * document today must not silently change shape tomorrow, so `"one"`
 * with more than one match is an error rather than an implicit array.
 */
export type MindooQueryIncludeCardinality = "one" | "many";

/**
 * Default `limit` of a `"many"` include slot — the cap that keeps one
 * pathological parent (a customer with 50k invoices) from dominating a
 * result. Raise it per slot when you really want more.
 */
export const DEFAULT_INCLUDE_LIMIT = 200;

/**
 * Maximum include nesting, counting the query's own `include` as level 1
 * (so `invoice → customer → address` is level 2). A guard against
 * accidentally exponential join plans, not a fundamental limit.
 */
export const MAX_INCLUDE_DEPTH = 3;

/**
 * One nested lookup of a {@link MindooQuery} (see docs/adhoc-queries.md).
 *
 * Related documents are joined onto every paged result row under
 * `MindooQueryRow.includes[slot]`. The join runs as ONE additional
 * summary scan per slot, never a query per parent row.
 */
export interface MindooQueryInclude {
  /**
   * Database to look the related documents up in. Omit for the same
   * database as the parent query. This is a runtime handle, not an id —
   * the only part of a query object that is not plain JSON.
   */
  db?: MindooDB;
  /** Required: `"one"` yields a row or `null`, `"many"` yields an array. */
  cardinality: MindooQueryIncludeCardinality;
  /**
   * Shorthand join: match children whose `docId` equals this PARENT field
   * (or, when the parent value is an array, is contained in it). Sugar for
   * `filter: v.eq(v.field("docId"), v.parent(localKey))`; combined with an
   * explicit `filter` via logical AND.
   */
  localKey?: string;
  /**
   * Join condition, or its formula source text. Must contain exactly one
   * parent equality — `v.eq(v.field(childPath), v.parent(parentPath))`
   * in either operand order — optionally ANDed with conditions that do
   * not reference the parent (those are applied as plain child
   * predicates). Everything else is rejected: the equality is what lets
   * the engine answer the slot with a single indexed scan instead of a
   * nested loop over parents x children.
   */
  filter?: MindooDBAppBooleanExpression | string;
  /** Projection for the related rows; defaults to all summary fields. */
  fields?: string[];
  /** Ordering within one parent's list. `"many"` only; defaults to `docId`. */
  sortBy?: MindooQuerySortKey[];
  /** Max related rows per parent. `"many"` only; defaults to {@link DEFAULT_INCLUDE_LIMIT}. */
  limit?: number;
  /** Nested lookups on the related rows (see {@link MAX_INCLUDE_DEPTH}). */
  include?: Record<string, MindooQueryInclude>;
}

/** Maximum number of {@link MindooQuery.related} entries per query. */
export const MAX_RELATED_ENTRIES = 4;

/**
 * One entry of {@link MindooQuery.related}: the documents related to each
 * candidate row, counted and totalled BEFORE paging, so the figures can
 * filter (`require`, `having`) and order (`sortBy: { related }`) the rows.
 *
 * Use it for questions about relations ("customers with an open invoice",
 * "contacts without an event", "projects by booked hours"); use
 * {@link MindooQuery.include} to load the related rows themselves.
 */
export interface MindooQueryRelated {
  /** Database of the related documents. Omit for the query's own database. */
  db?: MindooDB;
  /**
   * Shorthand join: the related document's id is the value of this field
   * of the row (or one of its elements when it is a list). Sugar for
   * `v.eq(v.docId(), v.parent(localKey))`, ANDed with {@link filter}.
   */
  localKey?: string;
  /**
   * Join condition and conditions on the related documents, as an
   * expression or its formula source. Exactly one equality relates a
   * related document to the row (`v.eq(v.field("customerId"),
   * v.parentDocId())`, or `v.docId()` against `v.parent(path)`), as in an
   * include filter; everything else narrows the related documents.
   */
  filter?: MindooDBAppBooleanExpression | string;
  /** Named totals over the related documents, as in `db.aggregate()`. */
  totals?: Record<string, MindooAggregateTotal>;
  /**
   * `"some"`: keep only rows with at least one related document;
   * `"none"`: only rows without one. Omit to keep every row and only
   * report the figures.
   */
  require?: "some" | "none";
  /**
   * Condition on the figures, as an expression or formula source over the
   * fields `count` and the names of {@link totals}, e.g.
   * `'v.gt(v.field("open"), 1000)'`. Rows that fail it are left out.
   */
  having?: MindooDBAppBooleanExpression | string;
}

/** The figures of one {@link MindooQuery.related} entry for one row. */
export interface MindooQueryRelatedFigures {
  /** Related documents. */
  count: number;
  /** The requested totals; `null` when no related document had a number. */
  totals: Record<string, number | null>;
}

/**
 * An ad-hoc query over the document summary buffer (see
 * docs/adhoc-queries.md).
 *
 * The filter IS an expression of the MindooDB expression language — built
 * with `createViewLanguage()` — so query definitions are plain JSON and
 * travel safely across process boundaries.
 */
export interface MindooQuery {
  /**
   * Boolean expression, or the formula source text of one (e.g.
   * `'v.eq(v.field("type"), "invoice")'`), which `query()` parses for you —
   * the same convenience the app SDK offers, so a query object written for
   * one works with the other.
   */
  filter?: MindooDBAppBooleanExpression | string;
  /**
   * Full-text clause: additionally require documents to match this
   * full-text search (combined with `filter` as a logical AND). Adds a
   * relevance score per row (`MindooQueryRow.textScore`); without an
   * explicit `sortBy`, results are ordered best score first.
   */
  text?: MindooQueryTextClause;
  /**
   * Vector clause: of the documents that all other conditions allow, only
   * those with the nearest vectors. Adds the nearness per row
   * (`MindooQueryRow.nearness`); without an explicit `sortBy`, the nearest
   * come first. Cannot be combined with `allowFullScan`.
   */
  near?: MindooQueryNearClause;
  /** Place clause: only documents in a circle or box on the map. */
  geo?: MindooQueryGeoClause;
  /**
   * Restrict the query to documents whose id matches this prefix or one of
   * these prefixes (boundary-aware: `"m_r3"` matches `m_r3` and `m_r3_…`;
   * list several for e.g. a range of months). With `allowFullScan`
   * non-matching documents are skipped before they are loaded or
   * decrypted. When the summary is scoped (`SummaryConfig.idPrefixes`),
   * summary-backed queries must pass prefixes inside that scope.
   */
  idPrefix?: string | string[];
  /**
   * Order of the rows. Rows with equal sort values are ordered by document
   * id; a paged query (`limit` or `after`) without `sortBy` is ordered by
   * document id alone.
   */
  sortBy?: MindooQuerySortKey[];
  limit?: number;
  /**
   * Rows to skip. Every skipped row is still selected, so for paging
   * through large results prefer {@link after}.
   */
  offset?: number;
  /**
   * Keyset paging: the {@link MindooQueryResult.nextCursor} of the previous
   * page. The page starts right after the last row of that page, so each
   * page costs the same however deep it is. The query must keep the same
   * `sortBy`; `filter`, `fields` and `limit` may change. `offset` still
   * applies, counted from the cursor.
   */
  after?: string;
  /**
   * Projection: restrict the fields returned per row. Defaults to all
   * summary fields of the matching document.
   */
  fields?: string[];
  /**
   * Nested lookups: related documents joined onto every returned row
   * under {@link MindooQueryRow.includes}, keyed by slot name. Slot names
   * are free-form — they live in their own object, so none of them can
   * collide with `docId` / `fields` / `lastModified`.
   *
   * Hydration happens AFTER `sortBy`/`limit`/`offset`, so only the rows
   * actually returned are joined; `total` stays the unpaged match count
   * of the root query.
   */
  include?: Record<string, MindooQueryInclude>;
  /**
   * Figures about related documents per row (count and totals), computed
   * before paging so they can filter and order the rows; reported under
   * {@link MindooQueryRow.related}. At most {@link MAX_RELATED_ENTRIES}.
   *
   * Only documents in the local summary count: with partial sync or
   * documents this user cannot decrypt, `"none"` means "none visible".
   */
  related?: Record<string, MindooQueryRelated>;
  /**
   * Answer the query as of this point in time instead of the live state:
   * shorthand for `tenant.openDB(id, { timeTravelDate: asOf, timeBasis })`
   * followed by the same query on that read-only instance. The engine keeps
   * the last few time-travel instances open, so repeated queries at the same
   * cutoff do not materialize the database again. `include`/`related`
   * entries without their own `db` read the same point in time; entries
   * with a `db` handle read that handle as it is.
   */
  asOf?: MindooTimePoint;
  /**
   * Clock for {@link asOf}; see {@link TimeBasis}. Default: the clock of the
   * database's history index when one is enabled, else `"author"`.
   */
  timeBasis?: TimeBasis;
  /** Round {@link asOf} down (see {@link TimeRounding}). */
  roundTo?: TimeRounding;
}

/** A {@link MindooQueryRelated} whose formula-source expressions have been parsed. */
export type ParsedMindooQueryRelated = Omit<MindooQueryRelated, "filter" | "having"> & {
  filter?: MindooDBAppBooleanExpression;
  having?: MindooDBAppBooleanExpression;
};

/** A {@link MindooQueryInclude} whose formula-source filter has been parsed. */
export type ParsedMindooQueryInclude = Omit<MindooQueryInclude, "filter" | "include"> & {
  filter?: MindooDBAppBooleanExpression;
  include?: Record<string, ParsedMindooQueryInclude>;
};

/** A {@link MindooQuery} whose formula-source filters have been parsed. */
export type ParsedMindooQuery = Omit<MindooQuery, "filter" | "include" | "related"> & {
  filter?: MindooDBAppBooleanExpression;
  include?: Record<string, ParsedMindooQueryInclude>;
  related?: Record<string, ParsedMindooQueryRelated>;
};

/** A total of an aggregation group (see {@link MindooAggregateRequest.totals}). */
export interface MindooAggregateTotal {
  /**
   * `sum`, `avg`, `min`, `max`: over the documents whose `field` is a
   * number (others are left out; `avg` divides by their count). `count`:
   * documents whose `field` has a value (not missing, null or "").
   */
  op: "sum" | "avg" | "min" | "max" | "count";
  field: string;
}

/**
 * Facets and totals per group of documents (`db.aggregate()`): the
 * matching documents grouped by the values of `groupBy`, like `GROUP BY`.
 */
export interface MindooAggregateRequest {
  /** Which documents count, as in {@link MindooQuery.filter}. */
  filter?: MindooQuery["filter"];
  /** Full-text restriction, as in {@link MindooQuery.text}. */
  text?: MindooQueryTextClause;
  /** Id-prefix restriction, as in {@link MindooQuery.idPrefix}. */
  idPrefix?: string | string[];
  /**
   * Summary fields to group by (one or more). A list value puts the
   * document into a group per distinct element (an empty list into none);
   * a missing or null value groups under `null`.
   */
  groupBy: string[];
  /** Named totals per group. */
  totals?: Record<string, MindooAggregateTotal>;
  /** Order of the groups: by key (default) or by document count. */
  orderBy?: "key" | "count";
  direction?: "ascending" | "descending";
  /** At most this many groups (after ordering). */
  limit?: number;
  /** Aggregate as of this point in time, as in {@link MindooQuery.asOf}. */
  asOf?: MindooTimePoint;
  /** Clock for {@link asOf}, as in {@link MindooQuery.timeBasis}. */
  timeBasis?: TimeBasis;
  /** Round {@link asOf} down (see {@link TimeRounding}). */
  roundTo?: TimeRounding;
}

export interface MindooAggregateGroup {
  /** The group's values, one per `groupBy` field. */
  key: unknown[];
  /** Documents in the group. */
  count: number;
  /** The requested totals; `null` when no document of the group had a number. */
  totals: Record<string, number | null>;
}

export interface MindooAggregateResult {
  groups: MindooAggregateGroup[];
  /** Number of matching documents (each counted once, whatever its groups). */
  total: number;
  coverage: MindooQueryCoverage;
}

export interface MindooQueryOptions extends VirtualViewUpdateOptions {
  /**
   * Escape hatch: materialize every document via the changefeed instead of
   * querying the summary buffer. Removes the summary coverage requirement
   * and allows `decrypt` expressions, but costs a full document scan —
   * document as expensive, use only for one-off/administrative queries.
   */
  allowFullScan?: boolean;
}

/**
 * The related rows joined onto one result row, keyed by include slot
 * name: a row (or `null`) for `cardinality: "one"`, an array for
 * `"many"`.
 */
export type MindooQueryIncludeSlots = Record<string, MindooQueryRow | MindooQueryRow[] | null>;

export interface MindooQueryRow<TIncludes extends MindooQueryIncludeSlots = MindooQueryIncludeSlots> {
  docId: string;
  fields: Record<string, unknown>;
  lastModified: number;
  /**
   * Relevance score of the query's `text` clause (higher = better
   * match). Only present when the query had a `text` clause.
   */
  textScore?: number;
  /**
   * How near the row's vector is to that of the query's `near` clause: 1
   * for the same direction, 0 for nothing in common. Only present when the
   * query had one.
   */
  nearness?: number;
  /**
   * Meters between the row's place and the point of the query's `geo`
   * clause. Only present when the query had one with `around`.
   */
  distance?: number;
  /**
   * The source a row comes from, in a query across several databases
   * (`queryAcross`): the source's `origin`. Absent in single-database
   * queries.
   */
  origin?: string;
  /**
   * Related rows from the query's {@link MindooQuery.include} lookups.
   * Absent when the query had no `include`, so results of plain queries
   * keep exactly the shape they always had.
   *
   * Included rows are ordinary rows, so a nested lookup reads as
   * `row.includes.customer.includes.address` — the same rule at every
   * level. The slots live in their own object rather than next to
   * `docId`/`fields` so that no relation name can collide with the
   * protocol and this row's top level stays free for future engine data.
   *
   * The generic parameter is a convenience for callers who want precise
   * slot types (`db.query<{ lines: MindooQueryRow[] }>({…})`); it is not
   * inferred from the `include` object.
   */
  includes?: TIncludes;
  /**
   * Figures of the query's {@link MindooQuery.related} entries, keyed by
   * entry name. Absent when the query had no `related`.
   */
  related?: Record<string, MindooQueryRelatedFigures>;
}

/**
 * Which data answered the query: `"full"`/`"rebuilding"` from the summary
 * buffer (see {@link SummaryCoverage}), `"full-scan"` when documents were
 * materialized via `allowFullScan`.
 */
export type MindooQueryCoverage = SummaryCoverage | "full-scan";

export interface MindooQueryResult<TIncludes extends MindooQueryIncludeSlots = MindooQueryIncludeSlots> {
  rows: MindooQueryRow<TIncludes>[];
  /** Number of matching documents before `after`/`offset`/`limit` were applied. */
  total: number;
  /**
   * Opaque cursor for the next page (pass it as {@link MindooQuery.after}).
   * Present when the query had a `limit` and more rows follow this page.
   */
  nextCursor?: string;
  /**
   * Which data answered the query. With `include` lookups this is the
   * MINIMUM over every involved summary — one child summary still
   * backfilling makes the whole result `"rebuilding"`.
   */
  coverage: MindooQueryCoverage;
}

/**
 * Machine-readable reason codes for {@link MindooQueryError}. Currently
 * only `"fulltext-not-enabled"` (a `text` clause on a database without an
 * enabled full-text index, or a `near` clause on a field that is not indexed) is distinguished; other failures carry no code.
 */
export type MindooQueryErrorCode = "fulltext-not-enabled";

/**
 * Thrown for queries that cannot be answered: referenced fields outside the
 * summary coverage, `decrypt`/view-tree expressions without
 * `allowFullScan`, a `text` clause without an enabled full-text index,
 * or an aborted run.
 */
export class MindooQueryError extends Error {
  /** Machine-readable reason, when one is defined for the failure. */
  readonly code?: MindooQueryErrorCode;

  constructor(message: string, code?: MindooQueryErrorCode) {
    super(message);
    this.name = "MindooQueryError";
    this.code = code;
  }
}
