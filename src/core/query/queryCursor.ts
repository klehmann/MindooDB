import { MindooQueryError, type MindooQuerySortKey } from "./types";

/**
 * Keyset paging for ad-hoc queries.
 *
 * A cursor remembers the sort values and document id of the last row of a
 * page. The next page starts right after that position, so paging through
 * a large result costs the same for every page: `offset` paging selects
 * (and, across a bridge, transfers) every row before the page again.
 *
 * Cursors are opaque strings for callers. They stay valid while documents
 * change: rows that move in front of the cursor are not returned again,
 * rows that move behind it show up on a later page.
 */

const CURSOR_PREFIX = "mq1:";

export interface QueryCursorPosition {
  sortValues: unknown[];
  docId: string;
}

interface CursorPayload {
  /** Fingerprint of the sort keys the cursor was made for. */
  k: string;
  /** Sort values of the last row. */
  s: unknown[];
  /** Document id of the last row (tie-breaker). */
  d: string;
}

/** FNV-1a over the JSON of the sort keys: detects a cursor reused with another order. */
function sortKeyFingerprint(sortKeys: MindooQuerySortKey[]): string {
  const text = JSON.stringify(sortKeys.map((k) => [k.field ?? null, k.expression ?? null, k.special ?? null, k.direction ?? "ascending"]));
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

/**
 * JSON cannot carry `undefined`; the comparison treats it like `null`
 * (both sort as "no value"), so the round trip keeps the order.
 */
function toJsonSafe(value: unknown): unknown {
  if (value === undefined) return null;
  if (Array.isArray(value)) return value.map(toJsonSafe);
  return value;
}

export function encodeQueryCursor(sortKeys: MindooQuerySortKey[], position: QueryCursorPosition): string {
  const payload: CursorPayload = {
    k: sortKeyFingerprint(sortKeys),
    s: position.sortValues.map(toJsonSafe),
    d: position.docId,
  };
  return CURSOR_PREFIX + JSON.stringify(payload);
}

export function decodeQueryCursor(cursor: string, sortKeys: MindooQuerySortKey[]): QueryCursorPosition {
  let payload: CursorPayload | null = null;
  if (typeof cursor === "string" && cursor.startsWith(CURSOR_PREFIX)) {
    try {
      payload = JSON.parse(cursor.slice(CURSOR_PREFIX.length)) as CursorPayload;
    } catch {
      payload = null;
    }
  }
  if (!payload || typeof payload.d !== "string" || !Array.isArray(payload.s) || typeof payload.k !== "string") {
    throw new MindooQueryError("Query cursor is not valid: pass the nextCursor of a previous result unchanged.");
  }
  if (payload.k !== sortKeyFingerprint(sortKeys) || payload.s.length !== sortKeys.length) {
    throw new MindooQueryError(
      "Query cursor belongs to a different sort order: a cursor only continues a query with the same sortBy.",
    );
  }
  return { sortValues: payload.s, docId: payload.d };
}
