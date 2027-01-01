import type { SqliteExecutor, SqliteValue } from "../appendonlystores/sqlite/SqliteDriver";
import { listCacheIds, putCacheRecords, type LocalCacheRecord, type LocalCacheStore } from "./LocalCacheStore";
import { migrateSchema } from "../appendonlystores/sqlite/sqliteSchema";
import { getDocStateTable } from "./DocStateTable";
import { summaryFieldPathLiteral, type DocumentSummaryEntry } from "../indexing/summary/types";
import { collationKey, type CollationName } from "../collation/collationKey";
import { deviceCollation, EMPTY_SORT_KEY, summarySortKey } from "../indexing/summary/summarySortKey";

/**
 * SQL of an indexed field: the `last_modified` column, or the field's sort
 * key. Query SQL must use the same expression for SQLite to use the index.
 */
export function summaryIndexColumn(field: string): string {
  return field === "_lastModified" ? "last_modified" : `json_extract(sort_keys, ${summaryFieldPathLiteral(field)})`;
}

/**
 * SQL of an indexed field's stored value, for `eq` lookups: an index on it
 * answers an exact match (and counts it) without reading the rows.
 */
export function summaryValueColumn(field: string): string {
  return field === "_lastModified" ? "last_modified" : `json_extract(fields, ${summaryFieldPathLiteral(field)})`;
}

/** An entry from a `summary_row` row. */
function decodeEntry(row: Record<string, unknown>): DocumentSummaryEntry {
  const entry: DocumentSummaryEntry = {
    docId: String(row.doc_id),
    fields: JSON.parse(String(row.fields)) as Record<string, unknown>,
    lastModified: Number(row.last_modified),
    changeSeq: Number(row.change_seq),
    decryptionKeyId: row.key_id === null || row.key_id === undefined ? null : String(row.key_id),
  };
  if (row.update_seq !== null && row.update_seq !== undefined) entry.updateSeq = Number(row.update_seq);
  return entry;
}

/** Short stable name part for an index (FNV-1a of its columns). */
function indexNameHash(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

/**
 * Row storage for the summary buffer (see DocumentSummaryStore): one row per
 * document with its summary fields, instead of encrypted bucket snapshots
 * and journal segments. Queries can then filter and sort in SQL (see
 * `summarySql.ts`) instead of scanning every entry in JavaScript.
 *
 * The rows are not encrypted by MindooDB: the table belongs in an encrypted
 * database (SQLCipher) on devices, like the {@link DocStateTable}.
 */
export interface SummaryTableWrite {
  /** The summary's meta record (cursor, configuration, sequences), as JSON. */
  metaJson: string;
  /** Entries to insert or replace. */
  upserts: DocumentSummaryEntry[];
  /** Documents whose rows are removed. */
  deletes: string[];
  /** Remove every other row of the summary first. */
  replaceAll: boolean;
  /** Fields whose sort keys the rows carry (the same for every write of the rows). */
  sortFields: string[];
  /** Indexes of the summary: lists of fields (`_lastModified` for the column). */
  indexes: string[][];
}

/** A filter and order compiled to SQL over the table's columns (see summarySql.ts). */
export interface SummaryTableSelect {
  /** SQL condition (no `WHERE`), or `null` for every row. */
  where: string | null;
  params: SqliteValue[];
  /** SQL `ORDER BY` terms, or `null` for no particular order. */
  orderBy: string | null;
  limit?: number;
  offset?: number;
  /**
   * Only the rows of documents in this subquery (columns `fts_doc_id`,
   * `fts_score`: the matches of a full-text search, see
   * FulltextTable.sqlSource). `where` and `orderBy` may then use
   * `fts_score`.
   */
  text?: { sql: string; params: SqliteValue[] };
  /**
   * Rows of several summaries of this table instead of the one the call
   * names (queries across databases). `where` and `orderBy` may use the
   * `summary_key` column; selectRows reports each row's summary.
   */
  summaryKeys?: readonly string[];
}

export interface SummaryTable {
  /** Collation of the stored sort keys. */
  readonly collation: CollationName;
  /**
   * The meta record, or `null` when the summary has no rows here, with the
   * `sortFields` the rows carry keys for. `null` sort fields: the keys were
   * written with another collation (the device locale changed) and must be
   * rewritten before queries can use them.
   */
  readMeta(summaryKey: string): Promise<{ metaJson: string; sortFields: string[] | null } | null>;
  /** Up to `limit` entries ordered by document id, after `afterDocId` (`null` = from the start). */
  readEntries(summaryKey: string, afterDocId: string | null, limit: number): Promise<DocumentSummaryEntry[]>;
  /** The entries of those `docIds` that have a row (in no particular order). */
  readEntriesByIds(summaryKey: string, docIds: readonly string[]): Promise<DocumentSummaryEntry[]>;
  /**
   * Up to `limit` entries in write order (`updateSeq`, then document id),
   * after the position `after` (`null` = from the start). Rows without a
   * sequence are left out (see {@link countWithoutSeq}).
   */
  readEntriesBySeq?(
    summaryKey: string,
    after: { seq: number; docId: string } | null,
    limit: number,
    /** Only rows matching this condition (SQL over the row table, see summarySql.ts). */
    where?: { sql: string; params: SqliteValue[] } | null,
  ): Promise<DocumentSummaryEntry[]>;
  /** Number of rows without a write sequence (written by an older version). */
  countWithoutSeq?(summaryKey: string): Promise<number>;
  /** Keys of the summaries stored here that start with `prefix`. */
  listKeys?(prefix: string): Promise<string[]>;
  write(summaryKey: string, change: SummaryTableWrite): Promise<void>;
  /** Document ids of the rows matching `select`, in its order. */
  selectDocIds(summaryKey: string, select: SummaryTableSelect): Promise<string[]>;
  /** As selectDocIds, with each row's full-text score when `select.text` is given. */
  selectRows?(summaryKey: string, select: SummaryTableSelect): Promise<Array<{ docId: string; score?: number; summaryKey?: string }>>;
  /**
   * Groups of the rows matching `where` (see summarySql
   * compileAggregateFields): per group its key parts (JSON type and value
   * per group source), the number of documents and, per total expression,
   * its sum, minimum, maximum and count of non-NULL values.
   */
  aggregate?(
    summaryKey: string,
    select: { where: string | null; params: SqliteValue[]; sources: string[]; totals: string[] },
  ): Promise<Array<{ key: Array<{ type: string; value: unknown }>; count: number; totals: Array<{ sum: number | null; min: number | null; max: number | null; n: number }> }>>;
  /** Whether queries of this table see these tables (the same database), e.g. a full-text index's. */
  canJoin?(tables: readonly string[]): Promise<boolean>;
  /** Number of rows matching `select.where`. */
  count(summaryKey: string, select: SummaryTableSelect): Promise<number>;
  clear(summaryKey: string): Promise<void>;
  clearAll(): Promise<void>;
  /** The query plan for `select`, one line per step (for tests and benchmarks). */
  explain?(summaryKey: string, select: SummaryTableSelect): Promise<string[]>;
  /**
   * Make `virtualKey` read as the rows of `baseKey` without the documents
   * masked for `draftKey`, plus the rows of `draftKey` (a draft's summary,
   * docs/drafts.md). Selects, counts and aggregates accept `virtualKey`
   * like a stored summary; nothing is written under it. In-process only.
   */
  registerOverlay?(virtualKey: string, baseKey: string, draftKey: string): void;
  /** Hide the base rows of these documents behind the draft `draftKey` (idempotent). */
  addMask?(draftKey: string, docIds: readonly string[]): Promise<void>;
  /** Show the base rows of these documents again (`null`: every document of `draftKey`). */
  removeMask?(draftKey: string, docIds: readonly string[] | null): Promise<void>;
  /** The documents masked for `draftKey`. */
  listMask?(draftKey: string): Promise<string[]>;
}

/** A {@link LocalCacheStore} that also offers a {@link SummaryTable}. */
export interface SummaryCapableCacheStore extends LocalCacheStore {
  getSummaryTable(): SummaryTable | null;
}

export function getSummaryTable(store: LocalCacheStore | null | undefined): SummaryTable | null {
  const capable = store as Partial<SummaryCapableCacheStore> | null | undefined;
  return typeof capable?.getSummaryTable === "function" ? capable.getSummaryTable() : null;
}

/**
 * Adds a {@link SummaryTable} to a cache store, for the factory's
 * `localCacheStore`. A DocStateTable of `store` is kept (combine with
 * `withDocStateTable` in either order).
 */
export function withSummaryTable(store: LocalCacheStore, table: SummaryTable): SummaryCapableCacheStore {
  const docStateTable = getDocStateTable(store);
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
    getSummaryTable: () => table,
    // Keep a FulltextTable of `store` (see withFulltextTable).
    ...(typeof (store as { getFulltextTable?: unknown }).getFulltextTable === "function"
      ? { getFulltextTable: () => (store as unknown as { getFulltextTable(): unknown }).getFulltextTable() }
      : {}),
    ...(typeof (store as { getHistoryTable?: unknown }).getHistoryTable === "function"
      ? { getHistoryTable: () => (store as unknown as { getHistoryTable(): unknown }).getHistoryTable() }
      : {}),
    ...(docStateTable ? { getDocStateTable: () => docStateTable } : {}),
  } as SummaryCapableCacheStore;
}

export interface SqliteSummaryTableOptions {
  /** Prefix for the table names, so the table can share a database. */
  tablePrefix?: string;
  /** See `SqlBackendOptions.explicitTransactions`. */
  explicitTransactions?: boolean;
  /** Rows per multi-row INSERT. */
  insertBatchRows?: number;
  /** Collation of the sort keys (default: the device locale, like `compareValues`). */
  collation?: CollationName;
}

/**
 * {@link SummaryTable} on SQLite. Each row keeps the fields as JSON
 * (`fields`) and, for sorting, one sort key per field (`sort_keys`, see
 * `summarySortKey`) plus a key of the document id (`doc_key`) that orders
 * ties like `localeCompare` does in the in-memory path.
 */
export class SqliteSummaryTable implements SummaryTable {
  readonly collation: CollationName;
  private readonly prefix: string;
  private readonly explicitTransactions: boolean;
  private readonly insertBatchRows: number;
  private initialized: Promise<void> | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly executor: SqliteExecutor,
    options: SqliteSummaryTableOptions = {},
  ) {
    this.prefix = options.tablePrefix ?? "";
    if (!/^[A-Za-z0-9_]*$/.test(this.prefix)) {
      throw new Error(`Invalid SQLite table prefix: ${this.prefix}`);
    }
    this.explicitTransactions = options.explicitTransactions !== false;
    this.insertBatchRows = Math.max(1, options.insertBatchRows ?? 50);
    this.collation = options.collation ?? deviceCollation();
  }

  /** Name of the row table, for SQL built by summarySql.ts. */
  get rowTable(): string {
    return `${this.prefix}summary_row`;
  }

  private init(): Promise<void> {
    if (!this.initialized) {
      this.initialized = this.createSchema();
    }
    return this.initialized;
  }

  private createSchema(): Promise<void> {
    const p = this.prefix;
    return migrateSchema(this.executor, {
      prefix: p,
      component: "summary",
      // A cache: rebuilt from the documents when its format is too new.
      onIncompatible: "reset",
      drop: async (executor) => {
        for (const table of ["summary_row", "summary_meta", "summary_index", "summary_count", "summary_mask"]) {
          await executor.exec(`DROP TABLE IF EXISTS ${p}${table}`);
        }
      },
      steps: [
        {
          version: 1,
          run: async (executor) => {
            const countTableExists = await executor.get(
              `SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?`,
              [`${p}summary_count`],
            );
            await executor.exec(`
CREATE TABLE IF NOT EXISTS ${p}summary_meta (
  summary_key TEXT PRIMARY KEY NOT NULL,
  meta_json TEXT NOT NULL,
  collation TEXT NOT NULL,
  sort_fields TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ${p}summary_row (
  summary_key TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  doc_key TEXT NOT NULL,
  change_seq INTEGER NOT NULL,
  update_seq INTEGER,
  last_modified INTEGER NOT NULL,
  key_id TEXT,
  fields TEXT NOT NULL,
  sort_keys TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ${p}summary_row_doc ON ${p}summary_row (summary_key, doc_id);
CREATE TABLE IF NOT EXISTS ${p}summary_index (
  summary_key TEXT NOT NULL,
  name TEXT NOT NULL,
  PRIMARY KEY (summary_key, name)
);
CREATE TABLE IF NOT EXISTS ${p}summary_count (
  summary_key TEXT PRIMARY KEY NOT NULL,
  n INTEGER NOT NULL
);
CREATE TRIGGER IF NOT EXISTS ${p}summary_row_counted_insert AFTER INSERT ON ${p}summary_row BEGIN
  INSERT INTO ${p}summary_count (summary_key, n) VALUES (new.summary_key, 1)
    ON CONFLICT (summary_key) DO UPDATE SET n = n + 1;
END;
CREATE TRIGGER IF NOT EXISTS ${p}summary_row_counted_delete AFTER DELETE ON ${p}summary_row BEGIN
  UPDATE ${p}summary_count SET n = n - 1 WHERE summary_key = old.summary_key;
END;
`);
            if (!countTableExists) {
              // Rows written before the counter existed.
              await executor.exec(
                `INSERT OR REPLACE INTO ${p}summary_count (summary_key, n) SELECT summary_key, count(*) FROM ${p}summary_row GROUP BY summary_key`,
              );
            }
          },
        },
        {
          version: 2,
          run: async (executor) => {
            // Write-order reads of views (readEntriesBySeq).
            await executor.exec(
              `CREATE INDEX IF NOT EXISTS ${p}summary_row_seq ON ${p}summary_row (summary_key, update_seq, doc_id)`,
            );
          },
        },
        {
          version: 3,
          run: async (executor) => {
            // Documents a draft changed: their base rows are hidden (registerOverlay).
            await executor.exec(
              `CREATE TABLE IF NOT EXISTS ${p}summary_mask (summary_key TEXT NOT NULL, doc_id TEXT NOT NULL, PRIMARY KEY (summary_key, doc_id)) WITHOUT ROWID`,
            );
          },
        },
      ],
    });
  }

  /** Runs `work` after every earlier call settled (one writer at a time). */
  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.catch(() => undefined);
    return run;
  }

  async readMeta(summaryKey: string): Promise<{ metaJson: string; sortFields: string[] | null } | null> {
    await this.init();
    return this.enqueue(async () => {
      const row = await this.executor.get(
        `SELECT meta_json, collation, sort_fields FROM ${this.prefix}summary_meta WHERE summary_key = ?`,
        [summaryKey],
      );
      if (!row) return null;
      // Sort keys of another collation (the device locale changed) do not
      // order like this one: the summary rewrites every row.
      return {
        metaJson: String(row.meta_json),
        sortFields: String(row.collation) === this.collation ? (JSON.parse(String(row.sort_fields)) as string[]) : null,
      };
    });
  }

  async readEntries(summaryKey: string, afterDocId: string | null, limit: number): Promise<DocumentSummaryEntry[]> {
    await this.init();
    const rows = await this.enqueue(() =>
      this.executor.all(
        `SELECT doc_id, change_seq, update_seq, last_modified, key_id, fields FROM ${this.rowTable} ` +
          `WHERE summary_key = ? AND doc_id > ? ORDER BY doc_id LIMIT ?`,
        [summaryKey, afterDocId ?? "", limit],
      ),
    );
    return rows.map((row) => decodeEntry(row));
  }

  async readEntriesBySeq(
    summaryKey: string,
    after: { seq: number; docId: string } | null,
    limit: number,
    where?: { sql: string; params: SqliteValue[] } | null,
  ): Promise<DocumentSummaryEntry[]> {
    await this.init();
    const rows = await this.enqueue(() =>
      this.executor.all(
        `SELECT doc_id, change_seq, update_seq, last_modified, key_id, fields FROM ${this.rowTable} ` +
          // A row value: a range on the (summary_key, update_seq, doc_id) index.
          `WHERE summary_key = ? AND update_seq IS NOT NULL AND (update_seq, doc_id) > (?, ?)${where ? ` AND (${where.sql})` : ""} ` +
          `ORDER BY update_seq, doc_id LIMIT ?`,
        [summaryKey, after?.seq ?? -1, after?.docId ?? "", ...(where ? where.params : []), limit],
      ),
    );
    return rows.map((row) => decodeEntry(row));
  }

  async countWithoutSeq(summaryKey: string): Promise<number> {
    await this.init();
    const row = await this.enqueue(() =>
      this.executor.get(`SELECT count(*) AS n FROM ${this.rowTable} WHERE summary_key = ? AND update_seq IS NULL`, [summaryKey]),
    );
    return Number(row?.n ?? 0);
  }

  async listKeys(prefix: string): Promise<string[]> {
    await this.init();
    const rows = await this.enqueue(() =>
      this.executor.all(
        `SELECT summary_key FROM ${this.prefix}summary_meta WHERE summary_key >= ? AND summary_key < ? ORDER BY summary_key`,
        [prefix, `${prefix}\uffff`],
      ),
    );
    return rows.map((row) => String(row.summary_key));
  }

  async readEntriesByIds(summaryKey: string, docIds: readonly string[]): Promise<DocumentSummaryEntry[]> {
    await this.init();
    const entries: DocumentSummaryEntry[] = [];
    for (let i = 0; i < docIds.length; i += 500) {
      const chunk = docIds.slice(i, i + 500);
      const rows = await this.enqueue(() =>
        this.executor.all(
          `SELECT doc_id, change_seq, update_seq, last_modified, key_id, fields FROM ${this.rowTable} ` +
            `WHERE summary_key = ? AND doc_id IN (${chunk.map(() => "?").join(", ")})`,
          [summaryKey, ...chunk],
        ),
      );
      for (const row of rows) entries.push(decodeEntry(row));
    }
    return entries;
  }

  async write(summaryKey: string, change: SummaryTableWrite): Promise<void> {
    await this.init();
    const p = this.prefix;
    // Encode outside the transaction (collation keys cost a few µs each).
    const encoded = change.upserts.map((entry) => this.encodeRow(summaryKey, entry, change.sortFields));
    await this.enqueue(async () => {
      if (this.explicitTransactions) {
        await this.executor.exec("BEGIN IMMEDIATE");
      }
      try {
        if (change.replaceAll) {
          await this.executor.run(`DELETE FROM ${this.rowTable} WHERE summary_key = ?`, [summaryKey]);
        } else {
          for (const docId of change.deletes) {
            await this.executor.run(`DELETE FROM ${this.rowTable} WHERE summary_key = ? AND doc_id = ?`, [summaryKey, docId]);
          }
        }
        for (let i = 0; i < encoded.length; i += this.insertBatchRows) {
          const batch = encoded.slice(i, i + this.insertBatchRows);
          const params: SqliteValue[] = [];
          for (const row of batch) params.push(...row);
          await this.executor.run(
            // An upsert, not INSERT OR REPLACE: the row counter's triggers
            // see an insert only for new rows.
            `INSERT INTO ${this.rowTable} ` +
              `(summary_key, doc_id, doc_key, change_seq, update_seq, last_modified, key_id, fields, sort_keys) VALUES ` +
              new Array(batch.length).fill("(?, ?, ?, ?, ?, ?, ?, ?, ?)").join(", ") +
              ` ON CONFLICT (summary_key, doc_id) DO UPDATE SET doc_key = excluded.doc_key, change_seq = excluded.change_seq, ` +
              `update_seq = excluded.update_seq, last_modified = excluded.last_modified, key_id = excluded.key_id, ` +
              `fields = excluded.fields, sort_keys = excluded.sort_keys`,
            params,
          );
        }
        await this.executor.run(
          `INSERT OR REPLACE INTO ${p}summary_meta (summary_key, meta_json, collation, sort_fields) VALUES (?, ?, ?, ?)`,
          [summaryKey, change.metaJson, this.collation, JSON.stringify(change.sortFields)],
        );
        await this.syncIndexes(summaryKey, change.indexes);
        if (this.explicitTransactions) {
          await this.executor.exec("COMMIT");
        }
      } catch (error) {
        if (this.explicitTransactions) {
          await this.executor.exec("ROLLBACK").catch(() => undefined);
        }
        throw error;
      }
    });
  }

  /** Indexes known to exist, per summary (as their names). */
  private readonly indexState = new Map<string, string>();

  /**
   * Create the indexes a summary declares and drop those no summary uses
   * anymore (runs inside the write transaction).
   */
  private async syncIndexes(summaryKey: string, indexes: string[][]): Promise<void> {
    const wanted = new Map<string, string>();
    for (const fields of indexes) {
      // Two indexes per declaration: one orders by every field (sort keys),
      // one looks up the leading fields by value and orders by the last.
      const ordered = fields.map((field) => summaryIndexColumn(field));
      const lookup =
        fields.length === 1
          ? [summaryValueColumn(fields[0])]
          : [...fields.slice(0, -1).map((field) => summaryValueColumn(field)), summaryIndexColumn(fields[fields.length - 1])];
      for (const columns of [ordered, lookup]) {
        const name = `${this.prefix}summary_ix_${indexNameHash(columns.join(","))}`;
        wanted.set(name, `CREATE INDEX IF NOT EXISTS ${name} ON ${this.rowTable} (summary_key, ${columns.join(", ")})`);
      }
    }
    const state = [...wanted.keys()].sort().join(",");
    if (this.indexState.get(summaryKey) === state) return;
    const registered = (
      await this.executor.all(`SELECT name FROM ${this.prefix}summary_index WHERE summary_key = ?`, [summaryKey])
    ).map((row) => String(row.name));
    for (const [name, ddl] of wanted) {
      if (!registered.includes(name)) {
        await this.executor.exec(ddl);
        await this.executor.run(`INSERT OR IGNORE INTO ${this.prefix}summary_index (summary_key, name) VALUES (?, ?)`, [summaryKey, name]);
      }
    }
    for (const name of registered) {
      if (wanted.has(name)) continue;
      await this.executor.run(`DELETE FROM ${this.prefix}summary_index WHERE summary_key = ? AND name = ?`, [summaryKey, name]);
      const users = await this.executor.get(`SELECT count(*) AS n FROM ${this.prefix}summary_index WHERE name = ?`, [name]);
      if (Number(users?.n ?? 0) === 0) await this.executor.exec(`DROP INDEX IF EXISTS ${name}`);
    }
    this.indexState.set(summaryKey, state);
  }

  private encodeRow(summaryKey: string, entry: DocumentSummaryEntry, sortFields: string[]): SqliteValue[] {
    // Every sort field gets a key (missing fields the key of empty values),
    // so the index expressions need no fallback.
    const sortKeys: Record<string, string> = {};
    for (const field of sortFields) {
      sortKeys[field] = summarySortKey(entry.fields[field], this.collation) ?? EMPTY_SORT_KEY;
    }
    return [
      summaryKey,
      entry.docId,
      collationKey(entry.docId, this.collation, 3),
      entry.changeSeq,
      entry.updateSeq ?? null,
      entry.lastModified,
      entry.decryptionKeyId,
      JSON.stringify(entry.fields),
      JSON.stringify(sortKeys),
    ];
  }

  async selectDocIds(summaryKey: string, select: SummaryTableSelect): Promise<string[]> {
    return (await this.selectRows(summaryKey, select)).map((row) => row.docId);
  }

  async selectRows(summaryKey: string, select: SummaryTableSelect): Promise<Array<{ docId: string; score?: number; summaryKey?: string }>> {
    await this.init();
    const { sql, params } = this.selectSql(summaryKey, select);
    const rows = await this.enqueue(() => this.executor.all(sql, params));
    return rows.map((row) => {
      const out: { docId: string; score?: number; summaryKey?: string } = { docId: String(row.doc_id) };
      if (select.text) out.score = Number(row.fts_score);
      if (select.summaryKeys) out.summaryKey = String(row.summary_key);
      return out;
    });
  }

  async aggregate(
    summaryKey: string,
    select: { where: string | null; params: SqliteValue[]; sources: string[]; totals: string[] },
  ): Promise<Array<{ key: Array<{ type: string; value: unknown }>; count: number; totals: Array<{ sum: number | null; min: number | null; max: number | null; n: number }> }>> {
    await this.init();
    const keys = select.sources.map((_, i) => `g${i}.type AS t${i}, g${i}.value AS v${i}`);
    const values = select.totals.map((expression, i) => `${expression} AS x${i}`);
    // One row per document and group (a list with a value twice counts once).
    const source = this.rowSource([summaryKey]);
    const inner =
      `SELECT DISTINCT ${[`${this.rowTable}.doc_id AS d`, ...keys, ...values].join(", ")} ` +
      `FROM ${source.sql}${select.sources.map((source, i) => `, ${source} AS g${i}`).join("")} ` +
      `WHERE summary_key = ?${select.where ? ` AND (${select.where})` : ""}`;
    const groupBy = select.sources.flatMap((_, i) => [`t${i}`, `v${i}`]);
    const sql =
      `SELECT ${[...groupBy, "count(*) AS n", ...select.totals.flatMap((_, i) => [`sum(x${i}) AS s${i}`, `min(x${i}) AS lo${i}`, `max(x${i}) AS hi${i}`, `count(x${i}) AS c${i}`])].join(", ")} ` +
      `FROM (${inner}) GROUP BY ${groupBy.join(", ")}`;
    const rows = await this.enqueue(() => this.executor.all(sql, [...source.params, summaryKey, ...select.params]));
    return rows.map((row) => ({
      key: select.sources.map((_, i) => ({ type: String(row[`t${i}`]), value: row[`v${i}`] })),
      count: Number(row.n),
      totals: select.totals.map((_, i) => ({
        sum: row[`s${i}`] === null || row[`s${i}`] === undefined ? null : Number(row[`s${i}`]),
        min: row[`lo${i}`] === null || row[`lo${i}`] === undefined ? null : Number(row[`lo${i}`]),
        max: row[`hi${i}`] === null || row[`hi${i}`] === undefined ? null : Number(row[`hi${i}`]),
        n: Number(row[`c${i}`]),
      })),
    }));
  }

  private readonly visibleTables = new Map<string, boolean>();

  async canJoin(tables: readonly string[]): Promise<boolean> {
    await this.init();
    for (const table of tables) {
      let visible = this.visibleTables.get(table);
      if (visible === undefined) {
        const row = await this.enqueue(() =>
          this.executor.get(`SELECT 1 AS present FROM sqlite_master WHERE name = ?`, [table]),
        );
        visible = row !== undefined && row !== null;
        // Only "seen" is kept: a table created later becomes visible.
        if (visible) this.visibleTables.set(table, true);
      }
      if (!visible) return false;
    }
    return true;
  }

  /** `FROM` and the condition of the rows of `summaryKey` (joined with the text matches, if any). */
  private fromSql(summaryKey: string, select: SummaryTableSelect): { sql: string; params: SqliteValue[] } {
    if (select.summaryKeys) {
      if (select.text) throw new Error("A select over several summaries cannot join full-text matches.");
      const source = this.rowSource(select.summaryKeys);
      return {
        sql: `FROM ${source.sql} WHERE summary_key IN (${select.summaryKeys.map(() => "?").join(", ")})`,
        params: [...source.params, ...select.summaryKeys],
      };
    }
    const source = this.rowSource([summaryKey]);
    if (!select.text) {
      return { sql: `FROM ${source.sql} WHERE summary_key = ?`, params: [...source.params, summaryKey] };
    }
    // The matches drive the join: FTS5 finds them, the unique (summary_key, doc_id) index the rows.
    return {
      sql: `FROM (${select.text.sql}) AS fts CROSS JOIN ${source.sql} ON doc_id = fts_doc_id WHERE summary_key = ?`,
      params: [...select.text.params, ...source.params, summaryKey],
    };
  }

  /** Virtual summaries of drafts: key → the base summary and the draft's own rows (see registerOverlay). */
  private readonly overlays = new Map<string, { baseKey: string; draftKey: string }>();

  registerOverlay(virtualKey: string, baseKey: string, draftKey: string): void {
    this.overlays.set(virtualKey, { baseKey, draftKey });
  }

  async addMask(draftKey: string, docIds: readonly string[]): Promise<void> {
    if (docIds.length === 0) return;
    await this.init();
    await this.enqueue(async () => {
      for (let i = 0; i < docIds.length; i += 400) {
        const chunk = docIds.slice(i, i + 400);
        await this.executor.run(
          `INSERT OR IGNORE INTO ${this.prefix}summary_mask (summary_key, doc_id) VALUES ${chunk.map(() => "(?, ?)").join(", ")}`,
          chunk.flatMap((docId) => [draftKey, docId]),
        );
      }
    });
  }

  async listMask(draftKey: string): Promise<string[]> {
    await this.init();
    const rows = await this.enqueue(() =>
      this.executor.all(`SELECT doc_id FROM ${this.prefix}summary_mask WHERE summary_key = ?`, [draftKey]),
    );
    return rows.map((row) => String(row.doc_id));
  }

  async removeMask(draftKey: string, docIds: readonly string[] | null): Promise<void> {
    await this.init();
    await this.enqueue(async () => {
      if (docIds === null) {
        await this.executor.run(`DELETE FROM ${this.prefix}summary_mask WHERE summary_key = ?`, [draftKey]);
        return;
      }
      for (let i = 0; i < docIds.length; i += 400) {
        const chunk = docIds.slice(i, i + 400);
        await this.executor.run(
          `DELETE FROM ${this.prefix}summary_mask WHERE summary_key = ? AND doc_id IN (${chunk.map(() => "?").join(", ")})`,
          [draftKey, ...chunk],
        );
      }
    });
  }

  /**
   * The rows of these summaries as a `FROM` source named like the row
   * table: the table itself, or for a draft's virtual summary the base rows
   * without the masked documents plus the draft's rows. SQLite pushes the
   * caller's conditions into both arms of the `UNION ALL`, so the
   * expression indexes of the summary serve them.
   */
  private rowSource(keys: readonly string[]): { sql: string; params: SqliteValue[] } {
    if (!keys.some((key) => this.overlays.has(key))) return { sql: this.rowTable, params: [] };
    const columns = "doc_id, doc_key, change_seq, update_seq, last_modified, key_id, fields, sort_keys";
    const arms: string[] = [];
    const params: SqliteValue[] = [];
    for (const key of keys) {
      const overlay = this.overlays.get(key);
      if (!overlay) {
        arms.push(`SELECT summary_key, ${columns} FROM ${this.rowTable} WHERE summary_key = ?`);
        params.push(key);
        continue;
      }
      arms.push(
        `SELECT ? AS summary_key, ${columns} FROM ${this.rowTable} AS base_row WHERE base_row.summary_key = ? ` +
          `AND NOT EXISTS (SELECT 1 FROM ${this.prefix}summary_mask AS mask WHERE mask.summary_key = ? AND mask.doc_id = base_row.doc_id)`,
      );
      params.push(key, overlay.baseKey, overlay.draftKey);
      arms.push(`SELECT ? AS summary_key, ${columns} FROM ${this.rowTable} WHERE summary_key = ?`);
      params.push(key, overlay.draftKey);
    }
    return { sql: `(${arms.join(" UNION ALL ")}) AS ${this.rowTable}`, params };
  }

  private selectSql(summaryKey: string, select: SummaryTableSelect): { sql: string; params: SqliteValue[] } {
    const overlay = this.overlays.get(summaryKey);
    if (overlay && select.orderBy && select.limit !== undefined && select.limit >= 0 && !select.text && !select.summaryKeys) {
      return this.overlayPageSql(summaryKey, overlay, select);
    }
    const from = this.fromSql(summaryKey, select);
    let sql = `SELECT doc_id${select.text ? ", fts_score" : ""}${select.summaryKeys ? ", summary_key" : ""} ${from.sql}`;
    const params: SqliteValue[] = [...from.params];
    if (select.where) {
      sql += ` AND (${select.where})`;
      params.push(...select.params);
    }
    if (select.orderBy) sql += ` ORDER BY ${select.orderBy}`;
    if (select.limit !== undefined || select.offset !== undefined) {
      sql += ` LIMIT ? OFFSET ?`;
      params.push(select.limit ?? -1, select.offset ?? 0);
    }
    return { sql, params };
  }

  /**
   * A sorted page of a draft's virtual summary: each side (live rows
   * without the masked documents, draft rows) delivers its first
   * `offset + limit` rows through its own index, and only those are merged
   * and sorted. Without this SQLite would sort every matching row: it does
   * not merge a `UNION ALL` subquery ordered by expressions.
   */
  private overlayPageSql(
    summaryKey: string,
    overlay: { baseKey: string; draftKey: string },
    select: SummaryTableSelect,
  ): { sql: string; params: SqliteValue[] } {
    const columns = "doc_id, doc_key, change_seq, update_seq, last_modified, key_id, fields, sort_keys";
    const offset = select.offset ?? 0;
    const window = select.limit! + offset;
    const where = select.where ? ` AND (${select.where})` : "";
    const arm = (condition: string) =>
      `SELECT * FROM (SELECT ? AS summary_key, ${columns} FROM ${this.rowTable} WHERE ${condition}${where} ORDER BY ${select.orderBy} LIMIT ?)`;
    const sql =
      `SELECT doc_id FROM (` +
      arm(
        `summary_key = ? AND NOT EXISTS (SELECT 1 FROM ${this.prefix}summary_mask AS mask ` +
          `WHERE mask.summary_key = ? AND mask.doc_id = ${this.rowTable}.doc_id)`,
      ) +
      ` UNION ALL ` +
      arm(`summary_key = ?`) +
      `) AS ${this.rowTable} ORDER BY ${select.orderBy} LIMIT ? OFFSET ?`;
    const params: SqliteValue[] = [
      summaryKey, overlay.baseKey, overlay.draftKey, ...select.params, window,
      summaryKey, overlay.draftKey, ...select.params, window,
      select.limit!, offset,
    ];
    return { sql, params };
  }

  async count(summaryKey: string, select: SummaryTableSelect): Promise<number> {
    await this.init();
    if (!select.where && !select.text && !select.summaryKeys && !this.overlays.has(summaryKey)) {
      // Kept by triggers: no index scan for "all rows".
      const counted = await this.enqueue(() =>
        this.executor.get(`SELECT n FROM ${this.prefix}summary_count WHERE summary_key = ?`, [summaryKey]),
      );
      return Number(counted?.n ?? 0);
    }
    const from = this.fromSql(summaryKey, select);
    let sql = `SELECT count(*) AS n ${from.sql}`;
    const params: SqliteValue[] = [...from.params];
    if (select.where) {
      sql += ` AND (${select.where})`;
      params.push(...select.params);
    }
    const row = await this.enqueue(() => this.executor.get(sql, params));
    return Number(row?.n ?? 0);
  }

  async clear(summaryKey: string): Promise<void> {
    await this.init();
    await this.enqueue(async () => {
      await this.executor.run(`DELETE FROM ${this.rowTable} WHERE summary_key = ?`, [summaryKey]);
      await this.executor.run(`DELETE FROM ${this.prefix}summary_meta WHERE summary_key = ?`, [summaryKey]);
      await this.executor.run(`DELETE FROM ${this.prefix}summary_mask WHERE summary_key = ?`, [summaryKey]);
    });
  }

  async clearAll(): Promise<void> {
    await this.init();
    await this.enqueue(async () => {
      await this.executor.run(`DELETE FROM ${this.rowTable}`);
      await this.executor.run(`DELETE FROM ${this.prefix}summary_meta`);
      await this.executor.run(`DELETE FROM ${this.prefix}summary_mask`);
    });
  }

  /** The query plan SQLite chooses for `select` (for tests and benchmarks). */
  async explain(summaryKey: string, select: SummaryTableSelect): Promise<string[]> {
    await this.init();
    const { sql, params } = this.selectSql(summaryKey, select);
    const rows = await this.enqueue(() => this.executor.all(`EXPLAIN QUERY PLAN ${sql}`, params));
    return rows.map((row) => String(row.detail));
  }
}
