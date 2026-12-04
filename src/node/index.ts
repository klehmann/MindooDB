// Node.js-specific exports
// Re-exports everything from core plus Node.js-specific implementations

// Re-export all core exports
export * from "../core";

// Node.js-specific crypto adapter
export { NodeCryptoAdapter, createCryptoAdapter } from "./crypto/NodeCryptoAdapter";

// Node.js-specific persistent store implementation
export {
  BasicOnDiskContentAddressedStore,
  BasicOnDiskContentAddressedStoreFactory,
} from "./appendonlystores/BasicOnDiskContentAddressedStore";

// Node.js-specific cache store
export { FileSystemLocalCacheStore } from "./cache/FileSystemLocalCacheStore";
// node:sqlite executor, e.g. for a SqliteDocStateTable (node:sqlite is loaded
// only when a database is opened with it).
export { createNodeSqliteExecutor } from "./appendonlystores/sqlite/NodeSqliteStore";

// Guest tickets (docs/accesscontrol.md §6.14): the guest's sign-in and stores
export { GuestTicketSession, GuestTicketSignInError } from "../appendonlystores/network/GuestTicketClient";
export { NodeMaterializationPool, type NodeMaterializationPoolOptions } from "./materialize/NodeMaterializationPool";
