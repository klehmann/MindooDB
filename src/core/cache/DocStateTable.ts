import type { SqliteExecutor } from "../appendonlystores/sqlite/SqliteDriver";
import type { LocalCacheStore } from "./LocalCacheStore";

/**
 * Per-document state a database keeps between opens: its changefeed index
 * entry and what the L2 cache holds for it.
 *
 * Without a {@link DocStateTable} this state is part of the `db-meta`
 * checkpoint, one JSON value that is rewritten on every flush and parsed on
 * every open (hundreds of MB at a million documents). With one, it is stored
 * as one row per document and a flush writes only the rows of documents that
 * changed since the last flush.
 */
export interface DocStateRow {
  docId: string;
  changeSeq: number;
  lastModified: number;
  isDeleted: boolean;
  decryptionKeyId: string;
  accessState: "visible" | "inaccessible";
  awaitingWitness: boolean;
  witnessed: boolean;
  /** `changeSeq` the L2 record of the document was written at, if any. */
  l2ChangeSeq: number | null;
  /** Number of delta records behind the L2 record (0 = none). */
  l2DeltaCount: number;
}

export interface DocStateWrite {
  /** The rest of the checkpoint (scalars and small maps), as JSON. */
  metaJson: string;
  /** Rows to insert or replace. */
  upserts: DocStateRow[];
  /** Documents whose rows are removed. */
  deletes: string[];
  /** Remove every other row of the database first (index rebuilt). */
  replaceAll: boolean;
}

/**
 * Row storage for {@link DocStateRow}s, keyed by database (`dbKey`, the
 * database's cache prefix). A write is atomic: meta and rows change together.
 */
export interface DocStateTable {
  readMeta(dbKey: string): Promise<string | null>;
  /**
   * Up to `limit` rows in changefeed order (`changeSeq`, then `docId`),
   * after the given position (`null` = from the start).
   */
  readRows(
    dbKey: string,
    after: { changeSeq: number; docId: string } | null,
    limit: number,
  ): Promise<DocStateRow[]>;
  write(dbKey: string, change: DocStateWrite): Promise<void>;
  /** Remove meta and rows of one database. */
  clear(dbKey: string): Promise<void>;
  /** Remove meta and rows of every database. */
  clearAll(): Promise<void>;
}

/**
 * A {@link LocalCacheStore} that also offers a {@link DocStateTable}. Databases
 * of a tenant whose cache store offers one keep their per-document state there
 * (index backend "sqlite"); all others keep the `db-meta` checkpoint
 * (index backend "checkpoint").
 */
export interface DocStateCapableCacheStore extends LocalCacheStore {
  getDocStateTable(): DocStateTable | null;
}

export function getDocStateTable(store: LocalCacheStore | null | undefined): DocStateTable | null {
  const capable = store as Partial<DocStateCapableCacheStore> | null | undefined;
  return typeof capable?.getDocStateTable === "function"
    ? capable.getDocStateTable()
    : null;
}

/**
 * Adds a {@link DocStateTable} to a cache store, for the factory's
 * `localCacheStore`. The tenant's encryption wrapper passes it through: the
 * rows are not encrypted by MindooDB, so the table belongs in an encrypted
 * database (SQLCipher) on devices.
 */
export function withDocStateTable(
  store: LocalCacheStore,
  table: DocStateTable,
): DocStateCapableCacheStore {
  return {
    get: (type, id) => store.get(type, id),
    getMany: (type, ids) => store.getMany(type, ids),
    put: (type, id, value) => store.put(type, id, value),
    delete: (type, id) => store.delete(type, id),
    list: (type) => store.list(type),
    clear: async () => {
      await store.clear();
      await table.clearAll();
    },
    getDocStateTable: () => table,
    // Keep a SummaryTable of `store` (see withSummaryTable).
    ...(typeof (store as { getSummaryTable?: unknown }).getSummaryTable === "function"
      ? { getSummaryTable: () => (store as unknown as { getSummaryTable(): unknown }).getSummaryTable() }
      : {}),
  };
}

const FLAG_DELETED = 1;
const FLAG_AWAITING_WITNESS = 2;
const FLAG_WITNESSED = 4;
const FLAG_INACCESSIBLE = 8;

export interface SqliteDocStateTableOptions {
  /** Prefix for the table names, so the table can share a database. */
  tablePrefix?: string;
  /** See `SqlBackendOptions.explicitTransactions`. */
  explicitTransactions?: boolean;
  /** Rows per multi-row INSERT (bound parameters = 10 × this). */
  insertBatchRows?: number;
}

/**
 * {@link DocStateTable} on SQLite. Use its own database connection (or one
 * that runs no other transactions): writes run in `BEGIN IMMEDIATE`.
 */
export class SqliteDocStateTable implements DocStateTable {
  private readonly prefix: string;
  private readonly explicitTransactions: boolean;
  private readonly insertBatchRows: number;
  private initialized: Promise<void> | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly executor: SqliteExecutor,
    options: SqliteDocStateTableOptions = {},
  ) {
    this.prefix = options.tablePrefix ?? "";
    if (!/^[A-Za-z0-9_]*$/.test(this.prefix)) {
      throw new Error(`Invalid SQLite table prefix: ${this.prefix}`);
    }
    this.explicitTransactions = options.explicitTransactions !== false;
    this.insertBatchRows = Math.max(1, options.insertBatchRows ?? 50);
  }

  private init(): Promise<void> {
    if (!this.initialized) {
      const p = this.prefix;
      this.initialized = this.executor.exec(`
CREATE TABLE IF NOT EXISTS ${p}doc_state_meta (
  db_key TEXT PRIMARY KEY NOT NULL,
  meta_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ${p}doc_state (
  db_key TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  change_seq INTEGER NOT NULL,
  last_modified INTEGER NOT NULL,
  flags INTEGER NOT NULL,
  key_id TEXT NOT NULL,
  l2_seq INTEGER,
  l2_deltas INTEGER NOT NULL,
  PRIMARY KEY (db_key, doc_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS ${p}idx_doc_state_seq ON ${p}doc_state(db_key, change_seq, doc_id);
`);
    }
    return this.initialized;
  }

  /** Runs `work` after every earlier call settled (one writer at a time). */
  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.catch(() => undefined);
    return run;
  }

  async readMeta(dbKey: string): Promise<string | null> {
    await this.init();
    return this.enqueue(async () => {
      const row = await this.executor.get(
        `SELECT meta_json FROM ${this.prefix}doc_state_meta WHERE db_key = ?`,
        [dbKey],
      );
      return row ? String(row.meta_json) : null;
    });
  }

  async readRows(
    dbKey: string,
    after: { changeSeq: number; docId: string } | null,
    limit: number,
  ): Promise<DocStateRow[]> {
    await this.init();
    const p = this.prefix;
    const rows = await this.enqueue(() =>
      after === null
        ? this.executor.all(
            `SELECT doc_id, change_seq, last_modified, flags, key_id, l2_seq, l2_deltas FROM ${p}doc_state ` +
              `WHERE db_key = ? ORDER BY change_seq, doc_id LIMIT ?`,
            [dbKey, limit],
          )
        : this.executor.all(
            `SELECT doc_id, change_seq, last_modified, flags, key_id, l2_seq, l2_deltas FROM ${p}doc_state ` +
              `WHERE db_key = ? AND (change_seq, doc_id) > (?, ?) ORDER BY change_seq, doc_id LIMIT ?`,
            [dbKey, after.changeSeq, after.docId, limit],
          ),
    );
    return rows.map((row) => {
      const flags = Number(row.flags);
      return {
        docId: String(row.doc_id),
        changeSeq: Number(row.change_seq),
        lastModified: Number(row.last_modified),
        isDeleted: (flags & FLAG_DELETED) !== 0,
        decryptionKeyId: String(row.key_id),
        accessState: (flags & FLAG_INACCESSIBLE) !== 0 ? "inaccessible" : "visible",
        awaitingWitness: (flags & FLAG_AWAITING_WITNESS) !== 0,
        witnessed: (flags & FLAG_WITNESSED) !== 0,
        l2ChangeSeq: row.l2_seq === null || row.l2_seq === undefined ? null : Number(row.l2_seq),
        l2DeltaCount: Number(row.l2_deltas),
      };
    });
  }

  async write(dbKey: string, change: DocStateWrite): Promise<void> {
    await this.init();
    const p = this.prefix;
    await this.enqueue(async () => {
      if (this.explicitTransactions) {
        await this.executor.exec("BEGIN IMMEDIATE");
      }
      try {
        if (change.replaceAll) {
          await this.executor.run(`DELETE FROM ${p}doc_state WHERE db_key = ?`, [dbKey]);
        } else {
          for (const docId of change.deletes) {
            await this.executor.run(
              `DELETE FROM ${p}doc_state WHERE db_key = ? AND doc_id = ?`,
              [dbKey, docId],
            );
          }
        }
        for (let i = 0; i < change.upserts.length; i += this.insertBatchRows) {
          const batch = change.upserts.slice(i, i + this.insertBatchRows);
          const params: Array<string | number | null> = [];
          for (const row of batch) {
            params.push(
              dbKey,
              row.docId,
              row.changeSeq,
              row.lastModified,
              (row.isDeleted ? FLAG_DELETED : 0) |
                (row.awaitingWitness ? FLAG_AWAITING_WITNESS : 0) |
                (row.witnessed ? FLAG_WITNESSED : 0) |
                (row.accessState === "inaccessible" ? FLAG_INACCESSIBLE : 0),
              row.decryptionKeyId,
              row.l2ChangeSeq,
              row.l2DeltaCount,
            );
          }
          await this.executor.run(
            `INSERT OR REPLACE INTO ${p}doc_state ` +
              `(db_key, doc_id, change_seq, last_modified, flags, key_id, l2_seq, l2_deltas) VALUES ` +
              new Array(batch.length).fill("(?, ?, ?, ?, ?, ?, ?, ?)").join(", "),
            params,
          );
        }
        await this.executor.run(
          `INSERT OR REPLACE INTO ${p}doc_state_meta (db_key, meta_json) VALUES (?, ?)`,
          [dbKey, change.metaJson],
        );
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

  async clearAll(): Promise<void> {
    await this.init();
    const p = this.prefix;
    await this.enqueue(async () => {
      await this.executor.run(`DELETE FROM ${p}doc_state`);
      await this.executor.run(`DELETE FROM ${p}doc_state_meta`);
    });
  }

  async clear(dbKey: string): Promise<void> {
    await this.init();
    const p = this.prefix;
    await this.enqueue(async () => {
      await this.executor.run(`DELETE FROM ${p}doc_state WHERE db_key = ?`, [dbKey]);
      await this.executor.run(`DELETE FROM ${p}doc_state_meta WHERE db_key = ?`, [dbKey]);
    });
  }
}
