import type { SqliteExecutor, SqliteValue } from "../appendonlystores/sqlite/SqliteDriver";
import { listCacheIds, putCacheRecords, type LocalCacheRecord, type LocalCacheStore } from "./LocalCacheStore";
import { getDocStateTable } from "./DocStateTable";
import { getSummaryTable } from "./SummaryTable";
import { migrateSchema } from "../appendonlystores/sqlite/sqliteSchema";

/** A vector as it is indexed (see VectorIndex). */
export interface FulltextVectorRow {
  field: string;
  /** How many numbers it has. */
  size: number;
  /** One bit per number. */
  bits: Uint8Array;
  /** One byte per number, after the largest one (32 bits). */
  small: Uint8Array;
}

/**
 * Storage of a full-text index in SQLite FTS5 (see DocumentFullTextIndex):
 * one FTS5 row per document holding its pre-tokenized text, instead of a
 * serialized in-memory engine that is rewritten on every flush.
 *
 * Tokens are produced in JavaScript (the same tokenizer as the in-memory
 * engine, `Intl.Segmenter`), joined by spaces; the FTS5 tokenizer only
 * splits at whitespace. Like the other tables, the rows are not encrypted by
 * MindooDB: the table belongs in an encrypted database (SQLCipher).
 */
export interface FulltextTableWrite {
  /** The index's meta record (cursor, configuration), as JSON. */
  metaJson: string;
  /** Field names in id order (a field's id is its position). */
  fields: string[];
  /** Documents to index, with their token text (see FulltextTable). */
  upserts: Array<[docId: string, tokens: string]>;
  /**
   * The vectors of the documents in `upserts` and `deletes`, which replace
   * the stored ones. Absent when the index has none.
   */
  vectors?: Array<[docId: string, rows: FulltextVectorRow[]]>;
  /** Documents to remove. */
  deletes: string[];
  /** Remove every document of the index first. */
  clearAll: boolean;
}

export interface FulltextTableHit {
  docId: string;
  /** Higher is better (negated FTS5 bm25). */
  score: number;
}

/**
 * The matches of a search as an SQL subquery with the columns `fts_doc_id`
 * and `fts_score` (higher is better), for joining in another query on the
 * same database (see SummaryTable.selectRows). `tables` are the tables it
 * reads: the other query's connection must see them.
 */
export interface FulltextSqlSource {
  sql: string;
  params: SqliteValue[];
  tables: string[];
}

export interface FulltextTable {
  /** The matches of `match` as a subquery (see {@link FulltextSqlSource}); tables that cannot be joined leave it out. */
  sqlSource?(indexKey: string, match: string): Promise<FulltextSqlSource>;
  readMeta(indexKey: string): Promise<{ metaJson: string; fields: string[] } | null>;
  write(indexKey: string, change: FulltextTableWrite): Promise<void>;
  /** Documents matching an FTS5 MATCH expression, best first. */
  search(indexKey: string, match: string, limit?: number): Promise<FulltextTableHit[]>;
  count(indexKey: string): Promise<number>;
  /** The bits of a field's vectors in the order of the document ids, after `afterDocId`. */
  readVectorBits?(
    indexKey: string,
    field: string,
    afterDocId: string | null,
    limit: number,
  ): Promise<Array<{ docId: string; size: number; bits: Uint8Array }>>;
  /** `small` of the vectors these documents have in a field. */
  readVectors?(indexKey: string, field: string, docIds: readonly string[]): Promise<Map<string, Uint8Array>>;
  /** The ids of every document of the index (with text or vectors). */
  listDocIds?(indexKey: string): Promise<string[]>;
  clear(indexKey: string): Promise<void>;
  /** Like {@link clear}, and removes the index's own tables: for an index that is not used again. */
  drop?(indexKey: string): Promise<void>;
  clearAll(): Promise<void>;
  /** Hide these documents of the base index behind the draft index `draftKey` (docs/drafts.md). */
  addMask?(draftKey: string, docIds: readonly string[]): Promise<void>;
  /** Show them again (`null`: every document of `draftKey`). */
  removeMask?(draftKey: string, docIds: readonly string[] | null): Promise<void>;
  /** The documents masked for `draftKey`. */
  listMask?(draftKey: string): Promise<string[]>;
  /**
   * The matches of the base index's source without the documents masked
   * for `draftKey`, plus the draft index's source: a draft's search in SQL.
   * Scores come from each index (bm25 over its own documents).
   */
  overlaySqlSource?(base: FulltextSqlSource | null, draft: FulltextSqlSource | null, draftKey: string): FulltextSqlSource;
}

/** A {@link LocalCacheStore} that also offers a {@link FulltextTable}. */
export interface FulltextCapableCacheStore extends LocalCacheStore {
  getFulltextTable(): FulltextTable | null;
}

export function getFulltextTable(store: LocalCacheStore | null | undefined): FulltextTable | null {
  const capable = store as Partial<FulltextCapableCacheStore> | null | undefined;
  return typeof capable?.getFulltextTable === "function" ? capable.getFulltextTable() : null;
}

/**
 * Adds a {@link FulltextTable} to a cache store. The other tables of `store`
 * (doc state, summary) are kept.
 */
export function withFulltextTable(store: LocalCacheStore, table: FulltextTable): FulltextCapableCacheStore {
  const docStateTable = getDocStateTable(store);
  const summaryTable = getSummaryTable(store);
  return {
    get: (type, id) => store.get(type, id),
    getMany: (type, ids) => store.getMany(type, ids),
    put: (type, id, value) => store.put(type, id, value),
    putMany: (records: LocalCacheRecord[]) => putCacheRecords(store, records),
    delete: (type, id) => store.delete(type, id),
    list: (type) => store.list(type),
    listPrefix: (type: string, prefix: string) => listCacheIds(store, type, prefix),
    clear: async () => {
      await store.clear();
      await table.clearAll();
    },
    getFulltextTable: () => table,
    ...(docStateTable ? { getDocStateTable: () => docStateTable } : {}),
    ...(summaryTable ? { getSummaryTable: () => summaryTable } : {}),
    ...(typeof (store as { getHistoryTable?: unknown }).getHistoryTable === "function"
      ? { getHistoryTable: () => (store as unknown as { getHistoryTable(): unknown }).getHistoryTable() }
      : {}),
  } as FulltextCapableCacheStore;
}

/** Character joining a field id and a token (a private-use character the tokenizer keeps). */
export const FULLTEXT_FIELD_SEPARATOR = "";

/** Short stable name part (FNV-1a). */
function nameHash(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

/** SQLite drivers return blobs as a view or as a buffer. */
function toBytes(value: unknown): Uint8Array {
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  const view = value as ArrayBufferView;
  return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
}

export interface SqliteFulltextTableOptions {
  /** Prefix for the table names, so the tables can share a database. */
  tablePrefix?: string;
  /** See `SqlBackendOptions.explicitTransactions`. */
  explicitTransactions?: boolean;
}

/**
 * {@link FulltextTable} on SQLite FTS5 (in node:sqlite, Expo SQLite,
 * rusqlite `bundled` and SQLCipher). Each index gets an FTS5 table and a
 * table mapping document ids to its rows.
 */
export class SqliteFulltextTable implements FulltextTable {
  private readonly prefix: string;
  private readonly explicitTransactions: boolean;
  private initialized: Promise<void> | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  /** Index tables known to exist. */
  private readonly created = new Set<string>();
  /** Index tables whose vector table is known to exist, or not to. */
  private readonly vectorTables = new Map<string, boolean>();

  constructor(
    private readonly executor: SqliteExecutor,
    options: SqliteFulltextTableOptions = {},
  ) {
    this.prefix = options.tablePrefix ?? "";
    if (!/^[A-Za-z0-9_]*$/.test(this.prefix)) {
      throw new Error(`Invalid SQLite table prefix: ${this.prefix}`);
    }
    this.explicitTransactions = options.explicitTransactions !== false;
  }

  private init(): Promise<void> {
    if (!this.initialized) {
      const p = this.prefix;
      this.initialized = migrateSchema(this.executor, {
        prefix: p,
        component: "fulltext",
        // A cache: indexed again when its format is too new.
        onIncompatible: "reset",
        drop: async (executor) => {
          // Each index: an FTS5 table (dropping it drops its shadow tables)
          // and its doc-id table; then the meta records.
          const tables = (await executor.all(`SELECT name, sql FROM sqlite_master WHERE type = 'table'`)).map((row) => ({
            name: String(row.name),
            sql: String(row.sql ?? ""),
          }));
          const own = (name: string) => name.startsWith(`${p}fts_`);
          for (const table of tables) {
            if (own(table.name) && /^CREATE VIRTUAL TABLE/i.test(table.sql)) {
              await executor.exec(`DROP TABLE IF EXISTS ${table.name}`);
            }
          }
          for (const table of tables) {
            if (own(table.name) && (table.name.endsWith("_doc") || table.name.endsWith("_vec") || table.name === `${p}fts_meta` || table.name === `${p}fts_mask`)) {
              await executor.exec(`DROP TABLE IF EXISTS ${table.name}`);
            }
          }
          this.created.clear();
          this.vectorTables.clear();
        },
        steps: [
          {
            version: 1,
            run: (executor) =>
              executor.exec(`
CREATE TABLE IF NOT EXISTS ${p}fts_meta (
  index_key TEXT PRIMARY KEY NOT NULL,
  meta_json TEXT NOT NULL,
  fields TEXT NOT NULL
);
`),
          },
          {
            version: 2,
            // Documents a draft changed: their base rows are hidden (overlaySqlSource).
            run: (executor) =>
              executor.exec(
                `CREATE TABLE IF NOT EXISTS ${p}fts_mask (index_key TEXT NOT NULL, doc_id TEXT NOT NULL, PRIMARY KEY (index_key, doc_id)) WITHOUT ROWID`,
              ),
          },
        ],
      });
    }
    return this.initialized;
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private names(indexKey: string): { text: string; docs: string } {
    const base = `${this.prefix}fts_${nameHash(indexKey)}`;
    return { text: base, docs: `${base}_doc` };
  }

  private async ensureIndexTables(indexKey: string): Promise<{ text: string; docs: string }> {
    const names = this.names(indexKey);
    if (this.created.has(names.text)) return names;
    await this.executor.exec(
      `CREATE TABLE IF NOT EXISTS ${names.docs} (id INTEGER PRIMARY KEY, doc_id TEXT NOT NULL UNIQUE)`,
    );
    // Tokens are separated by whitespace only: every other character
    // (letters, digits, marks, symbols, punctuation, private use) is part
    // of a token, so FTS5 keeps the JavaScript tokenization.
    const tokenize = `tokenize = "unicode61 remove_diacritics 0 categories 'L* N* M* S* P* Co Cf'"`;
    try {
      // Contentless: the token text is not stored twice (rows are deletable since SQLite 3.43).
      await this.executor.exec(
        `CREATE VIRTUAL TABLE IF NOT EXISTS ${names.text} USING fts5(tokens, content = '', contentless_delete = 1, ${tokenize})`,
      );
    } catch {
      await this.executor.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS ${names.text} USING fts5(tokens, ${tokenize})`);
    }
    this.created.add(names.text);
    return names;
  }

  /** The vector table of an index, or `null` when there is none and `create` is not set. */
  private async vectorTable(names: { text: string }, create: boolean): Promise<string | null> {
    const name = `${names.text}_vec`;
    let exists = this.vectorTables.get(name);
    if (exists === undefined) {
      exists = (await this.executor.get(`SELECT 1 AS n FROM sqlite_master WHERE type = 'table' AND name = ?`, [name])) != null;
    }
    if (!exists && create) {
      await this.executor.exec(
        `CREATE TABLE ${name} (id INTEGER PRIMARY KEY, doc_id TEXT NOT NULL, field TEXT NOT NULL, size INTEGER NOT NULL, bits BLOB NOT NULL, small BLOB NOT NULL)`,
      );
      // Has all that readVectorBits needs, so it does not read the larger rows.
      await this.executor.exec(`CREATE UNIQUE INDEX ${name}_bits ON ${name} (field, doc_id, size, bits)`);
      await this.executor.exec(`CREATE INDEX ${name}_doc_id ON ${name} (doc_id)`);
      exists = true;
    }
    this.vectorTables.set(name, exists);
    return exists ? name : null;
  }

  async readMeta(indexKey: string): Promise<{ metaJson: string; fields: string[] } | null> {
    await this.init();
    const row = await this.enqueue(() =>
      this.executor.get(`SELECT meta_json, fields FROM ${this.prefix}fts_meta WHERE index_key = ?`, [indexKey]),
    );
    return row ? { metaJson: String(row.meta_json), fields: JSON.parse(String(row.fields)) as string[] } : null;
  }

  async write(indexKey: string, change: FulltextTableWrite): Promise<void> {
    await this.init();
    await this.enqueue(async () => {
      const names = await this.ensureIndexTables(indexKey);
      const vectors = await this.vectorTable(names, (change.vectors?.length ?? 0) > 0);
      if (this.explicitTransactions) await this.executor.exec("BEGIN IMMEDIATE");
      try {
        if (vectors) {
          if (change.clearAll) {
            await this.executor.run(`DELETE FROM ${vectors}`);
          } else {
            const changed = [...change.deletes, ...change.upserts.map(([docId]) => docId)];
            for (let i = 0; i < changed.length; i += 400) {
              const chunk = changed.slice(i, i + 400);
              await this.executor.run(`DELETE FROM ${vectors} WHERE doc_id IN (${chunk.map(() => "?").join(", ")})`, chunk);
            }
          }
          for (const [docId, rows] of change.vectors ?? []) {
            for (const row of rows) {
              await this.executor.run(`INSERT INTO ${vectors} (doc_id, field, size, bits, small) VALUES (?, ?, ?, ?, ?)`, [
                docId,
                row.field,
                row.size,
                row.bits,
                row.small,
              ]);
            }
          }
        }
        if (change.clearAll) {
          await this.executor.run(`DELETE FROM ${names.text}`);
          await this.executor.run(`DELETE FROM ${names.docs}`);
        }
        for (const docId of change.deletes) {
          await this.deleteDoc(names, docId);
        }
        // Statements only (no reads), so an executor over a bridge can send
        // the whole write in one round trip.
        for (const [docId, tokens] of change.upserts) {
          await this.deleteDoc(names, docId);
          await this.executor.run(`INSERT INTO ${names.docs} (doc_id) VALUES (?)`, [docId]);
          await this.executor.run(
            `INSERT INTO ${names.text} (rowid, tokens) SELECT id, ? FROM ${names.docs} WHERE doc_id = ?`,
            [tokens, docId],
          );
        }
        await this.executor.run(
          `INSERT OR REPLACE INTO ${this.prefix}fts_meta (index_key, meta_json, fields) VALUES (?, ?, ?)`,
          [indexKey, change.metaJson, JSON.stringify(change.fields)],
        );
        if (this.explicitTransactions) await this.executor.exec("COMMIT");
      } catch (error) {
        if (this.explicitTransactions) await this.executor.exec("ROLLBACK").catch(() => undefined);
        throw error;
      }
    });
  }

  private async deleteDoc(names: { text: string; docs: string }, docId: string): Promise<void> {
    await this.executor.run(`DELETE FROM ${names.text} WHERE rowid IN (SELECT id FROM ${names.docs} WHERE doc_id = ?)`, [docId]);
    await this.executor.run(`DELETE FROM ${names.docs} WHERE doc_id = ?`, [docId]);
  }

  async search(indexKey: string, match: string, limit?: number): Promise<FulltextTableHit[]> {
    await this.init();
    return this.enqueue(async () => {
      const names = await this.ensureIndexTables(indexKey);
      const params: SqliteValue[] = [match];
      let sql =
        `SELECT d.doc_id AS doc_id, bm25(${names.text}) AS rank FROM ${names.text} ` +
        `JOIN ${names.docs} d ON d.id = ${names.text}.rowid WHERE ${names.text} MATCH ? ORDER BY rank`;
      if (limit !== undefined) {
        sql += ` LIMIT ?`;
        params.push(limit);
      }
      const rows = await this.executor.all(sql, params);
      return rows.map((row) => ({ docId: String(row.doc_id), score: -Number(row.rank) }));
    });
  }

  async sqlSource(indexKey: string, match: string): Promise<FulltextSqlSource> {
    await this.init();
    const names = await this.enqueue(() => this.ensureIndexTables(indexKey));
    return {
      // The same score as search(): the negated bm25.
      sql:
        `SELECT d.doc_id AS fts_doc_id, -bm25(${names.text}) AS fts_score FROM ${names.text} ` +
        `JOIN ${names.docs} d ON d.id = ${names.text}.rowid WHERE ${names.text} MATCH ?`,
      params: [match],
      tables: [names.text, names.docs],
    };
  }

  async addMask(draftKey: string, docIds: readonly string[]): Promise<void> {
    if (docIds.length === 0) return;
    await this.init();
    await this.enqueue(async () => {
      for (let i = 0; i < docIds.length; i += 400) {
        const chunk = docIds.slice(i, i + 400);
        await this.executor.run(
          `INSERT OR IGNORE INTO ${this.prefix}fts_mask (index_key, doc_id) VALUES ${chunk.map(() => "(?, ?)").join(", ")}`,
          chunk.flatMap((docId) => [draftKey, docId]),
        );
      }
    });
  }

  async listMask(draftKey: string): Promise<string[]> {
    await this.init();
    const rows = await this.enqueue(() =>
      this.executor.all(`SELECT doc_id FROM ${this.prefix}fts_mask WHERE index_key = ?`, [draftKey]),
    );
    return rows.map((row) => String(row.doc_id));
  }

  async removeMask(draftKey: string, docIds: readonly string[] | null): Promise<void> {
    await this.init();
    await this.enqueue(async () => {
      if (docIds === null) {
        await this.executor.run(`DELETE FROM ${this.prefix}fts_mask WHERE index_key = ?`, [draftKey]);
        return;
      }
      for (let i = 0; i < docIds.length; i += 400) {
        const chunk = docIds.slice(i, i + 400);
        await this.executor.run(
          `DELETE FROM ${this.prefix}fts_mask WHERE index_key = ? AND doc_id IN (${chunk.map(() => "?").join(", ")})`,
          [draftKey, ...chunk],
        );
      }
    });
  }

  overlaySqlSource(base: FulltextSqlSource | null, draft: FulltextSqlSource | null, draftKey: string): FulltextSqlSource {
    const arms: string[] = [];
    const params: SqliteValue[] = [];
    const tables = [`${this.prefix}fts_mask`];
    if (base) {
      arms.push(
        `SELECT fts_doc_id, fts_score FROM (${base.sql}) WHERE fts_doc_id NOT IN ` +
          `(SELECT doc_id FROM ${this.prefix}fts_mask WHERE index_key = ?)`,
      );
      params.push(...base.params, draftKey);
      tables.push(...base.tables);
    }
    if (draft) {
      arms.push(`SELECT fts_doc_id, fts_score FROM (${draft.sql})`);
      params.push(...draft.params);
      tables.push(...draft.tables);
    }
    if (arms.length === 0) {
      return { sql: `SELECT NULL AS fts_doc_id, NULL AS fts_score WHERE 0`, params: [], tables };
    }
    return { sql: arms.join(" UNION ALL "), params, tables };
  }

  async count(indexKey: string): Promise<number> {
    await this.init();
    return this.enqueue(async () => {
      const names = await this.ensureIndexTables(indexKey);
      const row = await this.executor.get(`SELECT count(*) AS n FROM ${names.docs}`);
      return Number(row?.n ?? 0);
    });
  }

  async readVectorBits(
    indexKey: string,
    field: string,
    afterDocId: string | null,
    limit: number,
  ): Promise<Array<{ docId: string; size: number; bits: Uint8Array }>> {
    await this.init();
    return this.enqueue(async () => {
      const table = await this.vectorTable(await this.ensureIndexTables(indexKey), false);
      if (!table) return [];
      const rows = await this.executor.all(
        `SELECT doc_id, size, bits FROM ${table} WHERE field = ?${afterDocId === null ? "" : " AND doc_id > ?"} ORDER BY doc_id LIMIT ?`,
        afterDocId === null ? [field, limit] : [field, afterDocId, limit],
      );
      return rows.map((row) => ({ docId: String(row.doc_id), size: Number(row.size), bits: toBytes(row.bits) }));
    });
  }

  async readVectors(indexKey: string, field: string, docIds: readonly string[]): Promise<Map<string, Uint8Array>> {
    await this.init();
    return this.enqueue(async () => {
      const found = new Map<string, Uint8Array>();
      const table = await this.vectorTable(await this.ensureIndexTables(indexKey), false);
      if (!table) return found;
      for (let i = 0; i < docIds.length; i += 400) {
        const chunk = docIds.slice(i, i + 400);
        const rows = await this.executor.all(
          `SELECT doc_id, small FROM ${table} WHERE field = ? AND doc_id IN (${chunk.map(() => "?").join(", ")})`,
          [field, ...chunk],
        );
        for (const row of rows) found.set(String(row.doc_id), toBytes(row.small));
      }
      return found;
    });
  }

  async clear(indexKey: string): Promise<void> {
    await this.init();
    await this.enqueue(async () => {
      const names = await this.ensureIndexTables(indexKey);
      const vectors = await this.vectorTable(names, false);
      if (vectors) await this.executor.run(`DELETE FROM ${vectors}`);
      await this.executor.run(`DELETE FROM ${names.text}`);
      await this.executor.run(`DELETE FROM ${names.docs}`);
      await this.executor.run(`DELETE FROM ${this.prefix}fts_meta WHERE index_key = ?`, [indexKey]);
      await this.executor.run(`DELETE FROM ${this.prefix}fts_mask WHERE index_key = ?`, [indexKey]);
    });
  }

  async listDocIds(indexKey: string): Promise<string[]> {
    await this.init();
    return this.enqueue(async () => {
      const names = await this.ensureIndexTables(indexKey);
      const vectors = await this.vectorTable(names, false);
      const rows = await this.executor.all(
        `SELECT doc_id FROM ${names.docs}${vectors ? ` UNION SELECT doc_id FROM ${vectors}` : ""}`,
      );
      return rows.map((row) => String(row.doc_id));
    });
  }

  async drop(indexKey: string): Promise<void> {
    await this.init();
    await this.enqueue(async () => {
      const names = this.names(indexKey);
      this.created.delete(names.text);
      this.vectorTables.delete(`${names.text}_vec`);
      // The meta record first: without it an index starts empty, should a later statement fail.
      await this.executor.run(`DELETE FROM ${this.prefix}fts_meta WHERE index_key = ?`, [indexKey]);
      await this.executor.run(`DELETE FROM ${this.prefix}fts_mask WHERE index_key = ?`, [indexKey]);
      for (const table of [`${names.text}_vec`, names.docs, names.text]) {
        await this.executor.exec(`DROP TABLE IF EXISTS ${table}`);
      }
    });
  }

  async clearAll(): Promise<void> {
    await this.init();
    await this.enqueue(async () => {
      const keys = (await this.executor.all(`SELECT index_key FROM ${this.prefix}fts_meta`)).map((row) => String(row.index_key));
      for (const key of keys) {
        const names = await this.ensureIndexTables(key);
        const vectors = await this.vectorTable(names, false);
        if (vectors) await this.executor.run(`DELETE FROM ${vectors}`);
        await this.executor.run(`DELETE FROM ${names.text}`);
        await this.executor.run(`DELETE FROM ${names.docs}`);
      }
      await this.executor.run(`DELETE FROM ${this.prefix}fts_meta`);
      await this.executor.run(`DELETE FROM ${this.prefix}fts_mask`);
    });
  }
}
