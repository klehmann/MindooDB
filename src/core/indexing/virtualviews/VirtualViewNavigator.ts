import type { VirtualView } from "./VirtualView";
import { VirtualViewEntryData } from "./VirtualViewEntryData";
import type { IViewEntryAccessCheck } from "./IViewEntryAccessCheck";
import type { ViewEntry } from "./ViewEntry";
import type { ViewNavigator } from "./ViewNavigator";
import { VirtualViewTreeCursor } from "./VirtualViewTreeCursor";
import { SelectedOnly, WithCategories, WithDocuments, type ScopedDocId } from "./types";

/** Options for {@link VirtualViewNavigator.readEntries}. */
export interface ReadEntriesOptions {
  /** At most this many entries. */
  count: number;
  /** Walk backwards (gotoPrev) instead of forwards. */
  backwards?: boolean;
  /** Only selected entries (gotoNextSelected / gotoPrevSelected). */
  selectedOnly?: boolean;
  /** Include the current entry as the first one (else start with the next). */
  includeCurrent?: boolean;
}

/**
 * Navigator for a view: moves a cursor through categories and documents,
 * with expanded/collapsed states, selection and access control.
 *
 * Asynchronous, so a view kept in SQLite (B6 of the 1M documents plan) can
 * answer every step with a query; entries come as {@link ViewEntry}, not as
 * tree nodes. This class navigates views kept in memory, on the tree
 * ({@link VirtualViewTreeCursor}); the answers are immediate.
 *
 * Selection and expansion are state of the navigator and stay synchronous.
 */
export class VirtualViewNavigator implements ViewNavigator {
  private readonly cursor: VirtualViewTreeCursor;

  constructor(
    view: VirtualView,
    topEntry: VirtualViewEntryData,
    withCategories: WithCategories,
    withDocuments: WithDocuments,
    accessCheck: IViewEntryAccessCheck | null = null,
    dontShowEmptyCategories: boolean = false,
  ) {
    this.cursor = new VirtualViewTreeCursor(view, topEntry, withCategories, withDocuments, accessCheck, dontShowEmptyCategories);
  }

  /** The tree node of an entry this navigator handed out (or found again by its position). */
  private node(entry: ViewEntry): VirtualViewEntryData {
    if (entry instanceof VirtualViewEntryData) return entry;
    const found = this.cursor.getPos(entry.getPositionStr());
    if (!found) throw new Error(`View entry ${entry.getPositionStr()} is not in this view`);
    return found;
  }

  getView(): VirtualView {
    return this.cursor.getView();
  }

  isDontShowEmptyCategories(): boolean {
    return this.cursor.isDontShowEmptyCategories();
  }

  /** Restrict navigation to the subtree of `newRoot`. */
  setRoot(newRoot: ViewEntry): this {
    this.cursor.setRoot(this.node(newRoot));
    return this;
  }

  // ===== Navigation =====

  async getCurrentEntry(): Promise<ViewEntry | null> {
    return this.cursor.getCurrentEntry();
  }
  async gotoFirst(): Promise<boolean> {
    return this.cursor.gotoFirst();
  }
  async gotoLast(): Promise<boolean> {
    return this.cursor.gotoLast();
  }
  async gotoNext(): Promise<boolean> {
    return this.cursor.gotoNext();
  }
  async gotoPrev(): Promise<boolean> {
    return this.cursor.gotoPrev();
  }
  async gotoNextSibling(): Promise<boolean> {
    return this.cursor.gotoNextSibling();
  }
  async gotoPrevSibling(): Promise<boolean> {
    return this.cursor.gotoPrevSibling();
  }
  async gotoParent(): Promise<boolean> {
    return this.cursor.gotoParent();
  }
  async gotoFirstChild(): Promise<boolean> {
    return this.cursor.gotoFirstChild();
  }
  async gotoLastChild(): Promise<boolean> {
    return this.cursor.gotoLastChild();
  }
  async gotoNextSelected(): Promise<boolean> {
    return this.cursor.gotoNextSelected();
  }
  async gotoPrevSelected(): Promise<boolean> {
    return this.cursor.gotoPrevSelected();
  }
  /** Move to a position such as "1.2.3". */
  async gotoPos(posStr: string): Promise<boolean> {
    return this.cursor.gotoPos(posStr);
  }
  async gotoPosArray(pos: number[]): Promise<boolean> {
    return this.cursor.gotoPosArray(pos);
  }
  /** The entry at a position, without moving the cursor. */
  async getPos(posStr: string): Promise<ViewEntry | null> {
    return this.cursor.getPos(posStr);
  }
  async getPosArray(pos: number[]): Promise<ViewEntry | null> {
    return this.cursor.getPosArray(pos);
  }
  /** A category by its path ("Category1\\Category1.1"). */
  async findCategoryEntry(category: string): Promise<ViewEntry | null> {
    return this.cursor.findCategoryEntry(category);
  }
  async findCategoryEntryByParts(categoryParts: unknown[]): Promise<ViewEntry | null> {
    return this.cursor.findCategoryEntryByParts(categoryParts);
  }

  /**
   * Moves the cursor up to `count` times and returns the entries it passed:
   * a page, in one call (a view in SQLite reads it in one query).
   */
  async readEntries(options: ReadEntriesOptions): Promise<ViewEntry[]> {
    const out: ViewEntry[] = [];
    if (options.count <= 0) return out;
    const cursor = this.cursor;
    const step = options.backwards
      ? options.selectedOnly
        ? () => cursor.gotoPrevSelected()
        : () => cursor.gotoPrev()
      : options.selectedOnly
        ? () => cursor.gotoNextSelected()
        : () => cursor.gotoNext();
    const take = () => {
      const entry = cursor.getCurrentEntry();
      if (entry && (!options.selectedOnly || cursor.isSelected(entry.origin, entry.docId))) out.push(entry);
    };
    if (options.includeCurrent) take();
    while (out.length < options.count && step()) take();
    return out;
  }

  // ===== Iteration =====

  async *entriesForward(selectedOnly: SelectedOnly = SelectedOnly.NO): AsyncGenerator<ViewEntry> {
    yield* this.cursor.entriesForward(selectedOnly);
  }
  async *entriesForwardFromPosition(startPos: string, selectedOnly: SelectedOnly = SelectedOnly.NO): AsyncGenerator<ViewEntry> {
    yield* this.cursor.entriesForwardFromPosition(startPos, selectedOnly);
  }
  async *entriesBackward(selectedOnly: SelectedOnly = SelectedOnly.NO): AsyncGenerator<ViewEntry> {
    yield* this.cursor.entriesBackward(selectedOnly);
  }

  // ===== Selection =====

  select(origin: string, docId: string, selectParentCategories: boolean = false): this {
    this.cursor.select(origin, docId, selectParentCategories);
    return this;
  }
  deselect(origin: string, docId: string): this {
    this.cursor.deselect(origin, docId);
    return this;
  }
  selectAllEntries(): this {
    this.cursor.selectAllEntries();
    return this;
  }
  deselectAllEntries(): this {
    this.cursor.deselectAllEntries();
    return this;
  }
  isSelected(origin: string, docId: string): boolean {
    return this.cursor.isSelected(origin, docId);
  }
  isSelectAllByDefault(): boolean {
    return this.cursor.isSelectAllByDefault();
  }
  isDeselectAllByDefault(): boolean {
    return this.cursor.isDeselectAllByDefault();
  }
  getSelectedOrDeselectedEntries(): Set<string> {
    return this.cursor.getSelectedOrDeselectedEntries();
  }
  setSelectedOrDeselectedEntries(entries: Set<string>): this {
    this.cursor.setSelectedOrDeselectedEntries(entries);
    return this;
  }

  // ===== Expansion =====

  expand(origin: string, docId: string): this {
    this.cursor.expand(origin, docId);
    return this;
  }
  collapse(origin: string, docId: string): this {
    this.cursor.collapse(origin, docId);
    return this;
  }
  expandPos(posStr: string): this {
    this.cursor.expandPos(posStr);
    return this;
  }
  collapsePos(posStr: string): this {
    this.cursor.collapsePos(posStr);
    return this;
  }
  expandPosArray(pos: number[]): this {
    this.cursor.expandPosArray(pos);
    return this;
  }
  collapsePosArray(pos: number[]): this {
    this.cursor.collapsePosArray(pos);
    return this;
  }
  collapseAll(): this {
    this.cursor.collapseAll();
    return this;
  }
  expandAll(): this {
    this.cursor.expandAll();
    return this;
  }
  expandToLevel(level: number): this {
    this.cursor.expandToLevel(level);
    return this;
  }
  /** Whether an entry is expanded (by level or by its state). */
  isExpanded(entry: ViewEntry): boolean {
    return this.cursor.isExpanded(this.node(entry));
  }
  isExpandedByDocId(origin: string, docId: string): boolean {
    return this.cursor.isExpandedByDocId(origin, docId);
  }
  isExpandAllByDefault(): boolean {
    return this.cursor.isExpandAllByDefault();
  }
  isCollapseAllByDefault(): boolean {
    return this.cursor.isCollapseAllByDefault();
  }
  getExpandLevel(): number {
    return this.cursor.getExpandLevel();
  }
  getExpandedOrCollapsedEntries(): Set<string> {
    return this.cursor.getExpandedOrCollapsedEntries();
  }
  setExpandedOrCollapsedEntries(entries: Set<string>): this {
    this.cursor.setExpandedOrCollapsedEntries(entries);
    return this;
  }

  // ===== Children =====

  /** Children of an entry; `null` for the top level. */
  async childEntries(entry: ViewEntry | null, descending: boolean = false): Promise<ViewEntry[]> {
    return this.cursor.childEntries(this.parentNode(entry), descending);
  }
  async childDocuments(entry: ViewEntry | null, descending: boolean = false): Promise<ViewEntry[]> {
    return this.cursor.childDocuments(this.parentNode(entry), descending);
  }
  async childCategories(entry: ViewEntry | null, descending: boolean = false): Promise<ViewEntry[]> {
    return this.cursor.childCategories(this.parentNode(entry), descending);
  }
  async childDocumentsBetween(entry: ViewEntry | null, startKey: unknown, endKey: unknown, descending: boolean = false): Promise<ViewEntry[]> {
    return this.cursor.childDocumentsBetween(this.parentNode(entry), startKey, endKey, descending);
  }
  async childDocumentsByKey(entry: ViewEntry | null, key: string, isExact: boolean, descending: boolean = false): Promise<ViewEntry[]> {
    return this.cursor.childDocumentsByKey(this.parentNode(entry), key, isExact, descending);
  }
  async childCategoriesBetween(entry: ViewEntry | null, startKey: unknown, endKey: unknown, descending: boolean = false): Promise<ViewEntry[]> {
    return this.cursor.childCategoriesBetween(this.parentNode(entry), startKey, endKey, descending);
  }
  async childCategoriesByKey(entry: ViewEntry | null, key: string, isExact: boolean, descending: boolean = false): Promise<ViewEntry[]> {
    return this.cursor.childCategoriesByKey(this.parentNode(entry), key, isExact, descending);
  }

  private parentNode(entry: ViewEntry | null): VirtualViewEntryData {
    return entry ? this.node(entry) : this.getView().getRoot();
  }

  // ===== Documents in view order =====

  async getSortedEntries(origin: string, docId: string): Promise<ViewEntry[]> {
    return this.cursor.getSortedEntries(origin, docId);
  }
  async getSortedEntriesMultiple(origin: string, docIds: Set<string>): Promise<ViewEntry[]> {
    return this.cursor.getSortedEntriesMultiple(origin, docIds);
  }
  async getSortedEntriesScoped(scopedDocIds: Set<ScopedDocId>): Promise<ViewEntry[]> {
    return this.cursor.getSortedEntriesScoped(scopedDocIds);
  }
  async getSortedDocIds(origin: string, docIds: Set<string>): Promise<string[]> {
    return this.cursor.getSortedDocIds(origin, docIds);
  }
  async getSortedDocIdsScoped(scopedDocIds: Set<ScopedDocId>): Promise<ScopedDocId[]> {
    return this.cursor.getSortedDocIdsScoped(scopedDocIds);
  }
}
