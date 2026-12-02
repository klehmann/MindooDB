import { collationKey, resolveCollation, type CollationName } from "../../collation/collationKey";

/**
 * Sort keys for summary values: strings whose binary order (JavaScript `<`,
 * SQLite `BINARY`) equals the order of `compareValues` (ascending), so a
 * query can sort summary rows in SQL and get the same order as the
 * in-memory path.
 *
 * `compareValues` sorts numbers before dates before strings before
 * everything else, with `null`, `undefined` and `""` last; strings compare
 * with a base-sensitivity collator of the device locale. Descending is the
 * exact reverse (including the position of empty values), so `DESC` on the
 * key gives the descending order.
 */

const RANK_NUMBER = "1";
const RANK_DATE = "2";
const RANK_STRING = "3";
const RANK_OTHER = "4";
const RANK_EMPTY = "9";

/** Sort key of an empty value (`null`, `undefined`, `""`), also used for missing fields. */
export const EMPTY_SORT_KEY = RANK_EMPTY;

/** The collation `compareValues` uses: the device's default locale. */
export function deviceCollation(): CollationName {
  return resolveCollation(new Intl.Collator().resolvedOptions().locale);
}

/** 16 hex digits whose order equals the numeric order of the doubles. */
function encodeNumber(value: number): string {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value === 0 ? 0 : value);
  let high = view.getUint32(0);
  let low = view.getUint32(4);
  if (high & 0x80000000) {
    high = ~high >>> 0;
    low = ~low >>> 0;
  } else {
    high = (high | 0x80000000) >>> 0;
  }
  return high.toString(16).padStart(8, "0") + low.toString(16).padStart(8, "0");
}

/**
 * The sort key of one value, or `null` when the value cannot be ordered in
 * SQL like `compareValues` would (NaN). Keys of the same collation compare
 * like the values.
 */
export function summarySortKey(value: unknown, collation: CollationName): string | null {
  if (value === null || value === undefined || value === "") {
    return RANK_EMPTY;
  }
  if (typeof value === "number") {
    return Number.isNaN(value) ? null : RANK_NUMBER + encodeNumber(value);
  }
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isNaN(time) ? null : RANK_DATE + encodeNumber(time);
  }
  if (typeof value === "string") {
    return RANK_STRING + collationKey(value, collation, 1);
  }
  // compareValues falls back to a default-sensitivity comparison of String(value).
  return RANK_OTHER + collationKey(String(value), collation, 3);
}
