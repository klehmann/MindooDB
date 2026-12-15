/**
 * Platform-neutral MindooDB server core.
 *
 * Everything a host needs to serve the MindooDB HTTP API without depending on
 * Node: the route handlers ({@link MindooDBServerCore}), the tenant manager,
 * auth services and the persistence interfaces a host implements. The Node
 * server (`node/server`) is one host; it adds Express, files, HTTP/2, Iroh
 * and peer replication. This entry point must not import Node built-ins —
 * `ServerCoreNeutralBundle.test.ts` bundles it for a neutral platform.
 */

export {
  MindooDBServerCore,
  errorResponse,
  formatSyncChangeEvent,
  formatSyncLiveEvent,
  formatSyncHeartbeat,
  formatSyncHelloEvent,
  parseBodySizeLimitToBytes,
  SYNC_EVENT_HEARTBEAT_MS,
  SYNC_ROUTES,
  SYNC_STORE_KINDS,
  type MindooDBServerCoreOptions,
  type ServerClusterHooks,
  type SyncRouteName,
} from "./http/MindooDBServerCore";
export * from "./http/types";

export {
  TenantManager,
  SimpleMindooDirectory,
  type LoadedTenant,
  type RegisterTenantResult,
  type ExecutePendingPurgesOptions,
  type TenantManagerOptions,
} from "./TenantManager";
export {
  MemoryServerDataStore,
  type ServerDataStore,
  type ServerStoreProvider,
  type TenantStoreFactory,
} from "./ServerDataStore";
export { PurgedDocRegistry } from "./PurgedDocRegistry";
export {
  SyncEventBus,
  type SyncChangeEvent,
  type SyncChangeListener,
  type SyncLiveEvent,
  type SyncLiveListener,
} from "./SyncEventBus";
export { CapabilityMatcher, parseSystemTenantItemPath } from "./CapabilityMatcher";
export { SystemAdminAuthService, type SystemAdminTokenPayload } from "./SystemAdminAuth";
export {
  DeviceDiscoveryAuthError,
  DeviceDiscoveryService,
  type DeviceDiscoverResult,
} from "./DeviceDiscoveryService";
export {
  DeviceKeyIndex,
  DEVICE_KEY_INDEX_VERSION,
  deviceKeyIndexWatchesDb,
  type DeviceKeyIndexOptions,
  type DeviceKeyCandidates,
} from "./DeviceKeyIndex";
export * from "./serverConfig";
export * from "./rateLimits";
export * from "./validation";
export * from "./timestampProxy";
export * from "./types";

export { ClusterManager, type ClusterManagerDeps, type ClusterActionOutcome } from "./peer/ClusterManager";
export { ClusterAuditLog, type ClusterAuditRecord, type ClusterAuditStorage } from "./peer/ClusterAuditLog";
export { ClusterJobRunner } from "./peer/ClusterJobRunner";
export { PeerAuthService } from "./peer/PeerAuthService";
export {
  PeerReplicator,
  type PeerIrohLink,
  type PeerReplicatorHost,
  type PeerSyncScope,
} from "./peer/PeerReplicator";
export {
  ClusterAdminHandlers,
  formatPeerChangeEvent,
  PeerHttpHandlers,
  type ClusterAdminDeps,
  type PeerHttpDeps,
} from "./peer/clusterHttp";
export * from "./peer/types";
export { DEFAULT_CORS_ORIGINS, resolveCorsOrigins } from "./corsOrigins";
