/**
 * VirtualView system for creating hierarchical, sorted views of MindooDB documents.
 * 
 * This module provides:
 * - VirtualView: Main class for creating categorized, sorted views
 * - VirtualViewColumn: Column definitions with sorting, categories, and totals
 * - VirtualViewNavigator: Navigation through the view tree structure
 * - MindooDBVirtualViewDataProvider: Data provider using MindooDB.iterateChangesSince
 * - VirtualViewFactory: Builder pattern for easy view construction
 * 
 * Example usage:
 * ```typescript
 * import {
 *   VirtualViewFactory,
 *   VirtualViewColumn,
 *   ColumnSorting,
 *   TotalMode,
 * } from "./indexing/virtualviews";
 * 
 * // Create a view with categories and sorting
 * const view = await VirtualViewFactory.createView()
 *   .addCategoryColumn("department", { title: "Department" })
 *   .addCategoryColumn("year", { sorting: ColumnSorting.DESCENDING })
 *   .addSortedColumn("lastName")
 *   .addDisplayColumn("firstName")
 *   .addTotalColumn("salary", TotalMode.SUM)
 *   .withDB("mydb", myDatabase, (doc) => doc.getData().type === "employee")
 *   .buildAndUpdate();
 * 
 * // Navigate the view
 * const nav = VirtualViewFactory.createNavigator(view)
 *   .hideEmptyCategories()
 *   .expandAll()
 *   .build();
 * 
 * for await (const entry of nav.entriesForward()) {
 *   console.log(entry.getPositionStr(), entry.getColumnValues());
 * }
 * ```
 */

// Types and enums
export {
  ColumnSorting,
  TotalMode,
  CategorizationStyle,
  WithCategories,
  WithDocuments,
  SelectedOnly,
  LOW_SORTVAL,
  HIGH_SORTVAL,
  LOW_ORIGIN,
  HIGH_ORIGIN,
  ORIGIN_VIRTUALVIEW,
  type ScopedDocId,
  createScopedDocId,
  scopedDocIdKey,
  parseScopedDocIdKey,
  type ColumnValueFunction,
  type DocumentFilterFunction,
  type EntryData,
  getDataTypeSortOrder,
  compareValues,
} from "./types";

// Core classes
export {
  VirtualView,
  type VirtualViewUpdateStats,
  type ViewDataSourceInfo,
} from "./VirtualView";
export { VirtualViewColumn, type VirtualViewColumnOptions } from "./VirtualViewColumn";
export { VirtualViewEntryData } from "./VirtualViewEntryData";
export { VirtualViewDataChange } from "./VirtualViewDataChange";
export { ViewEntrySortKey } from "./ViewEntrySortKey";
export { ViewEntrySortKeyComparator } from "./ViewEntrySortKeyComparator";

// Navigation
export { VirtualViewNavigator } from "./VirtualViewNavigator";
export type { ReadEntriesOptions } from "./VirtualViewNavigator";
export type { ViewEntry } from "./ViewEntry";
export type { MergedViewNavigator, ViewNavigator } from "./ViewNavigator";
// Views kept in SQLite (B6).
export { SqlViewIndex, type ViewChangeBatch, type SqlViewCategory, type SqlViewRow } from "./sql/SqlViewIndex";
export { SqlViewNavigator, SqlViewEntry, type SqlViewNavigatorOptions } from "./sql/SqlViewNavigator";
export { SqlViewMergedNavigator, type SqlViewMergedNavigatorOptions } from "./sql/SqlViewMergedNavigator";
export { viewRowLayout, computeViewRows, type ViewRowLayout, type ViewRow } from "./viewRows";
export {
  VirtualViewMergedNavigator,
  type MergedEntryKey,
  type MergedNavigatorPage,
  type MergedNavigatorOptions,
} from "./VirtualViewMergedNavigator";

// Data providers
export {
  type IVirtualViewDataProvider,
  type VirtualViewUpdateOptions,
  type VirtualViewUpdateProgress,
} from "./IVirtualViewDataProvider";
export {
  MindooDBVirtualViewDataProvider,
  type MindooDBVirtualViewDataProviderOptions,
} from "./MindooDBVirtualViewDataProvider";

// Filing (folders) join
export {
  VirtualViewFilingJoin,
  findDrivingFolder,
  isFilingAwareDataProvider,
  type FilingStoreSource,
  type FilingRefChanges,
  type FilingJoinState,
  type IFilingAwareDataProvider,
} from "./VirtualViewFilingJoin";

// Access control
export {
  type IViewEntryAccessCheck,
  AllowAllAccessCheck,
  CallbackAccessCheck,
} from "./IViewEntryAccessCheck";

// Factory and builders
export {
  VirtualViewFactory,
  VirtualViewBuilder,
  VirtualViewNavigatorBuilder,
  type WithDBOptions,
} from "./VirtualViewFactory";
