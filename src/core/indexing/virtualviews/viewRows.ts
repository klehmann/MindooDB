/**
 * The rows a document makes in a view, as data: one row per combination of
 * its category values (multi-value categories make several rows, a value
 * with backslashes makes nested categories), with the category path and the
 * keys of {@link viewSortKeys}. The same rules as `VirtualView.addEntry`,
 * without the tree, for views kept in SQLite (B6).
 */
import type { CollationName } from "../../collation/collationKey";
import { CategorizationStyle, ColumnSorting, TotalMode } from "./types";
import type { VirtualViewColumn } from "./VirtualViewColumn";
import { viewCategoryComponent, viewCategoryKey, viewDocumentSortKey } from "./viewSortKeys";

/** What a view needs to know about its columns to build rows. */
export interface ViewRowLayout {
  categoryColumns: Array<{ name: string; descending: boolean }>;
  sortColumns: Array<{ name: string; descending: boolean }>;
  totalColumns: Array<{ name: string; mode: TotalMode }>;
  collation: CollationName;
  /**
   * Where a category has both sub-categories and documents of its own (values
   * "A" and "A\\B" in the last category column): sub-categories first. Only
   * the navigation depends on it, not what is stored.
   */
  categoriesFirst?: boolean;
}

export function viewRowLayout(
  columns: readonly VirtualViewColumn[],
  collation: CollationName,
  style: CategorizationStyle = CategorizationStyle.DOCUMENT_THEN_CATEGORY,
): ViewRowLayout {
  const categoryColumns: ViewRowLayout["categoryColumns"] = [];
  const sortColumns: ViewRowLayout["sortColumns"] = [];
  const totalColumns: ViewRowLayout["totalColumns"] = [];
  for (const column of columns) {
    if (column.isCategory) {
      categoryColumns.push({ name: column.name, descending: column.sorting === ColumnSorting.DESCENDING });
    } else if (column.sorting !== ColumnSorting.NONE) {
      sortColumns.push({ name: column.name, descending: column.sorting === ColumnSorting.DESCENDING });
    }
    if (column.totalMode !== TotalMode.NONE) totalColumns.push({ name: column.name, mode: column.totalMode });
  }
  const categoriesFirst = style === CategorizationStyle.CATEGORY_THEN_DOCUMENT;
  return { categoryColumns, sortColumns, totalColumns, collation, ...(categoriesFirst ? { categoriesFirst } : {}) };
}

/** One level of a row's category path. */
export interface ViewRowCategory {
  /** The category's value (`null`: not categorized). */
  value: unknown;
  /** Column the value comes from. */
  column: string;
  /** Nesting inside a backslash value ("2024\\03": 0 for 2024, 1 for 03). */
  indent: number;
  /** Key of the path up to and including this level. */
  key: string;
}

export interface ViewRow {
  origin: string;
  docId: string;
  /** Category levels from the top; empty in a view without categories. */
  categories: ViewRowCategory[];
  /** Key of the whole category path ('' without categories). */
  categoryKey: string;
  /** Sort columns, then origin and id. */
  sortKey: string;
}

function firstListValue(value: unknown): unknown {
  return Array.isArray(value) ? (value.length > 0 ? value[0] : null) : value;
}

/** Category values of one column, as `VirtualView.addEntry` splits them. */
function columnCategoryValues(value: unknown): unknown[] {
  if (value === null || value === undefined || value === "" || (Array.isArray(value) && value.length === 0)) {
    return [null];
  }
  return Array.isArray(value) ? value : [value];
}

/**
 * The rows of a document, or `null` when a value has no place in the
 * binary order (NaN in a category or sort column): such a view stays in
 * memory.
 */
export function computeViewRows(
  layout: ViewRowLayout,
  origin: string,
  docId: string,
  values: Record<string, unknown>,
): ViewRow[] | null {
  const sortValues = layout.sortColumns.map((column) => firstListValue(values[column.name]));
  const sortKey = viewDocumentSortKey(
    sortValues,
    layout.sortColumns.map((column) => column.descending),
    origin,
    docId,
    layout.collation,
  );
  if (sortKey === null) return null;

  // Every combination of category values, as paths of levels.
  let paths: Array<Array<{ value: unknown; column: string; indent: number; descending: boolean }>> = [[]];
  for (const column of layout.categoryColumns) {
    const next: typeof paths = [];
    for (const path of paths) {
      for (const value of columnCategoryValues(values[column.name])) {
        if (typeof value === "string" && value.includes("\\")) {
          const parts = value.split("\\").map((part, indent) => ({
            value: part === "" ? null : part,
            column: column.name,
            indent,
            descending: column.descending,
          }));
          next.push([...path, ...parts]);
        } else {
          next.push([...path, { value, column: column.name, indent: 0, descending: column.descending }]);
        }
      }
    }
    paths = next;
  }

  const rows: ViewRow[] = [];
  const seen = new Set<string>();
  for (const path of paths) {
    const categories: ViewRowCategory[] = [];
    let key = "";
    for (const level of path) {
      const component = viewCategoryComponent(level.value, level.descending, layout.collation);
      if (component === null) return null;
      key += component;
      categories.push({ value: level.value, column: level.column, indent: level.indent, key });
    }
    // Two values that compare equal are one category: the document appears once there.
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({ origin, docId, categories, categoryKey: key, sortKey });
  }
  return rows;
}

/** The numbers a document adds to the totals of its categories. */
export function viewRowTotals(layout: ViewRowLayout, values: Record<string, unknown>): Record<string, number> {
  const totals: Record<string, number> = {};
  for (const column of layout.totalColumns) {
    // As VirtualViewEntryData.getAsNumber: numbers, else parseFloat of the text.
    const value = values[column.name];
    if (value === null || value === undefined) continue;
    const number = typeof value === "number" ? value : parseFloat(String(value));
    if (!Number.isNaN(number)) totals[column.name] = number;
  }
  return totals;
}

/** Category key check without the full rows (e.g. for a category path from a caller). */
export function viewCategoryPathKey(layout: ViewRowLayout, categoryValues: readonly unknown[]): string | null {
  return viewCategoryKey(
    categoryValues,
    categoryValues.map((_, i) => layout.categoryColumns[Math.min(i, layout.categoryColumns.length - 1)]?.descending ?? false),
    layout.collation,
  );
}
