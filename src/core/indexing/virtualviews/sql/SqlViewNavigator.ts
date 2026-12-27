/**
 * Navigator over a view kept in SQLite ({@link SqlViewIndex}): the
 * behaviour of the tree cursor (VirtualViewTreeCursor), with every step a
 * keyset query instead of an array index. Nothing of the view is held in
 * memory but the path from the top to the cursor.
 *
 * A level's children are categories (ordered by `cat_key`), documents
 * (ordered by `sort_key` under one `cat_key`), or both: documents sit below
 * the last category level, and backslash values there ("A" next to "A\\B")
 * put sub-categories beside them. The two kinds are two runs of the level,
 * in the order of the view's categorization style. Moving to the next or
 * previous sibling is one indexed query; sibling indexes (and so positions)
 * are carried along while moving and counted only when jumping
 * (gotoPos, getSortedDocIds).
 */
import type { SqliteExecutor } from "../../../appendonlystores/sqlite/SqliteDriver";
import type { IViewEntryAccessCheck } from "../IViewEntryAccessCheck";
import type { ViewEntry } from "../ViewEntry";
import type { ViewNavigator } from "../ViewNavigator";
import { compareValues, createScopedDocId, ORIGIN_VIRTUALVIEW, scopedDocIdKey, SelectedOnly, TotalMode, type ScopedDocId } from "../types";
import type { ReadEntriesOptions } from "../VirtualViewNavigator";
import { viewCategoryComponent } from "../viewSortKeys";
import { decodeViewValues, encodeViewValues, SQL_VIEW_TABLES, SqlViewIndex } from "./SqlViewIndex";
import type { ViewRowLayout } from "../viewRows";

/**
 * SQL RPC procedure: `readEntries` where SQLite runs (see
 * sqlViewReadEntriesProcedure). Named anew when the answer changes, so a
 * client never gets the pages of a server that reads them differently: it
 * then reads the page itself.
 */
export const SQL_VIEW_READ_ENTRIES = "view.readEntries2";
/** The procedure of older clients: levels hold either categories or documents. */
export const SQL_VIEW_READ_ENTRIES_V1 = "view.readEntries";

/** A parent in the path: the root (key '') or a category. */
interface ParentNode {
  key: string;
  entry: SqlViewEntry | null;
  categoryCount: number;
  documentCount: number;
}

/** Children of one kind: a run of a level, ordered by one key. */
type ChildKind = "category" | "document";

/** One level of the traversal stack: a parent and the cursor among its children. */
interface Level {
  parent: ParentNode;
  /** Current child, `null` before the first (or after the last) child. */
  current: SqlViewEntry | null;
  /** Past the last child (moving forward found none). */
  atEnd: boolean;
}

/** An entry of a view in SQLite (see {@link ViewEntry}). */
export class SqlViewEntry implements ViewEntry {
  constructor(
    readonly origin: string,
    readonly docId: string,
    private readonly category: boolean,
    /** Category key (categories) or the row's category key (documents). */
    readonly catKey: string,
    /** Sort key of a document row ('' for categories). */
    readonly sortKey: string,
    private readonly level: number,
    private readonly parentPosition: number[],
    private readonly siblingIndex: number,
    private readonly siblingCount: number,
    private readonly categoryPath: unknown[],
    private readonly categoryValue: unknown,
    private readonly columnValues: Record<string, unknown>,
    private readonly totals: Record<string, number>,
    private readonly counts: {
      childCategoryCount: number;
      childDocumentCount: number;
      descendantCategoryCount: number;
      descendantDocumentCount: number;
    },
    private readonly decryptionKeyId?: string,
  ) {}

  /**
   * The entry left the view after the navigator stood on it: the navigator
   * keeps it only as the place to move on from (its sibling index is the
   * one the next sibling has), and reports no current entry.
   */
  removed = false;

  /** The constructor's arguments, to send the entry elsewhere (see fromArgs). */
  toArgs(): unknown[] {
    return [
      this.origin, this.docId, this.category, this.catKey, this.sortKey, this.level, this.parentPosition,
      this.siblingIndex, this.siblingCount, this.categoryPath, this.categoryValue, this.columnValues,
      this.totals, this.counts, this.decryptionKeyId, this.removed,
    ];
  }

  static fromArgs(args: unknown[]): SqlViewEntry {
    const entry = new (SqlViewEntry as unknown as new (...a: unknown[]) => SqlViewEntry)(...args.slice(0, 15));
    entry.removed = args[15] === true;
    return entry;
  }

  /** A stand-in for an entry that left the view: no children, `siblingIndex` = its next sibling's index. */
  asRemoved(siblingIndex: number, siblingCount: number): SqlViewEntry {
    const entry = new SqlViewEntry(
      this.origin, this.docId, this.category, this.catKey, this.sortKey, this.level, this.parentPosition,
      siblingIndex, siblingCount, this.categoryPath, this.categoryValue, this.columnValues, {},
      { childCategoryCount: 0, childDocumentCount: 0, descendantCategoryCount: 0, descendantDocumentCount: 0 },
      this.decryptionKeyId,
    );
    entry.removed = true;
    return entry;
  }

  isCategory() {
    return this.category;
  }
  isDocument() {
    return !this.category;
  }
  getLevel() {
    return this.level;
  }
  getPosition() {
    return [...this.parentPosition, this.siblingIndex];
  }
  getPositionStr() {
    return this.getPosition().join(".");
  }
  getParentPositionStr() {
    return this.parentPosition.length > 0 ? this.parentPosition.join(".") : null;
  }
  getSiblingIndex() {
    return this.siblingIndex;
  }
  getSiblingCount() {
    return this.siblingCount;
  }
  getCategoryPath() {
    return [...this.categoryPath];
  }
  getCategoryValue() {
    return this.category ? this.categoryValue : null;
  }
  getColumnValue(name: string) {
    return Object.prototype.hasOwnProperty.call(this.columnValues, name) ? this.columnValues[name] : undefined;
  }
  getColumnValues() {
    return { ...this.columnValues };
  }
  getAsString(name: string, defaultValue: string) {
    const value = this.getColumnValue(name);
    return value === null || value === undefined ? defaultValue : String(value);
  }
  getAsNumber(name: string, defaultValue: number | null) {
    const value = this.getColumnValue(name);
    if (value === null || value === undefined) return defaultValue;
    if (typeof value === "number") return value;
    const parsed = parseFloat(String(value));
    return Number.isNaN(parsed) ? defaultValue : parsed;
  }
  getAsStringList(name: string, defaultValue: string[] | null) {
    const value = this.getColumnValue(name);
    if (value === null || value === undefined) return defaultValue;
    return Array.isArray(value) ? value.map((v) => String(v)) : [String(value)];
  }
  getTotalValue(itemName: string) {
    return this.totals[itemName.toLowerCase()] ?? null;
  }
  getTotalValues() {
    return { ...this.totals };
  }
  getDecryptionKeyId() {
    return this.decryptionKeyId;
  }
  getChildCount() {
    return this.counts.childCategoryCount + this.counts.childDocumentCount;
  }
  getChildCategoryCount() {
    return this.counts.childCategoryCount;
  }
  getChildDocumentCount() {
    return this.counts.childDocumentCount;
  }
  getDescendantCount() {
    return this.counts.descendantCategoryCount + this.counts.descendantDocumentCount;
  }
  getDescendantCategoryCount() {
    return this.counts.descendantCategoryCount;
  }
  getDescendantDocumentCount() {
    return this.counts.descendantDocumentCount;
  }
}

interface RawCat {
  cat_key: string;
  cat_id: string;
  value: string;
  col: string;
  child_cat_count: number;
  child_doc_count: number;
  descendant_cat_count: number;
  descendant_doc_count: number;
  totals: string;
}

interface RawDoc {
  cat_key: string;
  sort_key: string;
  origin: string;
  doc_id: string;
  cols: string;
  key_id: string | null;
}

interface SiblingWindow {
  /** Key of the sibling the window starts after; null = from the edge. */
  after: string | null;
  entries: SqlViewEntry[];
  /** Index in `entries` by sibling key. */
  positions: Map<string, number>;
  /** Fewer rows than asked for: nothing beyond the last entry. */
  exhausted: boolean;
}

export interface SqlViewNavigatorOptions {
  withCategories?: boolean;
  withDocuments?: boolean;
  accessCheck?: IViewEntryAccessCheck | null;
  dontShowEmptyCategories?: boolean;
  /**
   * Start below this category instead of the top (as `fromCategory` in the
   * tree): the deepest category found along the path, the top if the first
   * part is not found.
   */
  rootCategoryParts?: unknown[];
  /** Start below this entry, an entry of this navigator's view (as `fromEntry`). */
  rootEntry?: ViewEntry;
}

export class SqlViewNavigator implements ViewNavigator {
  private readonly sql: SqliteExecutor;
  private readonly viewId: string;
  private readonly withCategories: boolean;
  private readonly withDocuments: boolean;
  private readonly accessCheck: IViewEntryAccessCheck | null;
  private readonly dontShowEmptyCategories: boolean;
  private readonly rootCategoryParts: unknown[] | null;
  private readonly rootEntry: ViewEntry | null;
  private stack: Level[] = [];
  private top: ParentNode | null = null;
  /** The index generation the path (top, stack) was read at; see syncWithIndex. */
  private seenGeneration = -1;
  /** Documents selected with their parent categories, resolved before the next read (see select). */
  private pendingParentSelections: Array<[origin: string, docId: string]> = [];

  private selectedOrDeselectedEntries = new Set<string>();
  private selectAll = false;
  private expandedOrCollapsedEntries = new Set<string>();
  private expandAllByDefault = false;
  private expandLevel = 0;
  /** Sibling windows of the bulk read in progress (see withWindows), by direction and parent key. */
  private windows: Map<string, SiblingWindow> | null = null;
  private windowSize = 1;
  private static readonly MAX_WINDOW = 500;
  /** Executors whose server has no `view.readEntries` procedure. */
  private static readonly noProcedure = new WeakSet<SqliteExecutor>();

  constructor(
    private readonly index: SqlViewIndex,
    sql: SqliteExecutor,
    options: SqlViewNavigatorOptions = {},
  ) {
    this.sql = sql;
    this.viewId = index.viewId;
    this.withCategories = options.withCategories ?? true;
    this.withDocuments = options.withDocuments ?? true;
    this.accessCheck = options.accessCheck ?? null;
    this.dontShowEmptyCategories = options.dontShowEmptyCategories ?? false;
    this.rootCategoryParts = options.rootCategoryParts ?? null;
    this.rootEntry = options.rootEntry ?? null;
    if (!this.withCategories && !this.withDocuments) {
      throw new Error("Navigator must include categories, documents, or both");
    }
  }

  // ===== Building entries =====

  private totalsColumnValues(totals: Record<string, number>, descendantDocs: number): Record<string, unknown> {
    const values: Record<string, unknown> = {};
    for (const column of this.index.layout.totalColumns) {
      const total = totals[column.name.toLowerCase()];
      if (total === undefined) continue;
      if (column.mode === TotalMode.SUM) values[column.name] = total;
      else if (column.mode === TotalMode.AVERAGE && descendantDocs > 0) values[column.name] = total / descendantDocs;
    }
    return values;
  }

  private categoryEntry(raw: RawCat, parent: ParentNode, siblingIndex: number): SqlViewEntry {
    const value = (decodeViewValues(raw.value) as { v?: unknown }).v ?? null;
    const rawTotals = JSON.parse(raw.totals) as Record<string, number>;
    const totals: Record<string, number> = {};
    for (const [name, total] of Object.entries(rawTotals)) totals[name.toLowerCase()] = total;
    const descendantDocs = Number(raw.descendant_doc_count);
    const columnValues: Record<string, unknown> = value !== null ? { [raw.col]: value } : {};
    Object.assign(columnValues, this.totalsColumnValues(totals, descendantDocs));
    const parentEntry = parent.entry;
    return new SqlViewEntry(
      ORIGIN_VIRTUALVIEW,
      raw.cat_id,
      true,
      raw.cat_key,
      "",
      parentEntry ? parentEntry.getLevel() + 1 : 0,
      parentEntry ? parentEntry.getPosition() : [],
      siblingIndex,
      parent.categoryCount + parent.documentCount,
      [...(parentEntry ? parentEntry.getCategoryPath() : []), value],
      value,
      columnValues,
      totals,
      {
        childCategoryCount: Number(raw.child_cat_count),
        childDocumentCount: Number(raw.child_doc_count),
        descendantCategoryCount: Number(raw.descendant_cat_count),
        descendantDocumentCount: descendantDocs,
      },
    );
  }

  private documentEntry(raw: RawDoc, parent: ParentNode, siblingIndex: number): SqlViewEntry {
    const parentEntry = parent.entry;
    return new SqlViewEntry(
      raw.origin,
      raw.doc_id,
      false,
      raw.cat_key,
      raw.sort_key,
      parentEntry ? parentEntry.getLevel() + 1 : 0,
      parentEntry ? parentEntry.getPosition() : [],
      siblingIndex,
      parent.categoryCount + parent.documentCount,
      parentEntry ? parentEntry.getCategoryPath() : [],
      null,
      decodeViewValues(raw.cols),
      {},
      { childCategoryCount: 0, childDocumentCount: 0, descendantCategoryCount: 0, descendantDocumentCount: 0 },
      raw.key_id ?? undefined,
    );
  }

  private async parentNode(key: string, entry: SqlViewEntry | null): Promise<ParentNode> {
    const row = (await this.sql.get(
      `SELECT child_cat_count, child_doc_count FROM ${SQL_VIEW_TABLES.cat} WHERE view_id = ? AND cat_key = ?`,
      [this.viewId, key],
    )) as { child_cat_count: number; child_doc_count: number } | undefined;
    return { key, entry, categoryCount: Number(row?.child_cat_count ?? 0), documentCount: Number(row?.child_doc_count ?? 0) };
  }

  private async topNode(): Promise<ParentNode> {
    await this.syncWithIndex();
    if (!this.top) {
      await this.index.init();
      const root = await this.parentNode("", null);
      if (this.rootEntry) {
        const entry =
          this.rootEntry instanceof SqlViewEntry
            ? await this.rereadInPlace(this.rootEntry)
            : await this.entryAtPosition(root, this.rootEntry.getPosition());
        if (!entry) throw new Error(`View entry ${this.rootEntry.getPositionStr()} is not in this view`);
        this.top = await this.asParent(entry);
      } else if (this.rootCategoryParts) {
        this.top = await this.categoryAlong(root, this.rootCategoryParts);
      } else {
        this.top = root;
      }
    }
    return this.top;
  }

  /** The entry at a position counted from the view's top. */
  private async entryAtPosition(root: ParentNode, position: number[]): Promise<SqlViewEntry | null> {
    let parent = root;
    let entry: SqlViewEntry | null = null;
    for (const index of position) {
      entry = await this.childAt(parent, index);
      if (!entry) return null;
      parent = await this.asParent(entry);
    }
    return entry;
  }

  /** The deepest category along `parts` (as the tree's fromCategory compares: String(part) to the value). */
  private async categoryAlong(root: ParentNode, parts: unknown[]): Promise<ParentNode> {
    let parent = root;
    for (const part of parts) {
      if (parent.categoryCount === 0) break;
      const text = String(part);
      const match = (await this.allChildren(parent)).find((child) => {
        const value = child.getCategoryValue();
        return value !== null && value !== undefined && String(value) === text;
      });
      if (!match) break;
      parent = await this.asParent(match);
    }
    return parent;
  }

  // ===== Child queries (keyset) =====

  /** First (or last) child of `parent` after (or before) `from`, by key; `from` null = from the edge. */
  private async step(parent: ParentNode, from: SqlViewEntry | null, forward: boolean): Promise<SqlViewEntry | null> {
    if (!this.windows) return (await this.fetchSiblings(parent, from, forward, 1))[0] ?? null;
    // Inside a bulk read: serve steps from a window of siblings read in one query.
    const windowKey = `${forward ? ">" : "<"}${parent.key}`;
    const window = this.windows.get(windowKey);
    if (window) {
      const at = from ? window.positions.get(this.siblingKey(from)) : window.after === null ? -1 : undefined;
      if (at !== undefined) {
        if (at + 1 < window.entries.length) return window.entries[at + 1];
        if (window.exhausted) return null;
      }
    }
    const entries = await this.fetchSiblings(parent, from, forward, this.windowSize);
    const positions = new Map<string, number>();
    entries.forEach((entry, i) => positions.set(this.siblingKey(entry), i));
    this.windows.set(windowKey, {
      after: from ? this.siblingKey(from) : null,
      entries,
      positions,
      exhausted: entries.length < this.windowSize,
    });
    return entries[0] ?? null;
  }

  /** Tells an entry from its siblings of both kinds. */
  private siblingKey(entry: SqlViewEntry): string {
    return entry.isCategory() ? `c${entry.catKey}` : `d${entry.sortKey}`;
  }

  /** The kinds of children in the order of the level. */
  private get childKinds(): readonly [ChildKind, ChildKind] {
    return this.index.layout.categoriesFirst ? ["category", "document"] : ["document", "category"];
  }

  /** How many children of `parent` come before those of `kind`. */
  private offsetOf(parent: ParentNode, kind: ChildKind): number {
    if (this.childKinds[0] === kind) return 0;
    return kind === "category" ? parent.documentCount : parent.categoryCount;
  }

  /** Up to `limit` children of `parent` after (or before) `from`, in that direction. */
  private async fetchSiblings(parent: ParentNode, from: SqlViewEntry | null, forward: boolean, limit: number): Promise<SqlViewEntry[]> {
    const kinds = forward ? this.childKinds : [...this.childKinds].reverse();
    const fromKind: ChildKind | null = from ? (from.isCategory() ? "category" : "document") : null;
    const out: SqlViewEntry[] = [];
    for (const kind of fromKind ? kinds.slice(kinds.indexOf(fromKind)) : kinds) {
      if ((kind === "category" ? parent.categoryCount : parent.documentCount) === 0) continue;
      // A removed stand-in carries the index of the sibling after it.
      const start =
        from && kind === fromKind
          ? {
              key: from.isCategory() ? from.catKey : from.sortKey,
              index: from.removed && forward ? from.getSiblingIndex() - 1 : from.getSiblingIndex(),
            }
          : null;
      out.push(...(await this.fetchKind(parent, kind, start, forward, limit - out.length)));
      if (out.length >= limit) break;
    }
    return out;
  }

  /**
   * Up to `limit` children of one kind after (or before) the child with key
   * `from.key` and sibling index `from.index` (it need not exist: a key
   * between two children works with the index it would have); `from` null =
   * from the edge of the kind's run.
   */
  private async fetchKind(
    parent: ParentNode,
    kind: ChildKind,
    from: { key: string; index: number } | null,
    forward: boolean,
    limit: number,
  ): Promise<SqlViewEntry[]> {
    const t = SQL_VIEW_TABLES;
    const count = kind === "category" ? parent.categoryCount : parent.documentCount;
    const first = from ? from.index + (forward ? 1 : -1) : this.offsetOf(parent, kind) + (forward ? 1 : count);
    const direction = forward ? 1 : -1;
    const cmp = forward ? ">" : "<";
    const order = forward ? "ASC" : "DESC";
    const params = from ? [this.viewId, parent.key, from.key, limit] : [this.viewId, parent.key, limit];
    if (kind === "category") {
      const rows = (await this.sql.all(
        `SELECT * FROM ${t.cat} WHERE view_id = ? AND parent_key = ? AND cat_key <> ''${from ? ` AND cat_key ${cmp} ?` : ""} ORDER BY cat_key ${order} LIMIT ?`,
        params,
      )) as unknown as RawCat[];
      return rows.map((raw, i) => this.categoryEntry(raw, parent, first + i * direction));
    }
    const rows = (await this.sql.all(
      `SELECT cat_key, sort_key, origin, doc_id, cols, key_id FROM ${t.row} WHERE view_id = ? AND cat_key = ?${from ? ` AND sort_key ${cmp} ?` : ""} ORDER BY sort_key ${order} LIMIT ?`,
      params,
    )) as unknown as RawDoc[];
    return rows.map((raw, i) => this.documentEntry(raw, parent, first + i * direction));
  }

  /**
   * Runs `work` with sibling windows: each `step` reads up to `size`
   * siblings at once and serves the following steps from them, so a page
   * of N entries costs a few queries instead of N. The windows live only
   * for this call, so later reads see later changes.
   */
  private async withWindows<T>(size: number, work: () => Promise<T>): Promise<T> {
    if (this.windows) return work();
    this.windows = new Map();
    this.windowSize = Math.min(Math.max(size, 2), SqlViewNavigator.MAX_WINDOW);
    try {
      return await work();
    } finally {
      this.windows = null;
    }
  }

  /** The child at a 1-based sibling index. */
  private async childAt(parent: ParentNode, siblingIndex: number): Promise<SqlViewEntry | null> {
    if (!Number.isInteger(siblingIndex) || siblingIndex < 1 || siblingIndex > parent.categoryCount + parent.documentCount) return null;
    const t = SQL_VIEW_TABLES;
    const [firstKind, secondKind] = this.childKinds;
    const kind = siblingIndex > this.offsetOf(parent, secondKind) ? secondKind : firstKind;
    const params = [this.viewId, parent.key, siblingIndex - this.offsetOf(parent, kind) - 1];
    if (kind === "category") {
      const raw = (await this.sql.get(
        `SELECT * FROM ${t.cat} WHERE view_id = ? AND parent_key = ? AND cat_key <> '' ORDER BY cat_key LIMIT 1 OFFSET ?`,
        params,
      )) as RawCat | undefined;
      return raw ? this.categoryEntry(raw, parent, siblingIndex) : null;
    }
    const raw = (await this.sql.get(
      `SELECT cat_key, sort_key, origin, doc_id, cols, key_id FROM ${t.row} WHERE view_id = ? AND cat_key = ? ORDER BY sort_key LIMIT 1 OFFSET ?`,
      params,
    )) as RawDoc | undefined;
    return raw ? this.documentEntry(raw, parent, siblingIndex) : null;
  }

  /** Every child (LIMIT -1 is no limit). */
  private async allChildren(parent: ParentNode): Promise<SqlViewEntry[]> {
    const out: SqlViewEntry[] = [];
    for (const kind of this.childKinds) {
      if ((kind === "category" ? parent.categoryCount : parent.documentCount) > 0) out.push(...(await this.fetchKind(parent, kind, null, true, -1)));
    }
    return out;
  }

  private async asParent(entry: SqlViewEntry): Promise<ParentNode> {
    if (entry.isDocument()) return { key: "\u0000doc", entry, categoryCount: 0, documentCount: 0 };
    return { key: entry.catKey, entry, categoryCount: entry.getChildCategoryCount(), documentCount: entry.getChildDocumentCount() };
  }

  // ===== Visibility, expansion, selection =====

  private isVisibleRaw(entry: SqlViewEntry): boolean {
    return !this.accessCheck || this.accessCheck.isVisible(entry);
  }

  private isVisible(entry: SqlViewEntry): boolean {
    if (!this.isVisibleRaw(entry)) return false;
    if (this.dontShowEmptyCategories && entry.isCategory() && entry.getDescendantDocumentCount() === 0) return false;
    return true;
  }

  private matchesType(entry: SqlViewEntry): boolean {
    return entry.isCategory() ? this.withCategories : this.withDocuments;
  }

  isExpanded(entry: ViewEntry): boolean {
    if (this.expandLevel > 0 && entry.getLevel() <= this.expandLevel) return true;
    return this.isExpandedByDocId(entry.origin, entry.docId);
  }

  isExpandedByDocId(origin: string, docId: string): boolean {
    const key = scopedDocIdKey(createScopedDocId(origin, docId));
    return this.expandAllByDefault ? !this.expandedOrCollapsedEntries.has(key) : this.expandedOrCollapsedEntries.has(key);
  }

  // ===== Stack helpers =====

  /**
   * After changes to the index: re-reads the path (counts, sibling indexes,
   * the entries the navigator stands on). An entry that left the view stays
   * as a removed stand-in at its sort position, so moving on continues from
   * there; levels below it are dropped.
   */
  private async syncWithIndex(): Promise<void> {
    const generation = this.index.getGeneration();
    if (generation === this.seenGeneration) return;
    this.seenGeneration = generation;
    if (!this.top) return;
    this.top = null;
    const old = this.stack;
    this.stack = [];
    if (old.length === 0) return;
    let parent = await this.topNode();
    for (let i = 0; i < old.length; i++) {
      const level = old[i];
      const current = level.current ? await this.reread(parent, level.current) : null;
      this.stack.push({ parent, current, atEnd: level.atEnd });
      if (!current || current.removed || i === old.length - 1) break;
      parent = await this.asParent(current);
    }
  }

  /** `entry` as it is now among the children of `parent`, or a removed stand-in at its place. */
  private async reread(parent: ParentNode, entry: SqlViewEntry): Promise<SqlViewEntry> {
    const t = SQL_VIEW_TABLES;
    const siblingCount = parent.categoryCount + parent.documentCount;
    if (entry.isCategory()) {
      const raw = (await this.sql.get(`SELECT * FROM ${t.cat} WHERE view_id = ? AND parent_key = ? AND cat_key = ?`, [
        this.viewId,
        parent.key,
        entry.catKey,
      ])) as RawCat | undefined;
      const index = await this.categoryIndex(parent, entry.catKey);
      return raw ? this.categoryEntry(raw, parent, index) : entry.asRemoved(index, siblingCount);
    }
    const raw =
      parent.key === entry.catKey
        ? ((await this.sql.get(
            `SELECT cat_key, sort_key, origin, doc_id, cols, key_id FROM ${t.row} WHERE view_id = ? AND cat_key = ? AND sort_key = ?`,
            [this.viewId, entry.catKey, entry.sortKey],
          )) as RawDoc | undefined)
        : undefined;
    const before = (await this.sql.get(`SELECT COUNT(*) AS n FROM ${t.row} WHERE view_id = ? AND cat_key = ? AND sort_key < ?`, [
      this.viewId,
      parent.key,
      entry.sortKey,
    ])) as { n: number };
    const index = this.offsetOf(parent, "document") + Number(before.n) + 1;
    return raw ? this.documentEntry(raw, parent, index) : entry.asRemoved(index, siblingCount);
  }

  /** The sibling index a category key has (or would have) below `parent`. */
  private async categoryIndex(parent: ParentNode, categoryKey: string): Promise<number> {
    const before = (await this.sql.get(
      `SELECT COUNT(*) AS n FROM ${SQL_VIEW_TABLES.cat} WHERE view_id = ? AND parent_key = ? AND cat_key <> '' AND cat_key < ?`,
      [this.viewId, parent.key, categoryKey],
    )) as { n: number };
    return this.offsetOf(parent, "category") + Number(before.n) + 1;
  }

  /** A category entry with fresh counts and totals, at the same place (for the top entry). */
  private async rereadInPlace(entry: SqlViewEntry): Promise<SqlViewEntry> {
    if (!entry.isCategory()) return entry;
    const raw = (await this.sql.get(`SELECT * FROM ${SQL_VIEW_TABLES.cat} WHERE view_id = ? AND cat_key = ?`, [this.viewId, entry.catKey])) as
      | RawCat
      | undefined;
    if (!raw) return entry.asRemoved(entry.getSiblingIndex(), entry.getSiblingCount());
    const holder: ParentNode = { key: "", entry: null, categoryCount: entry.getSiblingCount(), documentCount: 0 };
    const fresh = this.categoryEntry(raw, holder, entry.getSiblingIndex());
    // Keep the position of the original entry.
    return new SqlViewEntry(
      fresh.origin, fresh.docId, true, fresh.catKey, "", entry.getLevel(), entry.getPosition().slice(0, -1),
      entry.getSiblingIndex(), entry.getSiblingCount(), entry.getCategoryPath(), entry.getCategoryValue(),
      fresh.getColumnValues(), fresh.getTotalValues(),
      {
        childCategoryCount: fresh.getChildCategoryCount(),
        childDocumentCount: fresh.getChildDocumentCount(),
        descendantCategoryCount: fresh.getDescendantCategoryCount(),
        descendantDocumentCount: fresh.getDescendantDocumentCount(),
      },
    );
  }

  private async ensureStack(): Promise<void> {
    await this.syncWithIndex();
    if (this.stack.length === 0) this.stack = [{ parent: await this.topNode(), current: null, atEnd: false }];
    if (this.pendingParentSelections.length > 0) {
      const pending = this.pendingParentSelections;
      this.pendingParentSelections = [];
      for (const [origin, docId] of pending) await this.selectParentCategoriesOf(origin, docId);
    }
  }

  private currentRaw(): SqlViewEntry | null {
    const level = this.stack[this.stack.length - 1];
    return level ? level.current : null;
  }

  private currentFiltered(): SqlViewEntry | null {
    const entry = this.currentRaw();
    if (!entry || entry.removed || !this.isVisible(entry) || !this.matchesType(entry)) return null;
    return entry;
  }

  /** Next sibling with `isVisibleRaw` (for gotoNext). */
  private async nextSiblingRaw(): Promise<boolean> {
    const level = this.stack[this.stack.length - 1];
    if (!level || level.atEnd) return false;
    let candidate = await this.step(level.parent, level.current, true);
    while (candidate && !this.isVisibleRaw(candidate)) candidate = await this.step(level.parent, candidate, true);
    if (!candidate) return false;
    level.current = candidate;
    return true;
  }

  private async siblingVisible(forward: boolean): Promise<boolean> {
    const level = this.stack[this.stack.length - 1];
    if (!level) return false;
    if (forward && level.atEnd) return false;
    if (!forward && !level.current) return false;
    let candidate = await this.step(level.parent, level.current, forward);
    while (candidate && !this.isVisible(candidate)) candidate = await this.step(level.parent, candidate, forward);
    if (!candidate) return false;
    level.current = candidate;
    return true;
  }

  private async deepestExpandedDescendant(entry: SqlViewEntry): Promise<void> {
    if (entry.getChildCount() > 0 && this.isExpanded(entry)) {
      const parent = await this.asParent(entry);
      let candidate = await this.step(parent, null, false);
      while (candidate && !this.isVisible(candidate)) candidate = await this.step(parent, candidate, false);
      if (candidate) {
        this.stack.push({ parent, current: candidate, atEnd: false });
        await this.deepestExpandedDescendant(candidate);
      }
    }
  }

  // ===== Navigation (the tree cursor's rules) =====

  async getCurrentEntry(): Promise<ViewEntry | null> {
    await this.ensureStack();
    return this.currentFiltered();
  }

  async gotoFirst(): Promise<boolean> {
    await this.ensureStack();
    this.stack.length = 1;
    const level = this.stack[0];
    level.current = null;
    level.atEnd = false;
    let candidate = await this.step(level.parent, null, true);
    while (candidate) {
      level.current = candidate;
      if (this.isVisibleRaw(candidate)) {
        if (this.currentFiltered()) return true;
        return this.gotoNext();
      }
      candidate = await this.step(level.parent, candidate, true);
    }
    return false;
  }

  async gotoLast(): Promise<boolean> {
    await this.ensureStack();
    this.stack.length = 1;
    const level = this.stack[0];
    level.atEnd = false;
    let candidate = await this.step(level.parent, null, false);
    while (candidate) {
      level.current = candidate;
      if (this.isVisible(candidate)) {
        await this.deepestExpandedDescendant(candidate);
        // A hidden type (a document when only categories are shown): step back to a shown one.
        return this.currentFiltered() !== null || this.gotoPrev();
      }
      candidate = await this.step(level.parent, candidate, false);
    }
    return false;
  }

  async gotoNext(): Promise<boolean> {
    await this.ensureStack();
    // Iterative form of the tree cursor's recursion.
    for (;;) {
      const current = this.currentRaw();
      if (!current) {
        if (await this.siblingVisible(true)) {
          if (this.currentFiltered()) return true;
          continue;
        }
        return false;
      }
      if (this.isExpanded(current) && current.getChildCount() > 0) {
        const parent = await this.asParent(current);
        let child = await this.step(parent, null, true);
        while (child && !this.isVisibleRaw(child)) child = await this.step(parent, child, true);
        if (child) {
          this.stack.push({ parent, current: child, atEnd: false });
          if (this.currentFiltered()) return true;
          continue;
        }
      }
      if (await this.nextSiblingRaw()) {
        if (this.currentFiltered()) return true;
        continue;
      }
      let moved = false;
      while (this.stack.length > 1) {
        this.stack.pop();
        if (await this.nextSiblingRaw()) {
          moved = true;
          break;
        }
      }
      if (!moved) return false;
      if (this.currentFiltered()) return true;
    }
  }

  async gotoPrev(): Promise<boolean> {
    await this.ensureStack();
    if (!this.currentRaw()) return false;
    // Step back through the tree until an entry of a shown type; stay if there is none.
    const saved = this.stack.map((level) => ({ ...level }));
    while (await this.prevInTree()) {
      if (this.currentFiltered()) return true;
    }
    this.stack = saved;
    return false;
  }

  /** One step back in tree order (expansion and visibility, not the type filter). */
  private async prevInTree(): Promise<boolean> {
    if (!this.currentRaw()) return false;
    if (await this.siblingVisible(false)) {
      const previous = this.currentRaw();
      if (previous) await this.deepestExpandedDescendant(previous);
      return true;
    }
    return this.gotoParent();
  }

  async gotoNextSibling(): Promise<boolean> {
    await this.ensureStack();
    return this.siblingVisible(true);
  }

  async gotoPrevSibling(): Promise<boolean> {
    await this.ensureStack();
    return this.siblingVisible(false);
  }

  async gotoParent(): Promise<boolean> {
    await this.ensureStack();
    if (this.stack.length > 1) {
      this.stack.pop();
      return true;
    }
    return false;
  }

  private async gotoChild(first: boolean): Promise<boolean> {
    await this.ensureStack();
    const current = this.currentFiltered();
    if (!current) return false;
    const parent = await this.asParent(current as SqlViewEntry);
    if (parent.categoryCount + parent.documentCount === 0) return false;
    let candidate = await this.step(parent, null, first);
    while (candidate && !this.isVisible(candidate)) candidate = await this.step(parent, candidate, first);
    if (!candidate) return false;
    this.stack.push({ parent, current: candidate, atEnd: false });
    return true;
  }

  async gotoFirstChild(): Promise<boolean> {
    return this.gotoChild(true);
  }

  async gotoLastChild(): Promise<boolean> {
    return this.gotoChild(false);
  }

  async gotoNextSelected(): Promise<boolean> {
    while (await this.gotoNext()) {
      const entry = this.currentFiltered();
      if (entry && this.isSelected(entry.origin, entry.docId)) return true;
    }
    return false;
  }

  async gotoPrevSelected(): Promise<boolean> {
    while (await this.gotoPrev()) {
      const entry = this.currentFiltered();
      if (entry && this.isSelected(entry.origin, entry.docId)) return true;
    }
    return false;
  }

  async gotoPos(posStr: string): Promise<boolean> {
    return this.gotoPosArray(posStr.split(".").map((part) => parseInt(part, 10)));
  }

  async gotoPosArray(pos: number[]): Promise<boolean> {
    this.stack = [{ parent: await this.topNode(), current: null, atEnd: false }];
    let level = this.stack[0];
    // Positions count from the top of the view, also below a category.
    const top = level.parent.entry?.getPosition() ?? [];
    if (top.length > 0 && (pos.length <= top.length || top.some((index, i) => index !== pos[i]))) return false;
    for (let i = top.length; i < pos.length; i++) {
      const child = await this.childAt(level.parent, pos[i]);
      if (!child || !this.isVisible(child)) return false;
      level.current = child;
      if (i < pos.length - 1) {
        const next: Level = { parent: await this.asParent(child), current: null, atEnd: false };
        this.stack.push(next);
        level = next;
      }
    }
    return true;
  }

  async getPos(posStr: string): Promise<ViewEntry | null> {
    return this.getPosArray(posStr.split(".").map((part) => parseInt(part, 10)));
  }

  async getPosArray(pos: number[]): Promise<ViewEntry | null> {
    const saved = this.stack.map((level) => ({ ...level }));
    const found = await this.gotoPosArray(pos);
    const entry = found ? this.currentFiltered() : null;
    this.stack = saved;
    return entry;
  }

  async findCategoryEntry(category: string): Promise<ViewEntry | null> {
    return this.findCategoryEntryByParts(category.split("\\"));
  }

  async findCategoryEntryByParts(categoryParts: unknown[]): Promise<ViewEntry | null> {
    let parent = await this.topNode();
    let found: SqlViewEntry | null = null;
    for (const part of categoryParts) {
      if (parent.categoryCount === 0) return null;
      const match = await this.childCategoryNamed(parent, part);
      if (!match) return null;
      found = match;
      parent = await this.asParent(match);
    }
    return found;
  }

  /**
   * The first visible child category of `parent` that `part` names, looked
   * up by key in the index (not by reading the siblings): strings match by
   * the view's collation, other values by value or by their text
   * (categoryPartMatchesNonString), as in the tree.
   */
  private async childCategoryNamed(parent: ParentNode, part: unknown): Promise<SqlViewEntry | null> {
    const values: unknown[] = [];
    if (part === null || part === undefined) {
      values.push(null);
    } else {
      values.push(String(part));
      if (typeof part !== "string") values.push(part);
      else {
        const number = Number(part);
        if (part.trim() !== "" && Number.isFinite(number) && String(number) === part) values.push(number);
        if (part === "true" || part === "false") values.push(part === "true");
        const date = new Date(part);
        if (!Number.isNaN(date.getTime()) && date.toISOString() === part) values.push(date);
      }
    }
    const keys = new Set<string>();
    for (const value of values) {
      // A level may hold categories of two columns (backslash sub-categories next to the next column).
      for (const descending of [false, true]) {
        const component = viewCategoryComponent(value, descending, this.index.layout.collation);
        if (component !== null) keys.add(parent.key + component);
      }
    }
    const t = SQL_VIEW_TABLES;
    const rows = (await this.sql.all(
      `SELECT * FROM ${t.cat} WHERE view_id = ? AND parent_key = ? AND cat_key IN (${[...keys].map(() => "?").join(", ")}) ORDER BY cat_key`,
      [this.viewId, parent.key, ...keys],
    )) as unknown as RawCat[];
    for (const raw of rows) {
      const entry = this.categoryEntry(raw, parent, await this.categoryIndex(parent, raw.cat_key));
      if (this.isVisible(entry)) return entry;
    }
    return null;
  }

  async readEntries(options: ReadEntriesOptions): Promise<ViewEntry[]> {
    const out: ViewEntry[] = [];
    if (options.count <= 0) return out;
    if (this.sql.callProcedure && !this.accessCheck && !SqlViewNavigator.noProcedure.has(this.sql)) {
      // Over a bridge: read the page where SQLite runs, in one round trip.
      await this.ensureStack();
      try {
        return await this.readEntriesWhereSqliteRuns(options);
      } catch (error) {
        if (!/unknown (op|procedure)/.test(error instanceof Error ? error.message : String(error))) throw error;
        // An older server: read here from now on.
        SqlViewNavigator.noProcedure.add(this.sql);
      }
    }
    const step = options.backwards
      ? options.selectedOnly
        ? () => this.gotoPrevSelected()
        : () => this.gotoPrev()
      : options.selectedOnly
        ? () => this.gotoNextSelected()
        : () => this.gotoNext();
    const take = () => {
      const entry = this.currentFiltered();
      if (entry && (!options.selectedOnly || this.isSelected(entry.origin, entry.docId))) out.push(entry);
    };
    await this.ensureStack();
    return this.withWindows(options.count + 1, async () => {
      if (options.includeCurrent) take();
      while (out.length < options.count && (await step())) take();
      return out;
    });
  }

  async *entriesForward(selectedOnly: SelectedOnly = SelectedOnly.NO): AsyncGenerator<ViewEntry> {
    if (!(await this.gotoFirst())) return;
    do {
      const entry = this.currentFiltered();
      if (entry && (selectedOnly === SelectedOnly.NO || this.isSelected(entry.origin, entry.docId))) yield entry;
    } while (selectedOnly === SelectedOnly.YES ? await this.gotoNextSelected() : await this.gotoNext());
  }

  async *entriesBackward(selectedOnly: SelectedOnly = SelectedOnly.NO): AsyncGenerator<ViewEntry> {
    if (!(await this.gotoLast())) return;
    do {
      const entry = this.currentFiltered();
      if (entry && (selectedOnly === SelectedOnly.NO || this.isSelected(entry.origin, entry.docId))) yield entry;
    } while (selectedOnly === SelectedOnly.YES ? await this.gotoPrevSelected() : await this.gotoPrev());
  }

  // ===== For SqlViewMergedNavigator =====

  /** @internal The categories below (and including) `entry` that have documents of their own, in view order. */
  async categoriesWithDocuments(entry: SqlViewEntry): Promise<SqlViewEntry[]> {
    const parent = await this.asParent(entry);
    const out: SqlViewEntry[] = [];
    for (const kind of this.childKinds) {
      if (kind === "document") {
        if (parent.documentCount > 0) out.push(entry);
      } else if (parent.categoryCount > 0) {
        for (const child of await this.fetchKind(parent, "category", null, true, -1)) out.push(...(await this.categoriesWithDocuments(child)));
      }
    }
    return out;
  }

  /**
   * @internal Up to `limit` documents of a category's own after (or before)
   * the sort key `from` (exclusive), with their sibling indexes.
   */
  async documentsOf(category: SqlViewEntry, from: string | null, forward: boolean, limit: number, fromIndex?: number): Promise<SqlViewEntry[]> {
    const parent = await this.asParent(category);
    if (from === null) return this.fetchKind(parent, "document", null, forward, limit);
    // The sibling index the key would have: documents up to it (forward) or before it.
    let index = fromIndex;
    if (index === undefined) {
      const row = (await this.sql.get(
        `SELECT COUNT(*) AS n FROM ${SQL_VIEW_TABLES.row} WHERE view_id = ? AND cat_key = ? AND sort_key ${forward ? "<=" : "<"} ?`,
        [this.viewId, category.catKey, from],
      )) as { n: number } | undefined;
      index = this.offsetOf(parent, "document") + Number(row?.n ?? 0) + (forward ? 0 : 1);
    }
    return this.fetchKind(parent, "document", { key: from, index }, forward, limit);
  }

  // ===== Reading where SQLite runs =====

  private async readEntriesWhereSqliteRuns(options: ReadEntriesOptions): Promise<ViewEntry[]> {
    const request: SqlViewReadRequest = {
      viewId: this.viewId,
      layout: this.index.layout,
      options: {
        withCategories: this.withCategories,
        withDocuments: this.withDocuments,
        dontShowEmptyCategories: this.dontShowEmptyCategories,
      },
      state: this.exportState(),
      read: {
        count: options.count,
        backwards: options.backwards,
        selectedOnly: options.selectedOnly,
        includeCurrent: options.includeCurrent,
      },
    };
    const reply = decodeViewValues(
      await this.sql.callProcedure!(SQL_VIEW_READ_ENTRIES, encodeViewValues({ request })),
    ) as { state: NavigatorState; entries: unknown[][] };
    this.importState(reply.state);
    // The server read the path anew (its navigator starts unsynced).
    this.seenGeneration = this.index.getGeneration();
    return reply.entries.map((args) => SqlViewEntry.fromArgs(args));
  }

  /** What a navigator elsewhere needs to move on from here: the path, expansion and selection. */
  private exportState(): NavigatorState {
    const parent = (node: ParentNode): SerializedParent => ({
      key: node.key,
      entry: node.entry ? node.entry.toArgs() : null,
      childrenAreCategories: node.categoryCount > 0,
      childCount: node.categoryCount + node.documentCount,
      categoryCount: node.categoryCount,
    });
    return {
      top: this.top ? parent(this.top) : null,
      stack: this.stack.map((level) => ({
        parent: parent(level.parent),
        current: level.current ? level.current.toArgs() : null,
        atEnd: level.atEnd,
      })),
      selectAll: this.selectAll,
      selected: [...this.selectedOrDeselectedEntries],
      expandAll: this.expandAllByDefault,
      expandLevel: this.expandLevel,
      expanded: [...this.expandedOrCollapsedEntries],
    };
  }

  /** Takes over the path (and expansion and selection) of a navigator elsewhere. */
  private importState(state: NavigatorState): void {
    const parent = (node: SerializedParent): ParentNode => {
      const categoryCount = node.categoryCount ?? (node.childrenAreCategories ? node.childCount : 0);
      return {
        key: node.key,
        entry: node.entry ? SqlViewEntry.fromArgs(node.entry) : null,
        categoryCount,
        documentCount: node.childCount - categoryCount,
      };
    };
    this.top = state.top ? parent(state.top) : null;
    this.stack = state.stack.map((level) => ({
      parent: level.parent.key === "" && this.top ? this.top : parent(level.parent),
      current: level.current ? SqlViewEntry.fromArgs(level.current) : null,
      atEnd: level.atEnd,
    }));
    this.selectAll = state.selectAll;
    this.selectedOrDeselectedEntries = new Set(state.selected);
    this.expandAllByDefault = state.expandAll;
    this.expandLevel = state.expandLevel;
    this.expandedOrCollapsedEntries = new Set(state.expanded);
  }

  /** The server side of SQL_VIEW_READ_ENTRIES (see sqlViewReadEntriesProcedure). */
  static async readEntriesFor(executor: SqliteExecutor, request: SqlViewReadRequest): Promise<string> {
    const index = new SqlViewIndex(executor, request.viewId, request.layout);
    // The path is read anew here: a navigator below a category starts from that category again.
    const top = request.state.top?.entry;
    const rootEntry = top ? SqlViewEntry.fromArgs(top) : undefined;
    const navigator = new SqlViewNavigator(index, executor, { ...request.options, rootEntry });
    navigator.importState(request.state);
    const entries = (await navigator.readEntries(request.read)) as SqlViewEntry[];
    return encodeViewValues({ state: navigator.exportState(), entries: entries.map((entry) => entry.toArgs()) });
  }

  // ===== Children and documents in view order =====

  private async parentFor(entry: ViewEntry | null): Promise<ParentNode> {
    if (!entry) return this.topNode();
    if (entry instanceof SqlViewEntry) return this.asParent(entry);
    const found = await this.getPos(entry.getPositionStr());
    if (!found) throw new Error(`View entry ${entry.getPositionStr()} is not in this view`);
    return this.asParent(found as SqlViewEntry);
  }

  async childEntries(entry: ViewEntry | null, descending = false): Promise<ViewEntry[]> {
    const children = (await this.allChildren(await this.parentFor(entry))).filter((child) => this.isVisible(child));
    return descending ? children.reverse() : children;
  }

  async childDocuments(entry: ViewEntry | null, descending = false): Promise<ViewEntry[]> {
    return (await this.childEntries(entry, descending)).filter((child) => child.isDocument());
  }

  async childCategories(entry: ViewEntry | null, descending = false): Promise<ViewEntry[]> {
    return (await this.childEntries(entry, descending)).filter((child) => child.isCategory());
  }

  /** Child documents whose first sort column value is in [startKey, endKey] (as the tree compares). */
  async childDocumentsBetween(entry: ViewEntry | null, startKey: unknown, endKey: unknown, descending = false): Promise<ViewEntry[]> {
    const column = this.index.layout.sortColumns[0]?.name;
    return (await this.childDocuments(entry, descending)).filter((child) => {
      const raw = column === undefined ? null : child.getColumnValue(column);
      const value = Array.isArray(raw) ? (raw.length > 0 ? raw[0] : null) : (raw ?? null);
      return compareValues(value, startKey, false) >= 0 && compareValues(value, endKey, false) <= 0;
    });
  }

  /** Child documents whose first sort column value is `key` (exact) or starts with it. */
  async childDocumentsByKey(entry: ViewEntry | null, key: string, isExact: boolean, descending = false): Promise<ViewEntry[]> {
    return this.childDocumentsBetween(entry, key, isExact ? key : key + String.fromCharCode(0xffff), descending);
  }

  /** Child categories whose value is in [startKey, endKey]. */
  async childCategoriesBetween(entry: ViewEntry | null, startKey: unknown, endKey: unknown, descending = false): Promise<ViewEntry[]> {
    return (await this.childCategories(entry, descending)).filter((child) => {
      const value = child.getCategoryValue();
      return compareValues(value, startKey, false) >= 0 && compareValues(value, endKey, false) <= 0;
    });
  }

  /** Child categories whose value is `key` (exact) or starts with it. */
  async childCategoriesByKey(entry: ViewEntry | null, key: string, isExact: boolean, descending = false): Promise<ViewEntry[]> {
    return this.childCategoriesBetween(entry, key, isExact ? key : key + String.fromCharCode(0xffff), descending);
  }

  /** Rows of documents sorted by view position (category path, then sort key). */
  async getSortedDocIdsScoped(scopedDocIds: Set<ScopedDocId>): Promise<ScopedDocId[]> {
    const t = SQL_VIEW_TABLES;
    const found: Array<{ catKey: string; sortKey: string; id: ScopedDocId }> = [];
    for (const scoped of scopedDocIds) {
      const rows = (await this.sql.all(
        `SELECT cat_key, sort_key FROM ${t.row} WHERE view_id = ? AND origin = ? AND doc_id = ?`,
        [this.viewId, scoped.origin, scoped.docId],
      )) as unknown as Array<{ cat_key: string; sort_key: string }>;
      for (const row of rows) found.push({ catKey: row.cat_key, sortKey: row.sort_key, id: scoped });
    }
    const categoriesFirst = this.index.layout.categoriesFirst === true;
    found.sort((a, b) => {
      if (a.catKey === b.catKey) return a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0;
      const order = a.catKey < b.catKey ? -1 : 1;
      // A category's own documents against those of its sub-categories (key prefix = subtree).
      const nested = b.catKey.startsWith(a.catKey) || a.catKey.startsWith(b.catKey);
      return nested && categoriesFirst ? -order : order;
    });
    const seen = new Set<string>();
    const out: ScopedDocId[] = [];
    for (const { id } of found) {
      const key = scopedDocIdKey(id);
      if (!seen.has(key)) {
        seen.add(key);
        out.push({ origin: id.origin, docId: id.docId });
      }
    }
    return out;
  }

  async getSortedDocIds(origin: string, docIds: Set<string>): Promise<string[]> {
    const scoped = new Set([...docIds].map((docId) => ({ origin, docId })));
    return (await this.getSortedDocIdsScoped(scoped)).map((id) => id.docId);
  }

  // ===== Selection =====

  /**
   * Selects an entry. With `selectParentCategories`, the categories above all
   * rows of the document are selected too; they are looked up in SQLite
   * before the next navigation call (selection is synchronous state).
   */
  select(origin: string, docId: string, selectParentCategories = false): this {
    const key = scopedDocIdKey(createScopedDocId(origin, docId));
    if (this.selectAll) this.selectedOrDeselectedEntries.delete(key);
    else this.selectedOrDeselectedEntries.add(key);
    if (selectParentCategories) this.pendingParentSelections.push([origin, docId]);
    return this;
  }

  private async selectParentCategoriesOf(origin: string, docId: string): Promise<void> {
    const rows = (await this.sql.all(
      `SELECT DISTINCT cat_key FROM ${SQL_VIEW_TABLES.row} WHERE view_id = ? AND origin = ? AND doc_id = ?`,
      [this.viewId, origin, docId],
    )) as unknown as Array<{ cat_key: string }>;
    for (const { cat_key } of rows) {
      let key = cat_key;
      while (key !== "") {
        const category = (await this.sql.get(
          `SELECT cat_id, parent_key FROM ${SQL_VIEW_TABLES.cat} WHERE view_id = ? AND cat_key = ?`,
          [this.viewId, key],
        )) as { cat_id: string; parent_key: string } | undefined;
        if (!category) break;
        this.select(ORIGIN_VIRTUALVIEW, category.cat_id);
        key = category.parent_key;
      }
    }
  }

  deselect(origin: string, docId: string): this {
    const key = scopedDocIdKey(createScopedDocId(origin, docId));
    if (this.selectAll) this.selectedOrDeselectedEntries.add(key);
    else this.selectedOrDeselectedEntries.delete(key);
    return this;
  }
  selectAllEntries(): this {
    this.selectedOrDeselectedEntries.clear();
    this.selectAll = true;
    return this;
  }
  deselectAllEntries(): this {
    this.selectedOrDeselectedEntries.clear();
    this.selectAll = false;
    return this;
  }
  isSelected(origin: string, docId: string): boolean {
    const key = scopedDocIdKey(createScopedDocId(origin, docId));
    return this.selectAll ? !this.selectedOrDeselectedEntries.has(key) : this.selectedOrDeselectedEntries.has(key);
  }
  isSelectAllByDefault(): boolean {
    return this.selectAll;
  }
  isDeselectAllByDefault(): boolean {
    return !this.selectAll;
  }
  getSelectedOrDeselectedEntries(): Set<string> {
    return new Set(this.selectedOrDeselectedEntries);
  }
  setSelectedOrDeselectedEntries(entries: Set<string>): this {
    this.selectedOrDeselectedEntries = new Set(entries);
    return this;
  }

  // ===== Expansion =====

  expand(origin: string, docId: string): this {
    const key = scopedDocIdKey(createScopedDocId(origin, docId));
    if (!this.expandAllByDefault) this.expandedOrCollapsedEntries.add(key);
    else this.expandedOrCollapsedEntries.delete(key);
    return this;
  }
  collapse(origin: string, docId: string): this {
    const key = scopedDocIdKey(createScopedDocId(origin, docId));
    if (this.expandAllByDefault) this.expandedOrCollapsedEntries.add(key);
    else this.expandedOrCollapsedEntries.delete(key);
    return this;
  }
  collapseAll(): this {
    this.expandedOrCollapsedEntries.clear();
    this.expandAllByDefault = false;
    return this;
  }
  expandAll(): this {
    this.expandedOrCollapsedEntries.clear();
    this.expandAllByDefault = true;
    return this;
  }
  expandToLevel(level: number): this {
    this.expandLevel = level;
    return this;
  }
  isExpandAllByDefault(): boolean {
    return this.expandAllByDefault;
  }
  isCollapseAllByDefault(): boolean {
    return !this.expandAllByDefault;
  }
  getExpandLevel(): number {
    return this.expandLevel;
  }
  getExpandedOrCollapsedEntries(): Set<string> {
    return new Set(this.expandedOrCollapsedEntries);
  }
  setExpandedOrCollapsedEntries(entries: Set<string>): this {
    this.expandedOrCollapsedEntries = new Set(entries);
    return this;
  }
}

interface SerializedParent {
  key: string;
  entry: unknown[] | null;
  /** Read by clients of SQL_VIEW_READ_ENTRIES_V1. */
  childrenAreCategories: boolean;
  childCount: number;
  /** Not sent by those clients: then the children are all of one kind. */
  categoryCount?: number;
}

interface NavigatorState {
  top: SerializedParent | null;
  stack: Array<{ parent: SerializedParent; current: unknown[] | null; atEnd: boolean }>;
  selectAll: boolean;
  selected: string[];
  expandAll: boolean;
  expandLevel: number;
  expanded: string[];
}

/** A page request for SQL_VIEW_READ_ENTRIES. */
export interface SqlViewReadRequest {
  viewId: string;
  layout: ViewRowLayout;
  options: Omit<SqlViewNavigatorOptions, "accessCheck">;
  state: NavigatorState;
  read: ReadEntriesOptions;
}

/**
 * SQL RPC procedure {@link SQL_VIEW_READ_ENTRIES}: reads a page of a view
 * kept in SQLite on the server, with the local executor, so a page costs
 * one round trip instead of one per query. Built into `SqlRpcServer`.
 */
export async function sqlViewReadEntriesProcedure(executor: SqliteExecutor, args: string): Promise<string> {
  const { request } = decodeViewValues(args) as { request: SqlViewReadRequest };
  return SqlViewNavigator.readEntriesFor(executor, request);
}
