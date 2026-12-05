/**
 * Additive SQLite ContentAddressedStore. Not imported by `mindoodb/browser`.
 */
export {
  SqliteContentAddressedStore,
  SqliteContentAddressedStoreFactory,
} from "../core/appendonlystores/sqlite/SqliteContentAddressedStore";
export {
  createMemorySqliteBackend,
  createSqlBackend,
  type SqliteExecutor,
  type SqliteStoreBackend,
  type SqliteValue,
} from "../core/appendonlystores/sqlite/SqliteDriver";
export {
  createExpoSqliteBackend,
  createExpoSqliteExecutor,
  type ExpoSqliteLike,
} from "../core/appendonlystores/sqlite/expoSqliteDriver";
// SQLite-WASM (e.g. in a browser worker on OPFS).
export {
  createWasmSqliteBackend,
  createWasmSqliteExecutor,
  type WasmSqliteDbLike,
} from "../core/appendonlystores/sqlite/wasmSqliteDriver";
// Store RPC, so a host app can serve SQLite stores to a WebView client
// without importing the whole library (see RpcContentAddressedStore).
export {
  StoreRpcServer,
  type StoreRpcServerBytes,
  type StoreRpcServerOptions,
} from "../core/appendonlystores/rpc/StoreRpcServer";
export {
  RpcContentAddressedStoreFactory,
  SQLITE_STORE_RPC_METHODS,
  type StoreRpcClientTransport,
  type StoreRpcRequest,
} from "../core/appendonlystores/rpc/RpcContentAddressedStore";
// SQL RPC: the host serves its SQLite databases (e.g. SQLCipher) to MindooDB's
// tables in a WebView (see SqlRpc.ts).
export {
  SqlRpcServer,
  isSqlRpcRequest,
  type SqlRpcRequest,
  type SqlRpcResponse,
  type SqlRpcServerBytes,
  type SqlRpcServerOptions,
} from "../core/appendonlystores/rpc/SqlRpc";
// Schema versions of the SQLite tables (see sqliteSchema.ts).
export {
  SchemaTooNewError,
  addColumnIfMissing,
  migrateSchema,
  type SchemaOptions,
  type SchemaStep,
} from "../core/appendonlystores/sqlite/sqliteSchema";
