/**
 * A view kept in SQLite (B6 of the 1M documents plan): its rows, categories
 * and counts in tables of the local index database, maintained per change
 * batch like the tree of a {@link VirtualView}, but without holding the view
 * in memory.
 *
 * Tables (one set for all views, `view_id` tells them apart):
 * - `mdb_view_row`: one row per document row (a document in two categories
 *   has two), ordered by `(cat_key, sort_key)`, which is the view order
 *   (viewSortKeys.ts). `cols` holds the column values.
 * - `mdb_view_cat`: one row per category, plus the root (`cat_key = ''`),
 *   with its counts and totals, kept up to date along the path on every
 *   change. Its `parent_key` index lists children in order.
 * - `mdb_view_doc`: per document, the keys of its rows and what it added to
 *   totals, so a change removes exactly those.
 *
 * The keys order like the tree, so the navigator (SqlViewNavigator) walks
 * the view with keyset queries. Positions ("1.2.3") are counted on demand.
 */
import type { SqliteExecutor } from "../../../appendonlystores/sqlite/SqliteDriver";
import { computeViewRows, viewRowLayout, viewRowTotals, type ViewRowLayout } from "../viewRows";

export const SQL_VIEW_TABLES = {
  row: "mdb_view_row",
  cat: "mdb_view_cat",
  doc: "mdb_view_doc",
  meta: "mdb_view_meta",
} as const;

/** Column values in a cell: JSON, with dates tagged so they come back as dates. */
export function encodeViewValues(values: Record<string, unknown>): string {
  return JSON.stringify(values, function (key, value) {
    const raw = (this as Record<string, unknown>)[key];
    return raw instanceof Date ? { $date: raw.getTime() } : value;
  });
}

export function decodeViewValues(json: string): Record<string, unknown> {
  return JSON.parse(json, (_key, value) =>
    value && typeof value === "object" && typeof (value as { $date?: unknown }).$date === "number" && Object.keys(value).length === 1
      ? new Date((value as { $date: number }).$date)
      : value,
  ) as Record<string, unknown>;
}

/** Stable id of a category: the same for the same path on every build. */
export function viewCategoryId(categoryKey: string): string {
  // FNV-1a, 2 × 32 bit
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < categoryKey.length; i++) {
    const c = categoryKey.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x01000193 ^ 0x5bd1e995) >>> 0;
  }
  return `cat_${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

export interface ViewChangeBatch {
  origin: string;
  /** Remove every row of this origin first (a provider rescanning from the start). */
  reset?: boolean;
  /** Documents leaving the view. */
  removals: Iterable<string>;
  /** Documents (re)entering the view with their column values (`decryptionKeyId` optional). */
  additions: Iterable<{ docId: string; values: Record<string, unknown>; decryptionKeyId?: string }>;
  /** Written with the change, as `writeState` does. */
  state?: unknown;
}

/** A stored row of a document: its keys and the keys of its category path (root '' first). */
type StoredRow = [catKey: string, sortKey: string, pathKeys: string[]];

/** Changes to one category's counts and totals within a batch. */
interface CategoryDelta {
  childCat: number;
  childDoc: number;
  descCat: number;
  descDoc: number;
  totals: Record<string, number>;
}

export class SqlViewIndex {
  private initialized = false;
  /** Counts the changes made through this index (navigators re-read what they hold when it moves). */
  private generation = 0;
  /** The state in the table as last written here. */
  private writtenState: string | null = null;

  constructor(
    private readonly sql: SqliteExecutor,
    readonly viewId: string,
    readonly layout: ViewRowLayout,
  ) {}

  /**
   * Moves on every change made through this index: navigators over it
   * compare it with the one they read their path at, and re-read the path.
   * (Changes made through another index object or connection are not seen.)
   */
  getGeneration(): number {
    return this.generation;
  }

  /** The executor the index writes with (the navigator reads with it). */
  getExecutor(): SqliteExecutor {
    return this.sql;
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    const t = SQL_VIEW_TABLES;
    await this.sql.exec(`
      CREATE TABLE IF NOT EXISTS ${t.row} (
        view_id TEXT NOT NULL, cat_key TEXT NOT NULL, sort_key TEXT NOT NULL,
        origin TEXT NOT NULL, doc_id TEXT NOT NULL, cols TEXT NOT NULL, key_id TEXT,
        PRIMARY KEY (view_id, cat_key, sort_key)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS ${t.cat} (
        view_id TEXT NOT NULL, cat_key TEXT NOT NULL, parent_key TEXT NOT NULL, level INTEGER NOT NULL,
        cat_id TEXT NOT NULL, value TEXT NOT NULL, col TEXT NOT NULL, indent INTEGER NOT NULL,
        child_cat_count INTEGER NOT NULL DEFAULT 0, child_doc_count INTEGER NOT NULL DEFAULT 0,
        descendant_cat_count INTEGER NOT NULL DEFAULT 0, descendant_doc_count INTEGER NOT NULL DEFAULT 0,
        totals TEXT NOT NULL DEFAULT '{}',
        PRIMARY KEY (view_id, cat_key)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS ${t.cat}_parent ON ${t.cat} (view_id, parent_key, cat_key);
      CREATE INDEX IF NOT EXISTS ${t.cat}_id ON ${t.cat} (view_id, cat_id);
      CREATE TABLE IF NOT EXISTS ${t.doc} (
        view_id TEXT NOT NULL, origin TEXT NOT NULL, doc_id TEXT NOT NULL, rows TEXT NOT NULL, totals TEXT NOT NULL,
        PRIMARY KEY (view_id, origin, doc_id)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS ${t.meta} (view_id TEXT PRIMARY KEY NOT NULL, state TEXT NOT NULL) WITHOUT ROWID;
    `);
    await this.ensureRoot();
    await this.repairCategoryCounts();
    this.initialized = true;
  }

  /** The meta row that marks a view whose category counts were checked (see repairCategoryCounts). */
  private countsCheckedId(): string {
    return `${this.viewId}\u0001catcounts`;
  }

  /**
   * Once per stored view: recomputes the category counts of every category
   * from the stored categories. Indexes written through an executor that
   * reports no change counts inside a transaction (SQL RPC: `changes: -1`)
   * before this fix never counted new categories on their parents, so the
   * root of a categorized view had no children and navigators found nothing.
   * The document counts were never affected.
   */
  private async repairCategoryCounts(): Promise<void> {
    const t = SQL_VIEW_TABLES;
    const marker = await this.sql.get(`SELECT state FROM ${t.meta} WHERE view_id = ?`, [this.countsCheckedId()]);
    if (marker) return;
    const rows = (await this.sql.all(
      `SELECT cat_key, parent_key, child_cat_count, descendant_cat_count FROM ${t.cat} WHERE view_id = ?`,
      [this.viewId],
    )) as unknown as Array<{ cat_key: string; parent_key: string; child_cat_count: number; descendant_cat_count: number }>;
    const children = new Map<string, string[]>();
    for (const row of rows) {
      if (row.cat_key === "") continue;
      const list = children.get(row.parent_key) ?? [];
      list.push(row.cat_key);
      children.set(row.parent_key, list);
    }
    const descendants = new Map<string, number>();
    const countDescendants = (key: string): number => {
      const known = descendants.get(key);
      if (known !== undefined) return known;
      let count = 0;
      for (const child of children.get(key) ?? []) count += 1 + countDescendants(child);
      descendants.set(key, count);
      return count;
    };
    for (const row of rows) {
      const childCat = children.get(row.cat_key)?.length ?? 0;
      const descCat = countDescendants(row.cat_key);
      if (Number(row.child_cat_count) === childCat && Number(row.descendant_cat_count) === descCat) continue;
      await this.sql.run(`UPDATE ${t.cat} SET child_cat_count = ?, descendant_cat_count = ? WHERE view_id = ? AND cat_key = ?`, [
        childCat,
        descCat,
        this.viewId,
        row.cat_key,
      ]);
    }
    await this.sql.run(`INSERT OR REPLACE INTO ${t.meta} (view_id, state) VALUES (?, ?)`, [this.countsCheckedId(), "1"]);
  }

  private async ensureRoot(): Promise<void> {
    await this.sql.run(
      `INSERT OR IGNORE INTO ${SQL_VIEW_TABLES.cat} (view_id, cat_key, parent_key, level, cat_id, value, col, indent)
       VALUES (?, '', '', -1, 'root', '{"v":null}', '', 0)`,
      [this.viewId],
    );
  }

  /** Deletes the view's rows, categories and state. */
  async clear(): Promise<void> {
    await this.init();
    this.writtenState = null;
    for (const table of Object.values(SQL_VIEW_TABLES)) {
      await this.sql.run(`DELETE FROM ${table} WHERE view_id = ?`, [this.viewId]);
    }
    this.generation++;
    await this.ensureRoot();
  }

  /** Deletes the view entirely (rows, categories, state). */
  async drop(): Promise<void> {
    await this.init();
    this.writtenState = null;
    for (const table of Object.values(SQL_VIEW_TABLES)) {
      await this.sql.run(`DELETE FROM ${table} WHERE view_id = ?`, [this.viewId]);
    }
    await this.sql.run(`DELETE FROM ${SQL_VIEW_TABLES.meta} WHERE view_id = ?`, [this.countsCheckedId()]);
    this.generation++;
    this.initialized = false;
  }

  /**
   * Copy the stored view `sourceViewId` (rows, categories, documents and
   * the providers' state) into this one, when this one holds nothing yet.
   * A draft's view starts this way from the live view (docs/drafts.md): the
   * copy then follows the draft incrementally instead of being built from
   * every document. Returns whether it copied.
   */
  async copyFrom(sourceViewId: string): Promise<boolean> {
    await this.init();
    const t = SQL_VIEW_TABLES;
    if (sourceViewId === this.viewId) return false;
    const own = await this.sql.get(`SELECT state FROM ${t.meta} WHERE view_id = ?`, [this.viewId]);
    if (own) return false;
    const source = await this.sql.get(`SELECT state FROM ${t.meta} WHERE view_id = ?`, [sourceViewId]);
    if (!source) return false;
    this.writtenState = null;
    await this.sql.exec("BEGIN IMMEDIATE");
    try {
      for (const table of [t.row, t.cat, t.doc]) {
        await this.sql.run(`DELETE FROM ${table} WHERE view_id = ?`, [this.viewId]);
      }
      await this.sql.run(
        `INSERT INTO ${t.row} (view_id, cat_key, sort_key, origin, doc_id, cols, key_id) ` +
          `SELECT ?, cat_key, sort_key, origin, doc_id, cols, key_id FROM ${t.row} WHERE view_id = ?`,
        [this.viewId, sourceViewId],
      );
      await this.sql.run(
        `INSERT INTO ${t.cat} (view_id, cat_key, parent_key, level, cat_id, value, col, indent, child_cat_count, ` +
          `child_doc_count, descendant_cat_count, descendant_doc_count, totals) ` +
          `SELECT ?, cat_key, parent_key, level, cat_id, value, col, indent, child_cat_count, child_doc_count, ` +
          `descendant_cat_count, descendant_doc_count, totals FROM ${t.cat} WHERE view_id = ?`,
        [this.viewId, sourceViewId],
      );
      await this.sql.run(
        `INSERT INTO ${t.doc} (view_id, origin, doc_id, rows, totals) SELECT ?, origin, doc_id, rows, totals FROM ${t.doc} WHERE view_id = ?`,
        [this.viewId, sourceViewId],
      );
      await this.sql.run(`INSERT OR REPLACE INTO ${t.meta} (view_id, state) VALUES (?, ?)`, [this.viewId, String(source.state)]);
      await this.sql.run(`INSERT OR REPLACE INTO ${t.meta} (view_id, state) VALUES (?, ?)`, [this.countsCheckedId(), "1"]);
      await this.sql.exec("COMMIT");
    } catch (error) {
      await this.sql.exec("ROLLBACK").catch(() => {});
      throw error;
    }
    this.generation++;
    return true;
  }

  /** The id of a view's copy in a draft (see copyFrom and dropDraftViews). */
  static draftViewId(viewId: string, draftId: string): string {
    return `${viewId}@draft:${draftId}`;
  }

  /** Drop every view copy of a draft (after the draft was committed or discarded). */
  static async dropDraftViews(sql: SqliteExecutor, draftId: string): Promise<number> {
    const suffix = `@draft:${draftId}`;
    const ids = (await SqlViewIndex.listViewIds(sql)).filter((id) => id.endsWith(suffix));
    for (const id of ids) await new SqlViewIndex(sql, id, viewRowLayout([], "root")).drop();
    return ids.length;
  }

  /**
   * The ids of the views stored with `sql`, e.g. to drop the views no
   * longer in use (`new SqlViewIndex(sql, id, layout).drop()`, any layout).
   */
  static async listViewIds(sql: SqliteExecutor): Promise<string[]> {
    const table = (await sql.get(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`, [SQL_VIEW_TABLES.cat])) as
      | { name: string }
      | undefined;
    if (!table) return [];
    const rows = (await sql.all(`SELECT DISTINCT view_id FROM ${SQL_VIEW_TABLES.cat} ORDER BY view_id`)) as Array<{ view_id: string }>;
    return rows.map((row) => row.view_id);
  }

  /**
   * Applies a change batch in one transaction. Counts and totals of the
   * categories are collected per batch and written once per category.
   */
  async applyChanges(batch: ViewChangeBatch): Promise<{ added: number; removed: number }> {
    await this.init();
    const t = SQL_VIEW_TABLES;
    const removeIds = new Set<string>(batch.removals);
    if (batch.reset) {
      const all = (await this.sql.all(`SELECT doc_id FROM ${t.doc} WHERE view_id = ? AND origin = ?`, [
        this.viewId,
        batch.origin,
      ])) as unknown as Array<{ doc_id: string }>;
      for (const { doc_id } of all) removeIds.add(doc_id);
    }
    const additions = [...batch.additions];
    for (const addition of additions) removeIds.add(addition.docId);
    const deltas = new Map<string, CategoryDelta>();
    const delta = (key: string): CategoryDelta => {
      let d = deltas.get(key);
      if (!d) {
        d = { childCat: 0, childDoc: 0, descCat: 0, descDoc: 0, totals: {} };
        deltas.set(key, d);
      }
      return d;
    };
    const addTotals = (pathKeys: readonly string[], totals: Record<string, number>, sign: number) => {
      for (const name of Object.keys(totals)) {
        for (const key of pathKeys) {
          const d = delta(key);
          d.totals[name] = (d.totals[name] ?? 0) + sign * totals[name];
        }
      }
    };
    /** Categories known to exist in this batch (created or seen). */
    const knownCategories = new Set<string>([""]);
    let added = 0;
    let removed = 0;
    await this.sql.exec("BEGIN IMMEDIATE");
    try {
      // Removals: the rows the document made, with the keys of their paths.
      for (const docId of removeIds) {
        const stored = (await this.sql.get(`SELECT rows, totals FROM ${t.doc} WHERE view_id = ? AND origin = ? AND doc_id = ?`, [
          this.viewId,
          batch.origin,
          docId,
        ])) as { rows: string; totals: string } | undefined;
        if (!stored) continue;
        const rows = JSON.parse(stored.rows) as StoredRow[];
        const totals = JSON.parse(stored.totals) as Record<string, number>;
        for (const [categoryKey, sortKey, pathKeys] of rows) {
          await this.sql.run(`DELETE FROM ${t.row} WHERE view_id = ? AND cat_key = ? AND sort_key = ?`, [
            this.viewId,
            categoryKey,
            sortKey,
          ]);
          delta(categoryKey).childDoc--;
          for (const key of pathKeys) delta(key).descDoc--;
          addTotals(pathKeys, totals, -1);
        }
        await this.sql.run(`DELETE FROM ${t.doc} WHERE view_id = ? AND origin = ? AND doc_id = ?`, [this.viewId, batch.origin, docId]);
        removed++;
      }

      // Additions.
      for (const addition of additions) {
        const rows = computeViewRows(this.layout, batch.origin, addition.docId, addition.values);
        if (rows === null) throw new Error(`View ${this.viewId}: a value of ${addition.docId} cannot be ordered (NaN)`);
        if (rows.length === 0) continue;
        const totals = viewRowTotals(this.layout, addition.values);
        const cols = encodeViewValues(addition.values);
        const stored: StoredRow[] = [];
        for (const row of rows) {
          await this.sql.run(
            `INSERT OR REPLACE INTO ${t.row} (view_id, cat_key, sort_key, origin, doc_id, cols, key_id) VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [this.viewId, row.categoryKey, row.sortKey, row.origin, row.docId, cols, addition.decryptionKeyId ?? null],
          );
          const pathKeys = [""];
          let parentKey = "";
          for (let level = 0; level < row.categories.length; level++) {
            const category = row.categories[level];
            if (!knownCategories.has(category.key)) {
              // Asked before inserting: inside a transaction an SQL RPC executor reports no change counts.
              const exists = await this.sql.get(`SELECT 1 AS present FROM ${t.cat} WHERE view_id = ? AND cat_key = ?`, [
                this.viewId,
                category.key,
              ]);
              if (!exists) {
                await this.sql.run(
                  `INSERT INTO ${t.cat} (view_id, cat_key, parent_key, level, cat_id, value, col, indent) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                  [
                    this.viewId,
                    category.key,
                    parentKey,
                    level,
                    viewCategoryId(category.key),
                    encodeViewValues({ v: category.value }),
                    category.column,
                    category.indent,
                  ],
                );
                delta(parentKey).childCat++;
                for (const key of pathKeys) delta(key).descCat++;
              }
              knownCategories.add(category.key);
            }
            pathKeys.push(category.key);
            parentKey = category.key;
          }
          delta(row.categoryKey).childDoc++;
          for (const key of pathKeys) delta(key).descDoc++;
          addTotals(pathKeys, totals, 1);
          stored.push([row.categoryKey, row.sortKey, pathKeys]);
        }
        await this.sql.run(
          `INSERT OR REPLACE INTO ${t.doc} (view_id, origin, doc_id, rows, totals) VALUES (?, ?, ?, ?, ?)`,
          [this.viewId, batch.origin, addition.docId, JSON.stringify(stored), JSON.stringify(totals)],
        );
        added++;
      }

      await this.writeDeltas(deltas);
      if (removed > 0) await this.removeEmptyCategories([...deltas.keys()].filter((key) => key !== ""));
      if (batch.state !== undefined) await this.writeState(batch.state);
      await this.sql.exec("COMMIT");
    } catch (error) {
      this.writtenState = null;
      await this.sql.exec("ROLLBACK").catch(() => {});
      throw error;
    }
    this.generation++;
    return { added, removed };
  }

  private async writeDeltas(deltas: Map<string, CategoryDelta>): Promise<void> {
    const t = SQL_VIEW_TABLES;
    for (const [key, d] of deltas) {
      const names = Object.keys(d.totals);
      let totalsJson: string | null = null;
      if (names.length > 0) {
        const row = (await this.sql.get(`SELECT totals FROM ${t.cat} WHERE view_id = ? AND cat_key = ?`, [this.viewId, key])) as
          | { totals: string }
          | undefined;
        if (row) {
          const current = JSON.parse(row.totals) as Record<string, number>;
          for (const name of names) current[name] = (current[name] ?? 0) + d.totals[name];
          totalsJson = JSON.stringify(current);
        }
      }
      if (d.childCat === 0 && d.childDoc === 0 && d.descCat === 0 && d.descDoc === 0 && totalsJson === null) continue;
      await this.sql.run(
        `UPDATE ${t.cat} SET child_cat_count = child_cat_count + ?, child_doc_count = child_doc_count + ?,
           descendant_cat_count = descendant_cat_count + ?, descendant_doc_count = descendant_doc_count + ?,
           totals = COALESCE(?, totals)
         WHERE view_id = ? AND cat_key = ?`,
        [d.childCat, d.childDoc, d.descCat, d.descDoc, totalsJson, this.viewId, key],
      );
    }
  }

  /** Deletes categories left without children, bottom up, and updates their ancestors. */
  private async removeEmptyCategories(candidates: string[]): Promise<void> {
    const t = SQL_VIEW_TABLES;
    // Deepest first: a parent empties only after its last child category went.
    const queue = [...new Set(candidates)].sort((a, b) => b.length - a.length);
    while (queue.length > 0) {
      const key = queue.shift()!;
      const category = (await this.sql.get(
        `SELECT parent_key, child_cat_count + child_doc_count AS children FROM ${t.cat} WHERE view_id = ? AND cat_key = ?`,
        [this.viewId, key],
      )) as { parent_key: string; children: number } | undefined;
      if (!category || Number(category.children) > 0) continue;
      await this.sql.run(`DELETE FROM ${t.cat} WHERE view_id = ? AND cat_key = ?`, [this.viewId, key]);
      await this.sql.run(`UPDATE ${t.cat} SET child_cat_count = child_cat_count - 1 WHERE view_id = ? AND cat_key = ?`, [
        this.viewId,
        category.parent_key,
      ]);
      // Every ancestor (the parent chain up to the root) counts one category less.
      let ancestor: string | null = category.parent_key;
      while (ancestor !== null) {
        const row = (await this.sql.get(`SELECT parent_key FROM ${t.cat} WHERE view_id = ? AND cat_key = ?`, [this.viewId, ancestor])) as
          | { parent_key: string }
          | undefined;
        await this.sql.run(`UPDATE ${t.cat} SET descendant_cat_count = descendant_cat_count - 1 WHERE view_id = ? AND cat_key = ?`, [
          this.viewId,
          ancestor,
        ]);
        ancestor = ancestor === "" || !row ? null : row.parent_key;
      }
      if (category.parent_key !== "" && !queue.includes(category.parent_key)) {
        queue.push(category.parent_key);
        queue.sort((a, b) => b.length - a.length);
      }
    }
  }

  /** Stored state of the view's data providers (cursors), see VirtualView.useSqlIndex. */
  async readState(): Promise<unknown | null> {
    await this.init();
    const row = (await this.sql.get(`SELECT state FROM ${SQL_VIEW_TABLES.meta} WHERE view_id = ?`, [this.viewId])) as
      | { state: string }
      | undefined;
    return row ? (JSON.parse(row.state) as unknown) : null;
  }

  async writeState(state: unknown): Promise<void> {
    await this.init();
    const json = JSON.stringify(state);
    // Unchanged after a stopped run, for example: no commit for nothing.
    if (json === this.writtenState) return;
    this.writtenState = null;
    await this.sql.run(`INSERT OR REPLACE INTO ${SQL_VIEW_TABLES.meta} (view_id, state) VALUES (?, ?)`, [this.viewId, json]);
    this.writtenState = json;
  }

  /** Removes the documents of an origin that were encrypted with a key (key revoked). */
  async purgeByDecryptionKeyId(origin: string, decryptionKeyId: string): Promise<number> {
    await this.init();
    const rows = (await this.sql.all(
      `SELECT DISTINCT doc_id FROM ${SQL_VIEW_TABLES.row} WHERE view_id = ? AND origin = ? AND key_id = ?`,
      [this.viewId, origin, decryptionKeyId],
    )) as unknown as Array<{ doc_id: string }>;
    if (rows.length === 0) return 0;
    const { removed } = await this.applyChanges({ origin, removals: rows.map((row) => row.doc_id), additions: [] });
    return removed;
  }

  /** Number of document rows. */
  async countRows(): Promise<number> {
    await this.init();
    const row = (await this.sql.get(`SELECT descendant_doc_count AS n FROM ${SQL_VIEW_TABLES.cat} WHERE view_id = ? AND cat_key = ''`, [
      this.viewId,
    ])) as { n: number } | undefined;
    return Number(row?.n ?? 0);
  }

  // ===== Reads (for the navigator and tests) =====

  /** A category row (the root for ''). */
  async getCategory(categoryKey: string): Promise<SqlViewCategory | null> {
    await this.init();
    const row = (await this.sql.get(`SELECT * FROM ${SQL_VIEW_TABLES.cat} WHERE view_id = ? AND cat_key = ?`, [
      this.viewId,
      categoryKey,
    ])) as RawCategory | undefined;
    return row ? toCategory(row) : null;
  }

  /** All categories in key order (tests, small views). */
  async listCategories(): Promise<SqlViewCategory[]> {
    await this.init();
    const rows = (await this.sql.all(`SELECT * FROM ${SQL_VIEW_TABLES.cat} WHERE view_id = ? AND cat_key <> '' ORDER BY cat_key`, [
      this.viewId,
    ])) as unknown as RawCategory[];
    return rows.map(toCategory);
  }

  /** All document rows in view order (tests, small views). */
  async listRows(): Promise<SqlViewRow[]> {
    await this.init();
    const rows = (await this.sql.all(
      `SELECT cat_key, sort_key, origin, doc_id, cols, key_id FROM ${SQL_VIEW_TABLES.row} WHERE view_id = ? ORDER BY cat_key, sort_key`,
      [this.viewId],
    )) as unknown as RawRow[];
    return rows.map(toRow);
  }
}

interface RawCategory {
  cat_key: string;
  parent_key: string;
  level: number;
  cat_id: string;
  value: string;
  col: string;
  indent: number;
  child_cat_count: number;
  child_doc_count: number;
  descendant_cat_count: number;
  descendant_doc_count: number;
  totals: string;
}

interface RawRow {
  cat_key: string;
  sort_key: string;
  origin: string;
  doc_id: string;
  cols: string;
  key_id: string | null;
}

export interface SqlViewCategory {
  key: string;
  parentKey: string;
  level: number;
  id: string;
  value: unknown;
  column: string;
  indent: number;
  childCategoryCount: number;
  childDocumentCount: number;
  descendantCategoryCount: number;
  descendantDocumentCount: number;
  totals: Record<string, number>;
}

export interface SqlViewRow {
  categoryKey: string;
  sortKey: string;
  origin: string;
  docId: string;
  values: Record<string, unknown>;
  decryptionKeyId?: string;
}

function toCategory(row: RawCategory): SqlViewCategory {
  return {
    key: row.cat_key,
    parentKey: row.parent_key,
    level: Number(row.level),
    id: row.cat_id,
    value: decodeViewValues(row.value).v ?? null,
    column: row.col,
    indent: Number(row.indent),
    childCategoryCount: Number(row.child_cat_count),
    childDocumentCount: Number(row.child_doc_count),
    descendantCategoryCount: Number(row.descendant_cat_count),
    descendantDocumentCount: Number(row.descendant_doc_count),
    totals: JSON.parse(row.totals) as Record<string, number>,
  };
}

function toRow(row: RawRow): SqlViewRow {
  return {
    categoryKey: row.cat_key,
    sortKey: row.sort_key,
    origin: row.origin,
    docId: row.doc_id,
    values: decodeViewValues(row.cols),
    ...(row.key_id ? { decryptionKeyId: row.key_id } : {}),
  };
}
