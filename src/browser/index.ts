// Browser-specific exports
// Re-exports everything from core plus browser-specific implementations

// Re-export all core exports
export * from "../core";

// Re-export Base* classes that aren't in core/index
export { BaseMindooDB } from "../core/BaseMindooDB";
export { BaseMindooTenant } from "../core/BaseMindooTenant";
export { BaseMindooTenantFactory } from "../core/BaseMindooTenantFactory";

// Browser-specific crypto adapter
export { BrowserCryptoAdapter, createCryptoAdapter } from "./crypto/BrowserCryptoAdapter";

// Browser-specific IndexedDB content-addressed store
export {
  IndexedDBContentAddressedStore,
  isIndexedDBConnectionLostError,
  readContentAddressedStoreBytes,
} from "./appendonlystores/IndexedDBContentAddressedStore";
export { IndexedDBContentAddressedStoreFactory } from "./appendonlystores/IndexedDBContentAddressedStoreFactory";

// Browser-specific cache store
export {
  IndexedDBLocalCacheStore,
  readLocalCacheStoreBytes,
  readLocalCacheStoreBytesForType,
  readLocalCacheStoreEntriesForType,
  type LocalCacheStoreTypeEntryBytes,
} from "./cache/IndexedDBLocalCacheStore";

// Network helpers used by browser sync clients
export { ClientNetworkContentAddressedStore } from "../appendonlystores/network/ClientNetworkContentAddressedStore";
export { HttpTransport } from "../appendonlystores/network/HttpTransport";
export { GuestTicketSession, GuestTicketSignInError } from "../appendonlystores/network/GuestTicketClient";
