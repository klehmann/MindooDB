/**
 * Order-preserving keys for view rows, for views kept in SQLite (B6 of the
 * 1M documents plan): strings whose plain binary order (JavaScript `<`,
 * SQLite `BINARY`) is the order of the view tree
 * ({@link ViewEntrySortKeyComparator}).
 *
 * - **Category key** of a row: one component per category level, in the
 *   level's direction. Rows of one category share the prefix up to its
 *   level, so a key prefix is a subtree, and the successor of a prefix
 *   skips a collapsed category.
 * - **Sort key** of a row: one component per sort column, in the column's
 *   direction, then origin and document id (ascending) as the tie-break.
 *
 * A component is the value's {@link summarySortKey} (numbers before dates
 * before strings before other values, empty values last; strings compare
 * like `Intl.Collator` with base sensitivity), with its code units shifted
 * up by {@link SHIFT} and a terminator below all of them. A descending
 * component maps every code unit `c` to `INVERT - c`, terminator included,
 * so it orders in reverse, a longer key with the same start included.
 * Code units stay below the surrogates, so UTF-16 (JavaScript) and UTF-8
 * (SQLite) order agree.
 */
import type { CollationName } from "../../collation/collationKey";
import { EMPTY_SORT_KEY, summarySortKey } from "../summary/summarySortKey";

/** Content code units move up by this much, so 0x01 and 0x02 stay free. */
const SHIFT = 2;
/** Ends a component; below every shifted content unit. */
const TERMINATOR = "\u0002";
/** `INVERT - c` reverses the order of all units of an ascending component (max content unit is 0x40ff + SHIFT). */
const INVERT = 0x4300;

function shift(key: string): string {
  let out = "";
  for (let i = 0; i < key.length; i++) out += String.fromCharCode(key.charCodeAt(i) + SHIFT);
  return out;
}

function invert(component: string): string {
  let out = "";
  for (let i = 0; i < component.length; i++) out += String.fromCharCode(INVERT - component.charCodeAt(i));
  return out;
}

/**
 * The key component of one value. `null` when the value has no place in the
 * binary order (NaN); such rows cannot be kept in SQLite.
 */
export function viewKeyComponent(value: unknown, descending: boolean, collation: CollationName): string | null {
  const key = summarySortKey(value, collation);
  if (key === null) return null;
  const component = shift(key) + TERMINATOR;
  return descending ? invert(component) : component;
}

/**
 * The key component of a category value. Unlike sort columns, the tree keeps
 * "not categorized" (`null`) apart from an empty string: values, then "",
 * then `null` (ascending).
 */
export function viewCategoryComponent(value: unknown, descending: boolean, collation: CollationName): string | null {
  if (value === null || value === undefined) {
    const component = shift(EMPTY_SORT_KEY + "1") + TERMINATOR;
    return descending ? invert(component) : component;
  }
  return viewKeyComponent(value, descending, collation);
}

/** Key of a category path (one value per level, a document's whole category path for its row). */
export function viewCategoryKey(values: readonly unknown[], descending: readonly boolean[], collation: CollationName): string | null {
  let key = "";
  for (let i = 0; i < values.length; i++) {
    const component = viewCategoryComponent(values[i], descending[i] ?? false, collation);
    if (component === null) return null;
    key += component;
  }
  return key;
}

/** Sort key of a document row: sort column values, then origin and document id. */
export function viewDocumentSortKey(
  values: readonly unknown[],
  descending: readonly boolean[],
  origin: string,
  docId: string,
  collation: CollationName,
): string | null {
  let columns = "";
  for (let i = 0; i < values.length; i++) {
    const component = viewKeyComponent(values[i], descending[i] ?? false, collation);
    if (component === null) return null;
    columns += component;
  }
  return columns + tieBreakComponent(origin) + tieBreakComponent(docId);
}

/** Origin and document id compare as plain strings (code units), ascending. */
function tieBreakComponent(text: string): string {
  return shift(text) + TERMINATOR;
}

/**
 * The smallest key after every key that starts with `prefix`: where a
 * forward read continues after skipping a (collapsed) category.
 */
export function viewKeyPrefixSuccessor(prefix: string): string {
  // Every key below the prefix continues with a unit >= TERMINATOR (0x02)
  // and at most INVERT - 0x02; the next unit after that bounds them all.
  return prefix + String.fromCharCode(INVERT);
}
