import { createSqlBackend, type SqliteExecutor, type SqliteStoreBackend, type SqliteValue } from "./SqliteDriver";

/**
 * The part of SQLite-WASM's object-oriented API (`sqlite3.oo1.DB`) the
 * executor uses. Fits the official build (`@sqlite.org/sqlite-wasm`) and
 * SQLite3 Multiple Ciphers' WASM build, on any VFS (memory, OPFS pool).
 */
export interface WasmSqliteDbLike {
  exec(sql: string | { sql: string; bind?: unknown[] }): unknown;
  changes(): number | bigint;
  selectObject(sql: string, bind?: unknown[]): Record<string, unknown> | undefined;
  selectObjects(sql: string, bind?: unknown[]): Record<string, unknown>[];
}

/** SQLite-WASM rows have a null prototype; MindooDB's tables expect plain objects. */
function plain(row: Record<string, unknown>): Record<string, unknown> {
  return Object.assign({}, row);
}

function bindOf(params?: SqliteValue[]): unknown[] | undefined {
  return params && params.length > 0 ? params : undefined;
}

/**
 * A {@link SqliteExecutor} over SQLite-WASM. The WASM API is synchronous, so
 * it belongs in a worker; the executor still answers with promises like the
 * other drivers.
 */
export function createWasmSqliteExecutor(db: WasmSqliteDbLike): SqliteExecutor {
  return {
    async exec(sql) {
      db.exec(sql);
    },
    async run(sql, params) {
      const bind = bindOf(params);
      db.exec(bind ? { sql, bind } : sql);
      return { changes: Number(db.changes()) };
    },
    async get(sql, params) {
      const row = db.selectObject(sql, bindOf(params));
      return row ? plain(row) : undefined;
    },
    async all(sql, params) {
      return db.selectObjects(sql, bindOf(params)).map(plain);
    },
  };
}

export function createWasmSqliteBackend(db: WasmSqliteDbLike): SqliteStoreBackend {
  return createSqlBackend(createWasmSqliteExecutor(db));
}
