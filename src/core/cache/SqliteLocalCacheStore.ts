import type { SqliteExecutor, SqliteValue } from "../appendonlystores/sqlite/SqliteDriver";
import type { LocalCacheRecord, LocalCacheStore } from "./LocalCacheStore";
import { migrateSchema } from "../appendonlystores/sqlite/sqliteSchema";

export interface SqliteLocalCacheStoreOptions {
  /** Prefix for the table name, so the store can share a database. */
  tablePrefix?: string;
  /** Ids per `IN (...)` of a batched read. */
  readBatchSize?: number;
}

/** Rows per `INSERT` of a batched write; three parameters each, SQLite's oldest limit is 999. */
const WRITE_BATCH_SIZE = 100;

/** Above every character: `prefix + MAX_CHAR` bounds the ids starting with `prefix`. */
const MAX_CHAR = "\u{10FFFF}";

/**
 * {@link LocalCacheStore} on SQLite: one row per record, keyed by type and
 * id. Unlike stores that can only list a whole type, it lists the ids of one
 * database (`listPrefix`) from its key index, and reads batches in one
 * query.
 *
 * Values are stored as given: wrap the store in an `EncryptedLocalCacheStore`
 * or keep the database encrypted (SQLCipher).
 */
export class SqliteLocalCacheStore implements LocalCacheStore {
  private readonly table: string;
  private readonly prefix: string;
  private readonly readBatchSize: number;
  private initialized: Promise<void> | null = null;

  constructor(
    private readonly executor: SqliteExecutor,
    options: SqliteLocalCacheStoreOptions = {},
  ) {
    const prefix = options.tablePrefix ?? "";
    if (!/^[A-Za-z0-9_]*$/.test(prefix)) {
      throw new Error(`Invalid SQLite table prefix: ${prefix}`);
    }
    this.prefix = prefix;
    this.table = `${prefix}cache_record`;
    this.readBatchSize = Math.max(1, options.readBatchSize ?? 500);
  }

  private init(): Promise<void> {
    if (!this.initialized) {
      const table = this.table;
      this.initialized = migrateSchema(this.executor, {
        prefix: this.prefix,
        component: "cache_record",
        // Cache records: written again when their format is too new.
        onIncompatible: "reset",
        drop: (executor) => executor.exec(`DROP TABLE IF EXISTS ${table}`),
        steps: [
          {
            version: 1,
            run: (executor) =>
              executor.exec(`
CREATE TABLE IF NOT EXISTS ${table} (
  type TEXT NOT NULL,
  id TEXT NOT NULL,
  value BLOB NOT NULL,
  PRIMARY KEY (type, id)
);
`),
          },
        ],
      });
    }
    return this.initialized;
  }

  async get(type: string, id: string): Promise<Uint8Array | null> {
    await this.init();
    const row = await this.executor.get(`SELECT value FROM ${this.table} WHERE type = ? AND id = ?`, [type, id]);
    return row ? toBytes(row.value) : null;
  }

  async getMany(type: string, ids: string[]): Promise<Array<Uint8Array | null>> {
    await this.init();
    const found = new Map<string, Uint8Array>();
    for (let i = 0; i < ids.length; i += this.readBatchSize) {
      const chunk = ids.slice(i, i + this.readBatchSize);
      const rows = await this.executor.all(
        `SELECT id, value FROM ${this.table} WHERE type = ? AND id IN (${chunk.map(() => "?").join(", ")})`,
        [type, ...chunk],
      );
      for (const row of rows) found.set(String(row.id), toBytes(row.value));
    }
    return ids.map((id) => found.get(id) ?? null);
  }

  async put(type: string, id: string, value: Uint8Array): Promise<void> {
    await this.init();
    await this.executor.run(`INSERT OR REPLACE INTO ${this.table} (type, id, value) VALUES (?, ?, ?)`, [type, id, value]);
  }

  async putMany(records: LocalCacheRecord[]): Promise<void> {
    await this.init();
    for (let i = 0; i < records.length; i += WRITE_BATCH_SIZE) {
      const chunk = records.slice(i, i + WRITE_BATCH_SIZE);
      await this.executor.run(
        `INSERT OR REPLACE INTO ${this.table} (type, id, value) VALUES ${chunk.map(() => "(?, ?, ?)").join(", ")}`,
        chunk.flatMap(({ type, id, value }): SqliteValue[] => [type, id, value]),
      );
    }
  }

  async delete(type: string, id: string): Promise<void> {
    await this.init();
    await this.executor.run(`DELETE FROM ${this.table} WHERE type = ? AND id = ?`, [type, id]);
  }

  async list(type: string): Promise<string[]> {
    await this.init();
    const rows = await this.executor.all(`SELECT id FROM ${this.table} WHERE type = ?`, [type]);
    return rows.map((row) => String(row.id));
  }

  async listPrefix(type: string, prefix: string): Promise<string[]> {
    await this.init();
    const params: SqliteValue[] = [type, prefix, prefix + MAX_CHAR];
    const rows = await this.executor.all(
      `SELECT id FROM ${this.table} WHERE type = ? AND id >= ? AND id < ?`,
      params,
    );
    return rows.map((row) => String(row.id)).filter((id) => id.startsWith(prefix));
  }

  async clear(): Promise<void> {
    await this.init();
    await this.executor.run(`DELETE FROM ${this.table}`);
  }
}

function toBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) {
    return value;
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value.slice(0));
  }
  throw new Error("SqliteLocalCacheStore: unexpected value type");
}
