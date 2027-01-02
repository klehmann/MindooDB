/**
 * One Durable Object per (tenant, database), named `<tenantId>/<dbId>`.
 *
 * Each object runs the platform-neutral server core for its database: the
 * docs and attachments stores live in the object's SQLite, and access control
 * runs locally with the same code as on Node. For that it needs the tenant's
 * directory, so every object other than `directory` keeps a read-only replica
 * of it (see DirectoryReplica) and pulls new entries from the tenant's directory
 * object before it serves a request (at most every few seconds, immediately
 * when the directory announces a change, and once more when a request was
 * denied — a grant may just have arrived).
 *
 * The `directory` object is also the tenant's hub: it answers the auth
 * handshake (challenges are kept in memory), proxies RFC 3161 requests, holds
 * the Server-Sent-Events streams and receives the change events of the other
 * databases, and knows which databases the tenant has.
 */

import {
  serializeStoreEntry,
  type SerializedEntry,
} from "../core/appendonlystores/network/entryWireCodec";
import { StoreKind, type StoreScanCursor } from "../core/appendonlystores/types";
import { USER_DIRECTORY_DB_ID, type ContentAddressedStore } from "../core/types";
import { base64ToBytes } from "../core/utils/base64";
import type { SqliteContentAddressedStore } from "../core/appendonlystores/sqlite/SqliteContentAddressedStore";
import {
  MindooDBServerCore,
  formatSyncChangeEvent,
  formatSyncHeartbeat,
  formatSyncHelloEvent,
  saysNothingAgainstAccess,
  SYNC_EVENT_HEARTBEAT_MS,
} from "../server/http/MindooDBServerCore";
import { TenantManager } from "../server/TenantManager";
import { CapabilityMatcher } from "../server/CapabilityMatcher";
import { SystemAdminAuthService } from "../server/SystemAdminAuth";
import { DeviceDiscoveryService, lookupDeviceInTenant } from "../server/DeviceDiscoveryService";
import { deviceKeyIndexWatchesDb } from "../server/DeviceKeyIndex";
import { EventStreamAccess } from "../server/EventStreamAccess";
import { SyncEventBus, type SyncChangeEvent } from "../server/SyncEventBus";
import { buildAuthRateLimitKey, buildSyncRateLimitKey, buildTimestampRateLimitKey } from "../server/rateLimits";
import {
  isBytesResponse,
  isEventStreamResponse,
  isJsonResponse,
  type ServerRequest,
  type ServerResponse,
  type SyncEventPublisher,
  type SyncEventStreamSpec,
} from "../server/http/types";
import type { ServerConfig, TenantConfig, TrustedServer } from "../server/types";
import { PeerAuthService } from "../server/peer/PeerAuthService";
import { guardStoreAgainstPurgedDocuments } from "../core/appendonlystores/purgedDocumentGuard";
import type { TransportSession } from "../appendonlystores/network/ServerNetworkContentAddressedStore";
import { MAX_ENTRY_IDS } from "../server/validation";
import { StoreRpcServer } from "../core/appendonlystores/rpc/StoreRpcServer";
import type { StoreRpcRequest } from "../core/appendonlystores/rpc/RpcContentAddressedStore";
import { StoreRpcBytes } from "./storeRpc";
import {
  createDurableObjectStore,
  deleteR2Prefix,
  DurableObjectServerDataStore,
  r2ContentStore,
} from "./DurableObjectSql";
import { DirectoryReplica } from "./DirectoryReplica";
import { WorkersCryptoAdapter } from "./WorkersCryptoAdapter";
import {
  INTERNAL_HEADER,
  INTERNAL_ORIGIN,
  isInternalCall,
  jsonResponse,
  matchRoute,
  toResponse,
  type JoinRequestOp,
  toServerRequest,
} from "./http";
import {
  createHostSettings,
  databaseObject,
  derivePeerJwtSecret,
  deriveTenantJwtSecret,
  OBJECT_HEADER,
  internalHeaders,
  rateLimited,
  seedServerIdentity,
  serverObject,
  type HostSettings,
} from "./host";
import type { DurableObjectState, MindooCloudflareEnv } from "./types";
import {
  ByteBudget,
  ByteReader,
  contentLength,
  DOWNLOAD_PART_BYTES,
  DOWNLOAD_PART_ENTRIES,
  isBinaryEntriesRequest,
  storeUploadInBatches,
  streamParts,
  UPLOAD_PART_BYTES,
  TRANSFER_BUDGET_BYTES,
  UploadBodyError,
} from "./entryStreams";

const DIRECTORY_DB_ID = "directory";
/** Writes to the user directory are announced; this is for an announcement that got lost. */
const USER_DIRECTORY_POLL_INTERVAL_MS = 60_000;
/** How long tenant config and keys from the server object are trusted. */
const TENANT_STATE_TTL_MS = 60_000;
/** How often a database object asks the directory for new entries on its own. */
const DIRECTORY_POLL_INTERVAL_MS = 2_000;
const DIRECTORY_PAGE_SIZE = 200;
const DATABASES_KEY = "databases.json";
/** Sync routes whose request or response carries entry payloads. */
const PAYLOAD_ROUTES = new Set(["getEntries", "getEntriesBinary", "putEntries", "putEntriesBinary"]);
const TRUSTED_SERVERS_KEY = "trusted-servers.json";

interface TenantState {
  exists: boolean;
  config?: TenantConfig;
  publicInfosKeys: Uint8Array[];
  /** `trusted-servers.json` of the server: peers may sync with their peer token. */
  trustedServers: TrustedServer[];
  /** Peer replication runs; accepted writes are reported to the server object. */
  clusterActive: boolean;
  /** `joinRequests` of the server's config.json (inbox limits). */
  joinRequests?: ServerConfig["joinRequests"];
  loadedAt: number;
}

export class MindooDatabaseObject {
  private readonly settings: HostSettings;
  private readonly cryptoAdapter = new WorkersCryptoAdapter();
  private dataStore!: DurableObjectServerDataStore;
  private stores = new Map<string, SqliteContentAddressedStore>();
  private tenantId: string | null = null;
  private dbId: string | null = null;
  private tenantState: TenantState | null = null;
  private tenantStateLoad: Promise<TenantState> | null = null;
  private tenantManager: TenantManager | null = null;
  private core: MindooDBServerCore | null = null;
  /** Change events of the whole tenant; only used in the directory object. */
  private readonly eventBus = new SyncEventBus();
  private replica!: DirectoryReplica;
  /** The certificates of people's own devices. Without them, such a device is unknown here. */
  private userReplica!: DirectoryReplica;
  private replicaCheckedAt = 0;
  private replicaRefresh: Promise<boolean> | null = null;
  /** Payload buffers of store RPC exchanges with the server object. */
  private readonly rpcBytes = new StoreRpcBytes();
  /**
   * Requests that carry entry payloads run one at a time: a batch of
   * attachment chunks is up to ~25 MB plus its encrypted copies, and the
   * isolate has 128 MB. Metadata requests are not queued.
   */
  private payloadQueue: Promise<unknown> = Promise.resolve();
  /** What uploads hold while they arrive, and answers until the client took them. */
  private readonly transferBudget = new ByteBudget(TRANSFER_BUDGET_BYTES);

  private withPayloadSlot<T>(work: () => Promise<T>): Promise<T> {
    const run = this.payloadQueue.then(work, work);
    this.payloadQueue = run.catch(() => undefined);
    return run;
  }

  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: MindooCloudflareEnv,
  ) {
    this.settings = createHostSettings(env);
    this.openStorage();
  }

  private openStorage(): void {
    this.dataStore = new DurableObjectServerDataStore(this.ctx.storage.sql);
    seedServerIdentity(this.dataStore, this.env);
    this.stores = new Map();
    this.replica = new DirectoryReplica(this.ctx.storage.sql, DIRECTORY_DB_ID);
    this.userReplica = new DirectoryReplica(this.ctx.storage.sql, USER_DIRECTORY_DB_ID, "userdirectory_replica");
    // Where the copy before DirectoryReplica stood. An older version that is deployed again must not go on from there.
    this.ctx.storage.sql.exec("DELETE FROM mindoo_server_kv WHERE key = 'directory-replica-cursor.json'");
  }

  private get isDirectory(): boolean {
    return this.dbId === DIRECTORY_DB_ID;
  }

  async fetch(request: Request): Promise<Response> {
    const tenantId = request.headers.get(OBJECT_HEADER.tenantId);
    const dbId = request.headers.get(OBJECT_HEADER.dbId);
    if (!tenantId || !dbId) {
      return jsonResponse(400, { error: "Missing object address" });
    }
    if (this.tenantId === null) {
      this.tenantId = tenantId;
      this.dbId = dbId;
    } else if (this.tenantId !== tenantId || this.dbId !== dbId) {
      return jsonResponse(400, { error: "Request addressed to another database object" });
    }

    try {
      const url = new URL(request.url);
      if (url.pathname.startsWith("/internal/") && isInternalCall(request)) {
        return await this.internal(url.pathname, request);
      }
      return await this.public(request, url);
    } catch (error) {
      console.error(`[MindooDatabaseObject ${tenantId}/${dbId}] Request error:`, error);
      return jsonResponse(500, { error: "Internal server error" });
    }
  }

  // ==================== Stores ====================

  /** The object's own stores, and the directory and the user directory (own or replica). */
  private store(dbId: string, storeKind: StoreKind): ContentAddressedStore {
    let prefix: string;
    if (dbId === this.dbId) {
      prefix = storeKind === StoreKind.docs ? "d_" : "a_";
    } else if (dbId === DIRECTORY_DB_ID) {
      return storeKind === StoreKind.docs ? this.replica.docs : this.replica.attachments;
    } else if (dbId === USER_DIRECTORY_DB_ID) {
      return storeKind === StoreKind.docs ? this.userReplica.docs : this.userReplica.attachments;
    } else {
      throw new Error(`Database ${dbId} is served by its own object`);
    }
    let store = this.stores.get(prefix);
    if (!store) {
      const bucket = this.env.MINDOODB_LARGE_ENTRIES;
      store = createDurableObjectStore(
        this.ctx.storage.sql,
        dbId,
        storeKind,
        prefix,
        bucket ? r2ContentStore(bucket, `${this.r2Prefix()}${prefix}`) : undefined,
      );
      this.stores.set(prefix, store);
    }
    return store;
  }

  /** R2 keys of this object's large entries start with this. */
  private r2Prefix(): string {
    return `${encodeURIComponent(this.tenantId!)}/${encodeURIComponent(this.dbId!)}/`;
  }

  // ==================== Tenant state ====================

  private async loadTenantState(): Promise<TenantState> {
    const current = this.tenantState;
    if (current && Date.now() - current.loadedAt < TENANT_STATE_TTL_MS) {
      return current;
    }
    if (!this.tenantStateLoad) {
      this.tenantStateLoad = this.fetchTenantState().finally(() => {
        this.tenantStateLoad = null;
      });
    }
    return this.tenantStateLoad;
  }

  private async fetchTenantState(): Promise<TenantState> {
    const tenantId = this.tenantId!;
    if (!this.isDirectory) await this.replica.load();
    if (this.dbId !== USER_DIRECTORY_DB_ID) await this.userReplica.load();
    const response = await serverObject(this.env).fetch(
      `${INTERNAL_ORIGIN}/internal/tenants/${encodeURIComponent(tenantId)}`,
      { headers: internalHeaders() },
    );
    if (!response.ok) {
      throw new Error(`Tenant state of ${tenantId} unavailable: HTTP ${response.status}`);
    }
    const body = (await response.json()) as {
      exists: boolean;
      config?: TenantConfig;
      publicInfosKeys?: string[];
      trustedServers?: TrustedServer[];
      clusterActive?: boolean;
      joinRequests?: ServerConfig["joinRequests"];
    };
    const state: TenantState = {
      exists: body.exists,
      config: body.config,
      publicInfosKeys: (body.publicInfosKeys ?? []).map((key) => base64ToBytes(key)),
      trustedServers: body.trustedServers ?? [],
      clusterActive: body.clusterActive === true,
      joinRequests: body.joinRequests,
      loadedAt: Date.now(),
    };

    const configKey = `${tenantId}/config.json`;
    const configJson = state.config ? JSON.stringify(state.config, null, 2) : null;
    const trustedJson = JSON.stringify(state.trustedServers, null, 2);
    const changed =
      !this.tenantState ||
      this.dataStore.readText(configKey) !== configJson ||
      this.dataStore.readText(TRUSTED_SERVERS_KEY) !== trustedJson ||
      this.tenantState.publicInfosKeys.map(String).join() !== state.publicInfosKeys.map(String).join() ||
      JSON.stringify(this.tenantState.joinRequests ?? null) !== JSON.stringify(state.joinRequests ?? null);
    if (configJson === null) {
      this.dataStore.deleteTree(configKey);
    } else if (changed) {
      this.dataStore.writeText(configKey, configJson);
    }
    // The tenant manager reads trusted servers when it is created: they count
    // as directory members (peer pushes) and as trusted witnesses.
    if (changed) {
      this.dataStore.writeText(TRUSTED_SERVERS_KEY, trustedJson);
    }
    this.tenantState = state;
    if (changed || !this.core) {
      this.createCore();
    }
    if (state.exists && !this.isDirectory) {
      await this.registerWithDirectory();
    }
    return state;
  }

  /** Tell the tenant's directory object that this database exists. */
  private async registerWithDirectory(): Promise<void> {
    if (this.dataStore.readText("registered") === "1") return;
    const response = await this.directoryObject().fetch(`${INTERNAL_ORIGIN}/internal/databases/register`, {
      method: "POST",
      headers: internalHeaders(this.tenantId!, DIRECTORY_DB_ID),
      body: JSON.stringify({ dbId: this.dbId }),
    });
    if (response.ok) {
      this.dataStore.writeText("registered", "1");
    }
  }

  private createCore(): void {
    const tenantId = this.tenantId!;
    const env = this.env;
    this.tenantManager = new TenantManager({
      dataStore: this.dataStore,
      cryptoAdapter: this.cryptoAdapter,
      serverPassword: env.MINDOODB_SERVER_PASSWORD,
      storeProvider: {
        createTenantStores: () => ({
          getStore: (dbId, storeKind) => this.store(dbId, storeKind),
        }),
        listDatabases: () => (this.isDirectory ? this.registeredDatabases() : [this.dbId!]),
      },
      jwtSecretForTenant: (id) => deriveTenantJwtSecret(env, id),
      publicInfosKeysResolver: async () => this.tenantState?.publicInfosKeys ?? [],
    });

    // Peers replicate through the ordinary sync routes with a peer token from
    // the server object (same key derivation), as on the Node server.
    const trustedServers = () => this.tenantState?.trustedServers ?? [];
    let peerAuth: Promise<PeerAuthService> | null = null;
    const getPeerAuth = () =>
      (peerAuth ??= derivePeerJwtSecret(env).then(
        (jwtSecret) => new PeerAuthService(this.cryptoAdapter, trustedServers, { jwtSecret }),
      ));
    this.tenantManager.setPeerAccessControl({
      peerTokenResolver: async (token) => {
        const auth = await getPeerAuth();
        const payload = await auth.validateToken(token);
        const trusted = payload ? auth.findTrustedServerByKey(payload.publicsignkey) : null;
        return trusted
          ? {
              name: trusted.name,
              signingPublicKey: trusted.signingPublicKey,
              encryptionPublicKey: trusted.encryptionPublicKey,
            }
          : null;
      },
      trustedWitnessResolver: (receivedByPublicKey) =>
        trustedServers().some(
          (server) => server.signingPublicKey.replace(/\s+/g, "") === receivedByPublicKey.replace(/\s+/g, ""),
        ),
    });

    const config: ServerConfig = { capabilities: {}, joinRequests: this.tenantState?.joinRequests };
    const syncEvents: SyncEventPublisher = {
      listenerCount: 1,
      publish: (event) => {
        if (this.isDirectory) {
          this.eventBus.publish(event);
        } else {
          this.ctx.waitUntil(this.forwardEvent(event));
        }
        if (this.tenantState?.clusterActive) {
          this.ctx.waitUntil(this.reportToCluster(event));
        }
      },
    };
    this.core = new MindooDBServerCore({
      tenantManager: this.tenantManager,
      // System administration runs in the server object; these are inert here.
      systemAdminAuth: new SystemAdminAuthService(this.cryptoAdapter, config),
      capabilityMatcher: new CapabilityMatcher(config),
      deviceDiscovery: new DeviceDiscoveryService(this.tenantManager, this.cryptoAdapter),
      configRepository: {
        listBackups: () => [],
        loadBackup: (file) => {
          throw new Error(`Config backup not found: ${file}`);
        },
        replace: () => null,
      },
      getServerConfig: () => config,
      reloadConfig: () => undefined,
      syncEvents,
      onAcceptedWrite: (_tenantId, dbId) => {
        if (deviceKeyIndexWatchesDb(dbId)) this.ctx.waitUntil(this.reportDeviceKeysChanged());
      },
      tsaProviders: this.settings.tsaProviders,
      jsonBodyLimit: this.settings.jsonBodyLimit,
      allowInsecureSyncUrls: this.settings.allowInsecureSyncUrls,
      runInBackground: (task) => this.ctx.waitUntil(task),
      cluster: {
        mirrorsForTenant: () => [],
        syncReplicators: () => undefined,
        resolvePeerName: async (token) => (await (await getPeerAuth()).validateToken(token))?.sub,
      },
      onDirectoryWrite: async (id) => {
        this.notifyDatabasesOfDirectoryChange(id);
      },
    });
  }

  private directoryObject() {
    return databaseObject(this.env, this.tenantId!, DIRECTORY_DB_ID);
  }

  /** Let the server object push an accepted write on to the peers. */
  private async reportToCluster(event: SyncChangeEvent): Promise<void> {
    try {
      await serverObject(this.env).fetch(`${INTERNAL_ORIGIN}/internal/cluster/change`, {
        method: "POST",
        headers: internalHeaders(),
        body: JSON.stringify(event),
      });
    } catch (error) {
      console.warn("[MindooDatabaseObject] Could not report change to the cluster:", error);
    }
  }

  /** Device discovery's key index (server object) reads this tenant's keys again. */
  private async reportDeviceKeysChanged(): Promise<void> {
    try {
      await serverObject(this.env).fetch(`${INTERNAL_ORIGIN}/internal/device-keys/changed`, {
        method: "POST",
        headers: internalHeaders(),
        body: JSON.stringify({ tenantId: this.tenantId }),
      });
    } catch (error) {
      console.warn("[MindooDatabaseObject] Could not report a directory change to the device key index:", error);
    }
  }

  private async forwardEvent(event: SyncChangeEvent): Promise<void> {
    try {
      await this.directoryObject().fetch(`${INTERNAL_ORIGIN}/internal/events/publish`, {
        method: "POST",
        headers: internalHeaders(this.tenantId!, DIRECTORY_DB_ID),
        body: JSON.stringify(event),
      });
    } catch (error) {
      console.warn("[MindooDatabaseObject] Could not forward change event:", error);
    }
  }

  // ==================== Directory replica ====================

  private registeredDatabases(): string[] {
    const raw = this.dataStore.readText(DATABASES_KEY);
    return raw ? (JSON.parse(raw) as string[]) : [];
  }

  /** Directory object: let every database pull the directory and run its purges. */
  private notifyDatabasesOfDirectoryChange(tenantId: string): void {
    for (const dbId of this.registeredDatabases()) {
      this.ctx.waitUntil(
        databaseObject(this.env, tenantId, dbId)
          .fetch(`${INTERNAL_ORIGIN}/internal/directory/changed`, {
            method: "POST",
            headers: internalHeaders(tenantId, dbId),
          })
          .catch((error) => console.warn(`[MindooDatabaseObject] Notifying ${dbId} failed:`, error)),
      );
    }
  }

  /**
   * Pull new directory entries into the replicas; the directory object has one
   * of the user directory only. Returns whether anything arrived. Concurrent callers share one pull.
   */
  private async refreshDirectoryReplica(force: boolean): Promise<boolean> {
    const interval = this.isDirectory ? USER_DIRECTORY_POLL_INTERVAL_MS : DIRECTORY_POLL_INTERVAL_MS;
    if (!force && Date.now() - this.replicaCheckedAt < interval) return false;
    if (this.replicaRefresh) return this.replicaRefresh;
    this.replicaRefresh = (this.isDirectory ? this.pullUserDirectory() : this.pullDirectory()).finally(() => {
      this.replicaRefresh = null;
    });
    return this.replicaRefresh;
  }

  private async pullDirectory(): Promise<boolean> {
    const { received, userDirectory } = await this.pull(this.replica, DIRECTORY_DB_ID);
    if (received && this.tenantManager) {
      // Purge requests arrive through the directory (docs/accesscontrol.md §13).
      this.ctx.waitUntil(
        this.tenantManager
          .executePendingPurges(this.tenantId!, { dbIds: new Set([this.dbId!]) })
          .catch((error) => console.error("[MindooDatabaseObject] executePendingPurges failed:", error)),
      );
    }
    // The directory object says how far the user directory is, so that most of the time nobody has to ask there.
    const certificates =
      userDirectory !== null &&
      this.dbId !== USER_DIRECTORY_DB_ID &&
      JSON.stringify(userDirectory) !== JSON.stringify(this.userReplica.cursor) &&
      (await this.pull(this.userReplica, USER_DIRECTORY_DB_ID)).received;
    this.replicaCheckedAt = Date.now();
    return received || certificates;
  }

  /** Directory object: nobody certified a device as long as the user directory is not registered. */
  private async pullUserDirectory(): Promise<boolean> {
    const exists = this.registeredDatabases().includes(USER_DIRECTORY_DB_ID);
    const received = exists && (await this.pull(this.userReplica, USER_DIRECTORY_DB_ID)).received;
    this.replicaCheckedAt = Date.now();
    return received;
  }

  private async pull(
    replica: DirectoryReplica,
    dbId: string,
  ): Promise<{ received: boolean; userDirectory: StoreScanCursor | null }> {
    await replica.load();
    let received = false;
    for (;;) {
      const response = await databaseObject(this.env, this.tenantId!, dbId).fetch(
        `${INTERNAL_ORIGIN}/internal/directory/changes`,
        {
          method: "POST",
          headers: internalHeaders(this.tenantId!, dbId),
          body: JSON.stringify({ cursor: replica.cursor }),
        },
      );
      if (!response.ok) {
        throw new Error(`Pull of ${dbId} failed: HTTP ${response.status}`);
      }
      const page = (await response.json()) as {
        entries: SerializedEntry[];
        nextCursor: StoreScanCursor | null;
        hasMore: boolean;
        userDirectory: StoreScanCursor | null;
      };
      if (page.entries.length > 0) {
        await replica.append(page.entries, page.nextCursor ?? replica.cursor);
        received = true;
      }
      if (!page.hasMore) return { received, userDirectory: page.userDirectory };
    }
  }

  /** Directory and user directory object: one page of entries after `cursor`. */
  private async directoryChanges(request: Request): Promise<Response> {
    const { cursor } = (await request.json()) as { cursor: StoreScanCursor | null };
    if (this.isDirectory) {
      await this.userReplica.load();
      await this.refreshDirectoryReplica(false);
    }
    const store = this.store(this.dbId!, StoreKind.docs);
    const page = await store.scanEntriesSince!(cursor, DIRECTORY_PAGE_SIZE);
    const entries = await store.getEntries(page.entries.map((entry) => entry.id));
    return jsonResponse(200, {
      entries: entries.map((entry) => serializeStoreEntry(entry)),
      nextCursor: page.nextCursor,
      hasMore: page.hasMore,
      userDirectory: this.isDirectory ? this.userReplica.cursor : null,
    });
  }

  // ==================== Internal routes ====================

  private async internal(path: string, request: Request): Promise<Response> {
    const bytes = await this.rpcBytes.handle(path, request);
    if (bytes) return bytes;
    switch (path) {
      case "/internal/store-rpc":
        return this.withPayloadSlot(() => this.storeRpc(request));
      case "/internal/databases":
        if (!this.isDirectory) break;
        return jsonResponse(200, { databases: [DIRECTORY_DB_ID, ...this.registeredDatabases()] });
      case "/internal/directory/announce":
        // Directory entries arrived by peer replication.
        if (!this.isDirectory) break;
        this.notifyDatabasesOfDirectoryChange(this.tenantId!);
        return jsonResponse(200, { ok: true });
      case "/internal/wipe":
        return this.wipe();
      case "/internal/directory/changed":
        await this.loadTenantState();
        await this.refreshDirectoryReplica(true);
        return jsonResponse(200, { ok: true });
      case "/internal/directory/changes":
        if (!this.isDirectory && this.dbId !== USER_DIRECTORY_DB_ID) break;
        return this.directoryChanges(request);
      case "/internal/events/publish":
        if (!this.isDirectory) break;
        this.eventBus.publish((await request.json()) as SyncChangeEvent);
        return jsonResponse(200, { ok: true });
      case "/internal/device-lookup": {
        // Device discovery (server object): has this key a grant here?
        if (!this.isDirectory) break;
        const { signingPublicKey } = (await request.json()) as { signingPublicKey: string };
        const state = await this.loadTenantState();
        if (!state.exists) return jsonResponse(200, { match: null });
        await this.refreshDirectoryReplica(true);
        return jsonResponse(200, {
          match: await lookupDeviceInTenant(this.tenantManager!, this.tenantId!, signingPublicKey),
        });
      }
      case "/internal/device-keys": {
        // Device discovery's key index (server object): which keys answer here?
        if (!this.isDirectory) break;
        const state = await this.loadTenantState();
        if (!state.exists) return jsonResponse(200, { keys: [] });
        // A device that somebody certified a moment ago.
        await this.refreshDirectoryReplica(true);
        const { directory } = await this.tenantManager!.getTenant(this.tenantId!);
        if (typeof directory.listDiscoverySigningKeys !== "function") {
          return jsonResponse(501, { error: "directory cannot list its signing keys" });
        }
        return jsonResponse(200, { keys: await directory.listDiscoverySigningKeys() });
      }
      case "/internal/databases/register": {
        if (!this.isDirectory) break;
        const { dbId } = (await request.json()) as { dbId: string };
        const databases = new Set(this.registeredDatabases());
        databases.add(dbId);
        this.dataStore.writeText(DATABASES_KEY, JSON.stringify([...databases].sort()));
        return jsonResponse(200, { ok: true });
      }
    }
    return jsonResponse(404, { error: "Not found" });
  }

  /**
   * This object's stores for peer replication in the server object. Pulled
   * entries of purged documents are refused, as on Node.
   */
  private async storeRpc(request: Request): Promise<Response> {
    const state = await this.loadTenantState();
    if (!state.exists) {
      return jsonResponse(404, { error: "Tenant not found" });
    }
    const tenantId = this.tenantId!;
    const dbId = this.dbId!;
    const server = new StoreRpcServer({
      bytes: this.rpcBytes,
      createFactory: (scope) => ({
        createStore: (requestedDbId) => {
          if (scope !== tenantId || requestedDbId !== dbId) {
            throw new Error(`Store RPC for ${scope}/${requestedDbId} reached ${tenantId}/${dbId}`);
          }
          const guard = (store: ContentAddressedStore) =>
            dbId === DIRECTORY_DB_ID || !this.tenantManager
              ? store
              : guardStoreAgainstPurgedDocuments(store, async () =>
                  this.tenantManager!.getPurgedDocIds(tenantId, dbId),
                );
          return {
            docStore: guard(this.store(dbId, StoreKind.docs)),
            attachmentStore: guard(this.store(dbId, StoreKind.attachments)),
          };
        },
      }),
    });
    try {
      const result = await server.handle((await request.json()) as StoreRpcRequest);
      if (dbId !== DIRECTORY_DB_ID) {
        await this.registerWithDirectory();
      }
      return jsonResponse(200, { result });
    } catch (error) {
      return jsonResponse(500, { error: error instanceof Error ? error.message : String(error) });
    }
  }

  /** Delete everything of a removed tenant (the directory object first wipes the others). */
  private async wipe(): Promise<Response> {
    if (this.isDirectory) {
      for (const dbId of this.registeredDatabases()) {
        const response = await databaseObject(this.env, this.tenantId!, dbId).fetch(
          `${INTERNAL_ORIGIN}/internal/wipe`,
          { method: "POST", headers: internalHeaders(this.tenantId!, dbId) },
        );
        if (!response.ok) {
          return jsonResponse(500, { error: `Wiping ${dbId} failed` });
        }
      }
    }
    if (this.env.MINDOODB_LARGE_ENTRIES) {
      await deleteR2Prefix(this.env.MINDOODB_LARGE_ENTRIES, this.r2Prefix());
    }
    await this.ctx.storage.deleteAll();
    this.tenantState = null;
    this.tenantManager = null;
    this.core = null;
    this.replicaCheckedAt = 0;
    this.openStorage();
    return jsonResponse(200, { ok: true });
  }

  // ==================== Public routes ====================

  private async public(request: Request, url: URL): Promise<Response> {
    const route = matchRoute(request.method, url.pathname);
    if (
      route.kind !== "tenantAuth" &&
      route.kind !== "guestTicketStatus" &&
      route.kind !== "timestamp" &&
      route.kind !== "sync" &&
      route.kind !== "joinRequest" &&
      route.kind !== "tenantNotFound"
    ) {
      return jsonResponse(404, { error: "Not found" });
    }

    await this.loadTenantState();
    const core = this.core!;
    const params: Record<string, string> = { tenantId: route.tenantId };
    if (route.kind === "joinRequest" && route.id !== undefined) {
      params[route.op === "invitation" ? "invitationId" : "requestId"] = route.id;
    }
    const isUpload =
      route.kind === "sync" &&
      route.name === "putEntriesBinary" &&
      request.body !== null &&
      isBinaryEntriesRequest(request);
    const parsed = await toServerRequest(request, {
      params,
      bodyStaysInStream: isUpload,
      jsonBodyLimitBytes: this.settings.jsonBodyLimitBytes,
    });
    if (parsed instanceof Response) return parsed;
    const req = parsed;

    const rejection = core.tenantGuard(req);
    if (rejection) return toResponse(rejection);
    const clientIp = req.clientIp ?? "unknown";

    switch (route.kind) {
      case "tenantNotFound":
        return jsonResponse(404, { error: "Not found" });

      case "tenantAuth": {
        const limited = await rateLimited(
          this.env.MINDOODB_RATE_LIMIT_AUTH,
          buildAuthRateLimitKey("tenant", route.phase, req.tenantId, clientIp, req.body),
          "Too many authentication attempts, please try again later",
        );
        if (limited) return limited;
        const run = () => (route.phase === "challenge" ? core.challenge(req) : core.authenticate(req));
        await this.refreshDirectoryReplica(false);
        const response = await run();
        // The device may have been certified a moment ago. A challenge can be used once, so only this step is repeated.
        return toResponse(
          route.phase === "challenge" && response.status >= 400 && (await this.refreshDirectoryReplica(true))
            ? await run()
            : response,
        );
      }

      case "guestTicketStatus": {
        // Guest tickets (docs/accesscontrol.md §6.14): the owner's view of
        // wrong PINs, lock and sign-ins, kept by this (directory) object, which
        // signs guests in. Deposited documents and bytes are counted by the
        // object of the ticket's database and are not part of this answer.
        const limited = await rateLimited(
          this.env.MINDOODB_RATE_LIMIT_AUTH,
          buildAuthRateLimitKey("tenant", "authenticate", req.tenantId, clientIp, req.body),
          "Too many requests, please try again later",
        );
        if (limited) return limited;
        return toResponse(await core.guestTicketStatus(req));
      }

      case "timestamp": {
        const denied = await core.timestampAuthGuard(req);
        if (denied) return toResponse(denied);
        const limited = await rateLimited(
          this.env.MINDOODB_RATE_LIMIT_TIMESTAMP,
          buildTimestampRateLimitKey("burst", req.tenantId, req.timestampPrincipal, clientIp),
          "Too many timestamp requests, please try again shortly",
        );
        if (limited) return limited;
        return toResponse(await core.timestampRequest(req));
      }

      case "sync":
        return this.sync(request, req, route.storeKind, route.name, isUpload);

      case "joinRequest":
        return this.joinRequest(req, route.op);
    }
  }

  /**
   * Invitation / join-request inbox (docs/invitations.md), served by the
   * tenant's `joinrequests` object: requests are documents of that database,
   * invitations are read from the directory replica, and the bookkeeping
   * (used link nonces, devices per invitation) lives in this object's storage.
   */
  private async joinRequest(req: ServerRequest, op: JoinRequestOp): Promise<Response> {
    const core = this.core!;
    const run = () => {
      switch (op) {
        case "invitation": return core.getInvitation(req);
        case "submit": return core.submitJoinRequest(req);
        case "summary": return core.joinRequestSummary(req);
        case "status": return core.joinRequestStatus(req);
        case "withdraw": return core.withdrawJoinRequest(req);
      }
    };
    await this.refreshDirectoryReplica(false);
    let response = await run();
    // An invitation or a member's key may have reached the directory a moment
    // ago: refresh the replica once and retry (status reads need no directory).
    if (
      op !== "status" &&
      (response.status === 403 || response.status === 404) &&
      (await this.refreshDirectoryReplica(true))
    ) {
      response = await run();
    }
    return toResponse(response);
  }

  private async sync(
    request: Request,
    req: ServerRequest,
    storeKind: StoreKind,
    name: Parameters<MindooDBServerCore["sync"]>[0],
    isUpload: boolean,
  ): Promise<Response> {
    const core = this.core!;
    await this.refreshDirectoryReplica(false);
    await core.resolveSyncPrincipal(req);
    const limited = await rateLimited(
      this.env.MINDOODB_RATE_LIMIT_SYNC,
      buildSyncRateLimitKey(req.tenantId, req.syncPrincipal, req.clientIp ?? "unknown"),
      "Too many sync requests, please try again later",
    );
    if (limited) return limited;

    if (name === "events") {
      if (request.headers.get(INTERNAL_HEADER.eventsGatePassed) === "1") {
        return this.openEventStream({ tenantId: req.tenantId!, storeKind }, () =>
          this.mayKeepGatedEventStream(req, storeKind),
        );
      }
      const response = await core.sync("events", req, storeKind);
      return isEventStreamResponse(response)
        ? this.openEventStream(response.events, () => core.mayKeepEventStream(req, storeKind))
        : toResponse(response);
    }

    if (isUpload) return this.upload(request, req, storeKind);
    if (name === "getEntriesBinary") return this.download(req, storeKind);
    return toResponse(await this.runSync(name, req, storeKind));
  }

  private async runSync(
    name: Parameters<MindooDBServerCore["sync"]>[0],
    req: ServerRequest,
    storeKind: StoreKind,
    session?: TransportSession,
  ): Promise<ServerResponse> {
    const carriesPayload = PAYLOAD_ROUTES.has(name);
    const run = () => this.core!.sync(name, req, storeKind, session);
    let response = carriesPayload ? await this.withPayloadSlot(run) : await run();
    // A grant or a new device key may have reached the directory a moment
    // ago: refresh the replica once and retry a denied request.
    if (
      (response.status === 401 || response.status === 403 || response.status === 404) &&
      (await this.refreshDirectoryReplica(true))
    ) {
      response = carriesPayload ? await this.withPayloadSlot(run) : await run();
    }
    return response;
  }

  /**
   * `getEntriesBinary` as a stream: a few entries at a time are read and
   * encrypted, the next ones when the client has taken those in. Every part
   * checks the reader's rights like a request of its own.
   */
  private async download(req: ServerRequest, storeKind: StoreKind): Promise<Response> {
    const asked: unknown = req.body?.ids;
    if (
      !Array.isArray(asked) ||
      asked.length === 0 ||
      asked.length > MAX_ENTRY_IDS ||
      asked.some((id) => typeof id !== "string")
    ) {
      return toResponse(await this.runSync("getEntriesBinary", req, storeKind));
    }
    const ids = [...new Set(asked as string[])];
    const entries = this.store(this.dbId!, storeKind);
    let position = 0;
    /** The next ids whose entries make up one part, and their size. */
    const nextIds = async () => {
      const part: string[] = [];
      let bytes = 0;
      while (position < ids.length && part.length < DOWNLOAD_PART_ENTRIES) {
        const size = (await entries.getEntryMetadata(ids[position]))?.encryptedSize ?? 0;
        if (part.length > 0 && bytes + size > DOWNLOAD_PART_BYTES) break;
        part.push(ids[position++]);
        bytes += size;
      }
      return { part, bytes };
    };
    const session: TransportSession = {};
    const load = (part: string[]) =>
      this.runSync("getEntriesBinary", { ...req, body: { ...req.body, ids: part } }, storeKind, session);

    const first = await nextIds();
    await this.transferBudget.reserve(first.bytes);
    let response: ServerResponse;
    try {
      response = await load(first.part);
    } catch (error) {
      this.transferBudget.release(first.bytes);
      throw error;
    }
    if (!isBytesResponse(response)) {
      this.transferBudget.release(first.bytes);
      return toResponse(response);
    }
    const body = streamParts(this.transferBudget, response.bytes, first.bytes, async () => {
      const { part, bytes } = await nextIds();
      if (part.length === 0) return null;
      return {
        bytes,
        load: async () => {
          const more = await load(part);
          if (!isBytesResponse(more)) throw new Error(`Transfer broke off: HTTP ${more.status}`);
          // The header, with the key all parts share, was in the first part.
          return more.bytes.subarray(4 + new DataView(more.bytes.buffer, more.bytes.byteOffset).getUint32(0, false));
        },
      };
    });
    return new Response(body, { status: response.status, headers: response.headers });
  }

  /**
   * `putEntriesBinary` from the request stream. Attachment chunks are stored
   * while the rest still arrives, as if the client had sent smaller requests;
   * an upload that breaks off leaves complete chunks, which the next attempt
   * finds. Document entries of one request are checked together and stay one
   * batch.
   */
  private async upload(request: Request, req: ServerRequest, storeKind: StoreKind): Promise<Response> {
    const limitBytes = this.settings.jsonBodyLimitBytes;
    const reader = new ByteReader(request.body!, limitBytes);
    const receipts: unknown[] = [];
    const rejected: unknown[] = [];
    let failure: ServerResponse | null = null;
    const store = async (rawBody: Uint8Array): Promise<boolean> => {
      const response = await this.runSync("putEntriesBinary", { ...req, rawBody }, storeKind);
      if (response.status !== 200 || !isJsonResponse(response)) {
        failure = response;
        return false;
      }
      const ack = response.json as { receipts: unknown[]; rejected: unknown[] };
      for (const receipt of ack.receipts) receipts.push(receipt);
      for (const entry of ack.rejected) rejected.push(entry);
      return true;
    };

    try {
      if (storeKind === StoreKind.attachments) {
        await storeUploadInBatches(reader, this.transferBudget, UPLOAD_PART_BYTES, store);
      } else {
        const bytes = contentLength(request) ?? limitBytes ?? TRANSFER_BUDGET_BYTES;
        await this.transferBudget.reserve(bytes);
        try {
          await store(await reader.rest(contentLength(request)));
        } finally {
          this.transferBudget.release(bytes);
        }
      }
    } catch (error) {
      if (!(error instanceof UploadBodyError)) throw error;
      failure = { status: error.status, json: { error: error.message } };
    }
    if (failure) {
      await reader.discard();
      return toResponse(failure);
    }
    return jsonResponse(200, { success: true, receipts, rejected });
  }

  /**
   * Whether a stream that is gated on another database may stay open: the
   * device has to be granted in this directory object, and that database's
   * object, which the Worker asked when the stream opened, has to agree again.
   */
  private async mayKeepGatedEventStream(req: ServerRequest, storeKind: StoreKind): Promise<boolean> {
    const core = this.core!;
    const inDirectory = { ...req, query: { ...req.query, dbId: DIRECTORY_DB_ID } };
    if (!(await core.mayKeepEventStream(inDirectory, storeKind))) return false;
    const dbId = String(req.query.dbId);
    const { headers } = await core.withRenewedToken(req);
    const gate = await databaseObject(this.env, req.tenantId!, dbId).fetch(
      `${INTERNAL_ORIGIN}/${req.tenantId}/sync/${storeKind}/capabilities?dbId=${encodeURIComponent(dbId)}`,
      { headers: { ...internalHeaders(req.tenantId!, dbId), authorization: headers.authorization! } },
    );
    await gate.body?.cancel();
    return saysNothingAgainstAccess(gate.status);
  }

  /** Server-Sent-Events stream on the tenant's event bus (directory object only). */
  private openEventStream(subscription: SyncEventStreamSpec, mayStay: () => Promise<boolean>): Response {
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const writer = writable.getWriter();
    const encoder = new TextEncoder();
    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      access.stop();
      clearInterval(heartbeat);
      unsubscribe();
      writer.close().catch(() => undefined);
    };
    const write = (frame: string) => {
      if (closed) return;
      writer.write(encoder.encode(frame)).catch(cleanup);
    };

    const access = new EventStreamAccess(subscription.tenantId, mayStay, cleanup);
    write(formatSyncHelloEvent());
    const unsubscribe = this.eventBus.subscribe((event) => {
      const frame = formatSyncChangeEvent(subscription, event);
      if (frame) write(frame);
      access.onChange(event);
    });
    const heartbeat = setInterval(() => {
      write(formatSyncHeartbeat(Date.now()));
      access.verify();
    }, SYNC_EVENT_HEARTBEAT_MS);
    console.log(
      `[MindooDatabaseObject] SSE subscriber connected tenant=${subscription.tenantId} storeKind=${subscription.storeKind} subscribers=${this.eventBus.listenerCount}`,
    );

    return new Response(readable, {
      status: 200,
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-cache, no-transform",
        "x-accel-buffering": "no",
      },
    });
  }
}
