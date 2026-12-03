import type { SqliteExecutor } from "../appendonlystores/sqlite/SqliteDriver";
import type { CollationName } from "../collation/collationKey";
import { SqliteLocalCacheStore } from "./SqliteLocalCacheStore";
import { SqliteDocStateTable, withDocStateTable } from "./DocStateTable";
import { SqliteSummaryTable, withSummaryTable } from "./SummaryTable";
import { SqliteFulltextTable, withFulltextTable } from "./FulltextTable";
import type { LocalCacheStore } from "./LocalCacheStore";

/** The parts of a SQLite cache, each on a connection of its own (they run their own transactions). */
export type SqliteCacheConnection = "cache" | "doc_state" | "summary" | "fulltext";

export interface SqliteCacheStoreOptions {
  /** Collation of the summary sort keys (default: the device locale). */
  collation?: CollationName;
  /**
   * The database is encrypted (SQLCipher): the tenant uses the store without
   * its AES-GCM layer (see `LocalCacheStore.encryptedAtRest`).
   */
  encryptedAtRest?: boolean;
}

/**
 * A tenant's whole local cache in one SQLite database: cache records
 * ({@link SqliteLocalCacheStore}, L2 documents, views, …) plus the doc-state,
 * summary and full-text tables. `executor(connection)` gives the executor of
 * each part; they may share a database file, but each needs its own
 * connection (e.g. one `RpcSqliteExecutor` per connection name over a bridge).
 *
 * Nothing is encrypted by MindooDB here: open the database with SQLCipher
 * and pass `encryptedAtRest`, so the tenant does not add its AES-GCM layer
 * (which would not cover the tables anyway).
 */
export function createSqliteCacheStore(
  executor: (connection: SqliteCacheConnection) => SqliteExecutor,
  options: SqliteCacheStoreOptions = {},
): LocalCacheStore {
  let store: LocalCacheStore = new SqliteLocalCacheStore(executor("cache"));
  store = withDocStateTable(store, new SqliteDocStateTable(executor("doc_state")));
  store = withSummaryTable(store, new SqliteSummaryTable(executor("summary"), { collation: options.collation }));
  store = withFulltextTable(store, new SqliteFulltextTable(executor("fulltext")));
  return options.encryptedAtRest ? Object.assign(store, { encryptedAtRest: true as const }) : store;
}
