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
import { computeViewRows, viewRowTotals, type ViewRow, type ViewRowLayout } from "../viewRows";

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
  /** Documents leaving the view. */
  removals: Iterable<string>;
  /** Documents (re)entering the view with their column values (`decryptionKeyId` optional). */
  additions: Iterable<{ docId: string; values: Record<string, unknown>; decryptionKeyId?: string }>;
}

interface StoredDoc {
  rows: Array<[catKey: string, sortKey: string, levels: number]>;
  totals: Record<string, number>;
}

/** Parent key of a category key: the keys of its path are stored with the row (see addRow). */
type CategoryPathKeys = string[];

export class SqlViewIndex {
  private initialized = false;

  constructor(
    private readonly sql: SqliteExecutor,
    readonly viewId: string,
    readonly layout: ViewRowLayout,
  ) {}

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
    this.initialized = true;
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
    for (const table of Object.values(SQL_VIEW_TABLES)) {
      await this.sql.run(`DELETE FROM ${table} WHERE view_id = ?`, [this.viewId]);
    }
    await this.ensureRoot();
  }

  /** Applies a change batch in one transaction. */
  async applyChanges(batch: ViewChangeBatch): Promise<{ added: number; removed: number }> {
    await this.init();
    const removeIds = new Set<string>(batch.removals);
    const additions = [...batch.additions];
    for (const addition of additions) removeIds.add(addition.docId);
    let added = 0;
    let removed = 0;
    await this.sql.exec("BEGIN IMMEDIATE");
    try {
      for (const docId of removeIds) {
        if (await this.removeDoc(batch.origin, docId)) removed++;
      }
      for (const addition of additions) {
        const rows = computeViewRows(this.layout, batch.origin, addition.docId, addition.values);
        if (rows === null) throw new Error(`View ${this.viewId}: a value of ${addition.docId} cannot be ordered (NaN)`);
        const totals = viewRowTotals(this.layout, addition.values);
        const stored: StoredDoc = { rows: [], totals };
        const cols = encodeViewValues(addition.values);
        for (const row of rows) {
          await this.addRow(row, cols, totals, addition.decryptionKeyId);
          stored.rows.push([row.categoryKey, row.sortKey, row.categories.length]);
        }
        if (rows.length > 0) {
          await this.sql.run(
            `INSERT OR REPLACE INTO ${SQL_VIEW_TABLES.doc} (view_id, origin, doc_id, rows, totals) VALUES (?, ?, ?, ?, ?)`,
            [this.viewId, batch.origin, addition.docId, JSON.stringify(stored.rows.map(([c, s]) => [c, s])), JSON.stringify(totals)],
          );
          added++;
        }
      }
      await this.sql.exec("COMMIT");
    } catch (error) {
      await this.sql.exec("ROLLBACK").catch(() => {});
      throw error;
    }
    return { added, removed };
  }

  /** Keys of the categories above a row, root ('') first. */
  private async pathKeysOf(categoryKey: string): Promise<CategoryPathKeys> {
    const keys: string[] = [];
    let key: string | null = categoryKey;
    while (key !== null) {
      keys.unshift(key);
      if (key === "") break;
      const parent = (await this.sql.get(`SELECT parent_key FROM ${SQL_VIEW_TABLES.cat} WHERE view_id = ? AND cat_key = ?`, [
        this.viewId,
        key,
      ])) as { parent_key: string } | undefined;
      key = parent ? parent.parent_key : null;
    }
    return keys;
  }

  private async addRow(row: ViewRow, cols: string, totals: Record<string, number>, decryptionKeyId?: string): Promise<void> {
    const t = SQL_VIEW_TABLES;
    const inserted = await this.sql.run(
      `INSERT OR IGNORE INTO ${t.row} (view_id, cat_key, sort_key, origin, doc_id, cols, key_id) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [this.viewId, row.categoryKey, row.sortKey, row.origin, row.docId, cols, decryptionKeyId ?? null],
    );
    if (inserted.changes === 0) return;
    // Categories along the path, created on first use.
    const pathKeys: string[] = [""];
    let parentKey = "";
    for (let level = 0; level < row.categories.length; level++) {
      const category = row.categories[level];
      const created = await this.sql.run(
        `INSERT OR IGNORE INTO ${t.cat} (view_id, cat_key, parent_key, level, cat_id, value, col, indent) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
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
      if (created.changes > 0) {
        await this.sql.run(`UPDATE ${t.cat} SET child_cat_count = child_cat_count + 1 WHERE view_id = ? AND cat_key = ?`, [
          this.viewId,
          parentKey,
        ]);
        await this.bumpAncestors(pathKeys, "descendant_cat_count", 1);
      }
      pathKeys.push(category.key);
      parentKey = category.key;
    }
    await this.sql.run(`UPDATE ${t.cat} SET child_doc_count = child_doc_count + 1 WHERE view_id = ? AND cat_key = ?`, [
      this.viewId,
      parentKey,
    ]);
    await this.bumpAncestors(pathKeys, "descendant_doc_count", 1);
    await this.addTotals(pathKeys, totals, 1);
  }

  private async bumpAncestors(pathKeys: string[], column: "descendant_cat_count" | "descendant_doc_count", delta: number) {
    const placeholders = pathKeys.map(() => "?").join(", ");
    await this.sql.run(
      `UPDATE ${SQL_VIEW_TABLES.cat} SET ${column} = ${column} + ? WHERE view_id = ? AND cat_key IN (${placeholders})`,
      [delta, this.viewId, ...pathKeys],
    );
  }

  private async addTotals(pathKeys: string[], totals: Record<string, number>, sign: 1 | -1) {
    const names = Object.keys(totals);
    if (names.length === 0) return;
    for (const key of pathKeys) {
      const row = (await this.sql.get(`SELECT totals FROM ${SQL_VIEW_TABLES.cat} WHERE view_id = ? AND cat_key = ?`, [
        this.viewId,
        key,
      ])) as { totals: string } | undefined;
      if (!row) continue;
      const current = JSON.parse(row.totals) as Record<string, number>;
      for (const name of names) {
        const next = (current[name] ?? 0) + sign * totals[name];
        current[name] = next;
      }
      await this.sql.run(`UPDATE ${SQL_VIEW_TABLES.cat} SET totals = ? WHERE view_id = ? AND cat_key = ?`, [
        JSON.stringify(current),
        this.viewId,
        key,
      ]);
    }
  }

  private async removeDoc(origin: string, docId: string): Promise<boolean> {
    const t = SQL_VIEW_TABLES;
    const stored = (await this.sql.get(`SELECT rows, totals FROM ${t.doc} WHERE view_id = ? AND origin = ? AND doc_id = ?`, [
      this.viewId,
      origin,
      docId,
    ])) as { rows: string; totals: string } | undefined;
    if (!stored) return false;
    const rows = JSON.parse(stored.rows) as Array<[string, string]>;
    const totals = JSON.parse(stored.totals) as Record<string, number>;
    for (const [categoryKey, sortKey] of rows) {
      await this.sql.run(`DELETE FROM ${t.row} WHERE view_id = ? AND cat_key = ? AND sort_key = ?`, [this.viewId, categoryKey, sortKey]);
      const pathKeys = await this.pathKeysOf(categoryKey);
      await this.sql.run(`UPDATE ${t.cat} SET child_doc_count = child_doc_count - 1 WHERE view_id = ? AND cat_key = ?`, [
        this.viewId,
        categoryKey,
      ]);
      await this.bumpAncestors(pathKeys, "descendant_doc_count", -1);
      await this.addTotals(pathKeys, totals, -1);
      // Categories left empty go, bottom up (not the root).
      for (let i = pathKeys.length - 1; i > 0; i--) {
        const key = pathKeys[i];
        const counts = (await this.sql.get(
          `SELECT child_cat_count + child_doc_count AS children FROM ${t.cat} WHERE view_id = ? AND cat_key = ?`,
          [this.viewId, key],
        )) as { children: number } | undefined;
        if (!counts || counts.children > 0) break;
        await this.sql.run(`DELETE FROM ${t.cat} WHERE view_id = ? AND cat_key = ?`, [this.viewId, key]);
        await this.sql.run(`UPDATE ${t.cat} SET child_cat_count = child_cat_count - 1 WHERE view_id = ? AND cat_key = ?`, [
          this.viewId,
          pathKeys[i - 1],
        ]);
        await this.bumpAncestors(pathKeys.slice(0, i), "descendant_cat_count", -1);
      }
    }
    await this.sql.run(`DELETE FROM ${t.doc} WHERE view_id = ? AND origin = ? AND doc_id = ?`, [this.viewId, origin, docId]);
    return true;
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
