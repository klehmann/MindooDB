/**
 * One entry of a view (a category or a document) as the navigator hands it
 * out: its data, its place in the view, and its counts. No tree access:
 * views kept in SQLite (B6 of the 1M documents plan) have no tree in
 * memory, so callers move between entries with the navigator, not by
 * following parent or child links.
 *
 * {@link VirtualViewEntryData} (views in memory) implements it.
 */
export interface ViewEntry {
  /** Origin (data provider) of the entry. */
  readonly origin: string;
  /** Document id; categories have a generated id that stays the same while the view lives. */
  readonly docId: string;

  isCategory(): boolean;
  isDocument(): boolean;

  /** 0 for top-level entries. */
  getLevel(): number;
  /** Position as numbers, e.g. [1, 2, 3]. */
  getPosition(): number[];
  /** Position as in Notes, e.g. "1.2.3". */
  getPositionStr(): string;
  /** Position of the parent category, `null` for top-level entries. */
  getParentPositionStr(): string | null;
  /** Position among the parent's children (1-based). */
  getSiblingIndex(): number;
  getSiblingCount(): number;

  /** Category values from the top down to this entry (for a document: to its parent). */
  getCategoryPath(): unknown[];
  /** The category's value (categories). */
  getCategoryValue(): unknown;
  getColumnValue(name: string): unknown;
  getColumnValues(): Record<string, unknown>;
  getAsString(name: string, defaultValue: string): string;
  getAsNumber(name: string, defaultValue: number | null): number | null;
  getAsStringList(name: string, defaultValue: string[] | null): string[] | null;
  /** Totals of a category's total columns. */
  getTotalValue(itemName: string): number | null;
  getTotalValues(): Record<string, number>;
  getDecryptionKeyId(): string | undefined;

  getChildCount(): number;
  getChildCategoryCount(): number;
  getChildDocumentCount(): number;
  getDescendantCount(): number;
  getDescendantCategoryCount(): number;
  getDescendantDocumentCount(): number;
}
