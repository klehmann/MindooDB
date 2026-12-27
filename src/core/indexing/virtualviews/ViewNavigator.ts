import type { ViewEntry } from "./ViewEntry";
import type { ReadEntriesOptions } from "./VirtualViewNavigator";
import type { ScopedDocId, SelectedOnly } from "./types";

/**
 * What every view navigator offers, whether the view is in memory
 * (VirtualViewNavigator) or in SQLite (SqlViewNavigator). See
 * `VirtualViewNavigatorBuilder.buildNavigator()`.
 */
export interface ViewNavigator {
  getCurrentEntry(): Promise<ViewEntry | null>;
  gotoFirst(): Promise<boolean>;
  gotoLast(): Promise<boolean>;
  gotoNext(): Promise<boolean>;
  gotoPrev(): Promise<boolean>;
  gotoNextSibling(): Promise<boolean>;
  gotoPrevSibling(): Promise<boolean>;
  gotoParent(): Promise<boolean>;
  gotoFirstChild(): Promise<boolean>;
  gotoLastChild(): Promise<boolean>;
  gotoNextSelected(): Promise<boolean>;
  gotoPrevSelected(): Promise<boolean>;
  /**
   * Positions count from the top of the view, as `entry.getPositionStr()`
   * gives them, also when the navigator starts below a category. Entries
   * outside of that category are not found.
   */
  gotoPos(posStr: string): Promise<boolean>;
  gotoPosArray(pos: number[]): Promise<boolean>;
  getPos(posStr: string): Promise<ViewEntry | null>;
  getPosArray(pos: number[]): Promise<ViewEntry | null>;
  findCategoryEntry(category: string): Promise<ViewEntry | null>;
  findCategoryEntryByParts(categoryParts: unknown[]): Promise<ViewEntry | null>;
  readEntries(options: ReadEntriesOptions): Promise<ViewEntry[]>;
  entriesForward(selectedOnly?: SelectedOnly): AsyncGenerator<ViewEntry>;
  entriesBackward(selectedOnly?: SelectedOnly): AsyncGenerator<ViewEntry>;

  childEntries(entry: ViewEntry | null, descending?: boolean): Promise<ViewEntry[]>;
  childDocuments(entry: ViewEntry | null, descending?: boolean): Promise<ViewEntry[]>;
  childCategories(entry: ViewEntry | null, descending?: boolean): Promise<ViewEntry[]>;
  childDocumentsBetween(entry: ViewEntry | null, startKey: unknown, endKey: unknown, descending?: boolean): Promise<ViewEntry[]>;
  childDocumentsByKey(entry: ViewEntry | null, key: string, isExact: boolean, descending?: boolean): Promise<ViewEntry[]>;
  childCategoriesBetween(entry: ViewEntry | null, startKey: unknown, endKey: unknown, descending?: boolean): Promise<ViewEntry[]>;
  childCategoriesByKey(entry: ViewEntry | null, key: string, isExact: boolean, descending?: boolean): Promise<ViewEntry[]>;
  getSortedDocIds(origin: string, docIds: Set<string>): Promise<string[]>;
  getSortedDocIdsScoped(scopedDocIds: Set<ScopedDocId>): Promise<ScopedDocId[]>;

  select(origin: string, docId: string, selectParentCategories?: boolean): this;
  deselect(origin: string, docId: string): this;
  selectAllEntries(): this;
  deselectAllEntries(): this;
  isSelected(origin: string, docId: string): boolean;
  isSelectAllByDefault(): boolean;
  isDeselectAllByDefault(): boolean;
  getSelectedOrDeselectedEntries(): Set<string>;
  setSelectedOrDeselectedEntries(entries: Set<string>): this;

  expand(origin: string, docId: string): this;
  collapse(origin: string, docId: string): this;
  expandAll(): this;
  collapseAll(): this;
  expandToLevel(level: number): this;
  isExpanded(entry: ViewEntry): boolean;
  isExpandedByDocId(origin: string, docId: string): boolean;
  isExpandAllByDefault(): boolean;
  isCollapseAllByDefault(): boolean;
  getExpandLevel(): number;
  getExpandedOrCollapsedEntries(): Set<string>;
  setExpandedOrCollapsedEntries(entries: Set<string>): this;
}

/**
 * The documents of several categories as one list (see
 * `VirtualViewFactory.createMergedViewNavigator`): what the in-memory
 * VirtualViewMergedNavigator and SqlViewMergedNavigator both offer.
 */
export interface MergedViewNavigator {
  getRootEntries(): Promise<ViewEntry[]>;
  getDocumentCountUpperBound(): Promise<number>;
  countDocuments(): Promise<number>;
  entriesForward(): AsyncGenerator<ViewEntry>;
  entriesBackward(): AsyncGenerator<ViewEntry>;
  getCurrentEntry(): Promise<ViewEntry | null>;
  gotoFirst(): Promise<boolean>;
  gotoLast(): Promise<boolean>;
  gotoNext(): Promise<boolean>;
  gotoPrev(): Promise<boolean>;
  getPos(position: string): Promise<ViewEntry | null>;
  gotoPos(position: string): Promise<boolean>;
}
