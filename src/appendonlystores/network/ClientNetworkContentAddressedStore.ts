import type { ContentAddressedStore } from "../../core/types";
import type { GuestTicketStatus } from "../../core/guestTickets";
import type {
  StoreEntry,
  StoreEntryMetadata,
  StoreEntryType,
  StoreScanCursor,
  StoreScanFilters,
  StoreScanResult,
  StoreIdBloomSummary,
  StoreCompactionStatus,
} from "../../core/types";
import type {
  AttachmentReadPlan,
  AttachmentReadPlanOptions,
  DocumentMaterializationBatchPlan,
  DocumentMaterializationPlan,
  MaterializationPlanOptions,
  PutEntriesAck,
  StoreHead,
  StoreKind,
} from "../../core/appendonlystores/types";
import type { CryptoAdapter } from "../../core/crypto/CryptoAdapter";
import { authChallengeSigningBytes } from "../../core/crypto/AuthChallenge";
import type { NetworkTransport } from "../../core/appendonlystores/network/NetworkTransport";
import type {
  NetworkEncryptedEntry,
  NetworkSessionEncryptedEntry,
  SessionEncryptedEntriesBatch,
  StoreChangeEvent,
  StoreLiveEvent,
  NetworkSyncCapabilities,
} from "../../core/appendonlystores/network/types";
import { NetworkError, NetworkErrorType } from "../../core/appendonlystores/network/types";
import { RSAEncryption } from "../../core/crypto/RSAEncryption";
import { bytesToBase64 } from "../../core/utils/base64";
import { Logger, MindooLogger, getDefaultLogLevel } from "../../core/logging";
import { createIdBloomSummary } from "../../core/appendonlystores/bloom";
import type { FetchKeyCertificate } from "../../core/fetchkeys/FetchKeyCertificate";
import { negotiateSync } from "../../core/accesscontrol/receiptValidation";

type SharedAuthenticationState = {
  accessToken: string | null;
  tokenExpiry: number;
  authenticationPromise: Promise<string> | null;
};

type MindooDBGlobalAuthState = typeof globalThis & {
  __mindoodbSharedAuthenticationState?: Map<string, SharedAuthenticationState>;
};

/**
 * `getIdentity()` must be a string. A lazy Iroh Proxy used to return a
 * Promise, which stringified as `[object Promise]` and split both the
 * auth-share cache and the persisted sync-cursor key.
 */
const UNKNOWN_TRANSPORT_IDENTITY = "unknown";

/**
 * Upper bound for remembered scan metadata (payload-only getEntries). A sync
 * holds at most the page in transfer plus the prefetched next one (2 × 1,000
 * at the default page size); the margin covers larger pages.
 */
const SCANNED_METADATA_LIMIT = 10_000;

function resolveTransportIdentity(transport: NetworkTransport): string {
  const identity = transport.getIdentity?.();
  return typeof identity === "string" && identity.length > 0 ? identity : UNKNOWN_TRANSPORT_IDENTITY;
}

/**
 * Capabilities are per server+db+store, not per ClientNetworkStore instance.
 * Only share when the transport has a real identity: mocks that omit
 * `getIdentity()` all collapse to {@link UNKNOWN_TRANSPORT_IDENTITY} and would
 * otherwise leak one server's caps onto the next (see Materialization tests).
 */
const sharedCapabilitiesByIdentity = new Map<string, NetworkSyncCapabilities>();

function canShareCapabilities(transport: NetworkTransport): boolean {
  return resolveTransportIdentity(transport) !== UNKNOWN_TRANSPORT_IDENTITY;
}

/**
 * Client-side network ContentAddressedStore that forwards all operations to a remote server.
 * 
 * This store acts as a pure remote proxy:
 * 1. All read/write operations are forwarded to the remote server
 * 2. Authenticates with the remote peer using challenge-response
 * 3. Decrypts RSA-encrypted entries received from the network
 * 
 * Usage patterns:
 * 1. **Direct remote**: Instantiate MindooDB with ClientNetworkContentAddressedStore for
 *    transparent remote read/write operations.
 * 2. **Sync-based**: Use a local store (e.g., InMemoryContentAddressedStore) with MindooDB,
 *    then sync with a ClientNetworkContentAddressedStore via pullChangesFrom/pushChangesTo.
 */
/** One `subscribeToLive` caller; `channels: null` = the main channel only. */
interface LiveSubscriber {
  onMessage: (event: StoreLiveEvent) => void;
  channels: Set<string> | null;
  onState?: (state: "connecting" | "connected" | "unavailable") => void;
}

export class ClientNetworkContentAddressedStore implements ContentAddressedStore {
  private dbId: string;
  private readonly storeKind: StoreKind;
  private transport: NetworkTransport;
  private rsaEncryption: RSAEncryption;
  private privateEncryptionKey: CryptoKey | string;
  private username: string;
  private signingKey: CryptoKey;
  /** PEM of the device signing public key; sent with challenge for multi-device auth. */
  private signingPublicKeyPem: string | undefined;
  private cryptoAdapter: CryptoAdapter;
  
  // Cached access token
  private accessToken: string | null = null;
  private tokenExpiry: number = 0;
  private authenticationPromise: Promise<string> | null = null;
  private logger: Logger;
  private capabilitiesCache: NetworkSyncCapabilities | null = null;
  private capabilitiesPromise: Promise<NetworkSyncCapabilities> | null = null;
  private syncAuthOverride: {
    username: string;
    signingKey: CryptoKey;
    /** PEM for the override signing key — must match `signingKey` for challenge auth. */
    signingPublicKey?: string;
    privateEncryptionKey?: CryptoKey | string;
  } | null = null;
  private _syncAbortSignal?: AbortSignal;
  /**
   * Metadata of entries returned by recent `scanEntriesSince` pages, kept
   * until `getEntries` fetches their payloads (capability
   * `supportsPayloadOnlyEntries`). A sync always fetches the entries of the
   * page it just scanned, so this lets the payload request skip the metadata
   * the client already has. Bounded: see {@link SCANNED_METADATA_LIMIT}.
   */
  private scannedMetadata = new Map<string, StoreEntryMetadata>();
  /**
   * Supplies a ready-made bearer token instead of running the tenant
   * challenge-response handshake.
   *
   * Used by server-to-server replication: a peer authenticates once at the
   * cluster level (`/system/peer/authenticate`) against `trusted-servers.json`
   * and holds no tenant grant, so the per-tenant handshake would always fail.
   * Everything else — the entire sync protocol — is identical, which is the
   * point: the mesh reuses the client protocol rather than inventing a second
   * replication format.
   */
  private externalTokenProvider: (() => Promise<string>) | null = null;
  private fetchKeyCertificate: FetchKeyCertificate | null = null;

  /**
   * Create a new ClientNetworkContentAddressedStore.
   * 
   * @param dbId The database ID
   * @param transport The network transport for remote communication
   * @param cryptoAdapter The crypto adapter for encryption
   * @param username The username for authentication
   * @param signingKey The user's private signing key (for signing challenges)
   * @param privateEncryptionKey The user's private RSA key (for decrypting received entries)
   * @param logger Optional logger instance
   * @param signingPublicKeyPem Optional device signing public key (PEM). Sent with
   *        the auth challenge so the server can detect a second-device key that is
   *        not yet in its directory copy (instead of a vague "Invalid signature").
   */
  constructor(
    dbId: string,
    storeKind: StoreKind,
    transport: NetworkTransport,
    cryptoAdapter: CryptoAdapter,
    username: string,
    signingKey: CryptoKey,
    privateEncryptionKey: CryptoKey | string,
    logger?: Logger,
    signingPublicKeyPem?: string,
  ) {
    this.dbId = dbId;
    this.storeKind = storeKind;
    this.transport = transport;
    this.cryptoAdapter = cryptoAdapter;
    this.username = username;
    this.signingKey = signingKey;
    this.privateEncryptionKey = privateEncryptionKey;
    this.signingPublicKeyPem =
      typeof signingPublicKeyPem === "string" && signingPublicKeyPem.trim().length > 0
        ? signingPublicKeyPem.trim()
        : undefined;
    this.logger =
      logger ||
      new MindooLogger(getDefaultLogLevel(), `ClientNetworkStore:${dbId}:${storeKind}`, true);
    const rsaLogger = this.logger.createChild("RSAEncryption");
    this.rsaEncryption = new RSAEncryption(cryptoAdapter, rsaLogger);
  }

  getId(): string {
    return this.dbId;
  }

  getStoreKind(): StoreKind {
    return this.storeKind;
  }

  getCacheIdentity(): string {
    const transportId = resolveTransportIdentity(this.transport);
    return `net:${transportId}/${this.dbId}/${this.storeKind}`;
  }

  setSyncAbortSignal(signal?: AbortSignal): void {
    this._syncAbortSignal = signal;
    if ('setSyncAbortSignal' in this.transport) {
      (this.transport as { setSyncAbortSignal(signal?: AbortSignal): void }).setSyncAbortSignal(signal);
    }
  }

  private throwIfSyncAborted(): void {
    if (this._syncAbortSignal?.aborted) {
      const error = new Error("Sync cancelled");
      error.name = "AbortError";
      throw error;
    }
  }

  /**
   * Store entries to the remote store.
   * The entries are pushed to the server immediately.
   *
   * Returns a {@link PutEntriesAck}: witness receipts for the accepted
   * entries plus the per-entry rejections the server skipped
   * (signature-class validation failures, sync-v5). The sync orchestrator
   * applies the receipts locally and reports the rejections without failing
   * the push.
   */
  async putEntries(entries: StoreEntry[]): Promise<PutEntriesAck> {
    if (entries.length === 0) {
      return { receipts: [], rejected: [] };
    }

    return this.withTransparentReauth("putEntries", async () => {
      this.logger.debug(`Pushing ${entries.length} entries to remote`);
      const capabilities = await this.getCapabilities();
      const token = await this.ensureAuthenticated();
      // The server stamps witness receipts onto accepted entries and returns
      // them so the pushing client can persist the attestation locally
      // (docs/accesscontrol.md §5.3). Surface them to the sync orchestrator.
      //
      // Binary wire format v2 (sync-v5, phase 3) is preferred when both sides
      // support it: no base64 inflation, no large-JSON parse on the server.
      const ack =
        capabilities.supportsBinaryEntries && this.transport.putEntriesBinary
          ? await this.transport.putEntriesBinary(token, entries)
          : await this.transport.putEntries(token, entries);
      if (ack.rejected.length > 0) {
        this.logger.warn(
          `Remote rejected ${ack.rejected.length} of ${entries.length} pushed entries: ` +
            ack.rejected.map((r) => r.reason).join("; "),
        );
      }
      this.logger.debug(
        `Successfully pushed ${entries.length} entries (${ack.receipts.length} receipts, ${ack.rejected.length} rejected)`,
      );
      return ack;
    });
  }

  /**
   * Get entries from the remote store by their IDs.
   *
   * The remote leaves out what it does not have or may not show. An answer that
   * was cut off between two entries looks the same, and a sync that took it for
   * complete would move its cursor past the rest. So the client asks again for
   * what is lacking, and fails if the remote then still knows of it.
   *
   * @param ids The IDs of entries to retrieve
   * @returns The entries with decrypted payloads
   */
  async getEntries(ids: string[]): Promise<StoreEntry[]> {
    const entries: StoreEntry[] = [];
    let missing = [...new Set(ids)];
    while (missing.length > 0) {
      const answer = await this.fetchEntries(missing);
      entries.push(...answer);
      const received = new Set(answer.map((entry) => entry.id));
      const rest = missing.filter((id) => !received.has(id));
      if (rest.length === missing.length) break;
      missing = rest;
    }
    // Answers keep the order of the request, so a cut takes the last one.
    if (missing.length > 0 && (await this.getEntryMetadata(missing[missing.length - 1]))) {
      throw new NetworkError(
        NetworkErrorType.SERVER_ERROR,
        `Remote left out ${missing.length} of ${ids.length} entries although it has them`,
      );
    }
    return entries;
  }

  private async fetchEntries(ids: string[]): Promise<StoreEntry[]> {
    if (ids.length === 0) {
      return [];
    }

    return this.withTransparentReauth("getEntries", async () => {
      this.logger.debug(`Getting ${ids.length} entries from remote`);
      this.throwIfSyncAborted();

      // Session-key transport format (sync-v5, phase 2): one RSA decrypt per
      // batch instead of per entry. Falls back to the legacy per-entry-RSA
      // format when the server does not advertise support.
      const capabilities = await this.getCapabilities();

      // Binary wire format v2 (sync-v5, phase 3): same session-key encryption,
      // but octet-stream framing instead of JSON+base64.
      if (
        capabilities.supportsBinaryEntries &&
        capabilities.supportsSessionKeyWrap &&
        capabilities.supportsPayloadOnlyEntries &&
        this.transport.getEntryPayloadsBinary &&
        ids.some((id) => this.scannedMetadata.has(id))
      ) {
        return this.getEntriesUsingScannedMetadata(ids);
      }

      if (
        capabilities.supportsBinaryEntries &&
        capabilities.supportsSessionKeyWrap &&
        this.transport.getEntriesBinary
      ) {
        const token = await this.ensureAuthenticated();
        const batch = await this.transport.getEntriesBinary(token, ids);
        this.logger.debug(`Received ${batch.entries.length} session-encrypted entries from remote (binary)`);
        this.throwIfSyncAborted();
        const entries = await this.decryptSessionEncryptedEntries(batch);
        this.logger.debug(`Decrypted ${entries.length} entries (binary, session key)`);
        return entries;
      }

      if (capabilities.supportsSessionKeyWrap && this.transport.getEntriesSessionWrapped) {
        const token = await this.ensureAuthenticated();
        const batch = await this.transport.getEntriesSessionWrapped(token, ids);
        this.logger.debug(`Received ${batch.entries.length} session-encrypted entries from remote`);
        this.throwIfSyncAborted();
        const entries = await this.decryptSessionEncryptedEntries(batch);
        this.logger.debug(`Decrypted ${entries.length} entries (session key)`);
        return entries;
      }

      const token = await this.ensureAuthenticated();
      const encryptedEntries = await this.transport.getEntries(token, ids);
      this.logger.debug(`Received ${encryptedEntries.length} encrypted entries from remote`);

      // Decrypt the RSA layer for each entry
      this.throwIfSyncAborted();
      const entries = await this.decryptNetworkEntries(encryptedEntries);
      this.logger.debug(`Decrypted ${entries.length} entries`);

      return entries;
    });
  }

  async getEntryMetadata(id: string): Promise<StoreEntryMetadata | null> {
    return this.withTransparentReauth("getEntryMetadata", async () => {
      this.logger.debug(`Getting metadata for entry ${id} from remote`);
      const token = await this.ensureAuthenticated();
      return this.transport.getEntryMetadata(token, id);
    });
  }

  async planAttachmentReadByWalkingMetadata(
    lastChunkId: string,
    attachmentSize: number,
    options: AttachmentReadPlanOptions,
  ): Promise<AttachmentReadPlan> {
    return this.withTransparentReauth("planAttachmentReadByWalkingMetadata", async () => {
      const capabilities = await this.getCapabilities();
      if (!capabilities.supportsAttachmentReadPlanning || !this.transport.planAttachmentReadByWalkingMetadata) {
        throw new Error("Remote server does not support required attachment read planning protocol");
      }
      const token = await this.ensureAuthenticated();
      return this.transport.planAttachmentReadByWalkingMetadata(token, lastChunkId, attachmentSize, options);
    });
  }

  /**
   * Check which IDs exist in the remote store.
   * 
   * @param ids The IDs to check
   * @returns List of IDs that exist in the remote store
   */
  async hasEntries(ids: string[]): Promise<string[]> {
    if (ids.length === 0) {
      return [];
    }

    return this.withTransparentReauth("hasEntries", async () => {
      this.logger.debug(`Checking ${ids.length} IDs in remote`);
      const token = await this.ensureAuthenticated();
      const existingIds = await this.transport.hasEntries(token, ids);
      this.logger.debug(`Found ${existingIds.length} existing entries`);
      return existingIds;
    });
  }

  /**
   * The server's state of guest tickets the current user owns
   * (docs/accesscontrol.md §6.14): wrong PINs, whether it is locked, sign-ins,
   * deposited documents and bytes. Tickets the user does not own are left out.
   */
  async getGuestTicketStatus(ticketIds: string[]): Promise<GuestTicketStatus[]> {
    if (ticketIds.length === 0) return [];
    const transport = this.transport;
    if (typeof transport.getGuestTicketStatus !== "function") {
      throw new Error("This transport does not report guest ticket status");
    }
    return this.withTransparentReauth("getGuestTicketStatus", async () => {
      const token = await this.ensureAuthenticated();
      return transport.getGuestTicketStatus!(token, ticketIds);
    });
  }

  /**
   * Find new entries from the remote store.
   * 
   * @param knownIds The list of entry IDs we already have
   * @returns List of new entry metadata from the remote store
   */
  async findNewEntries(knownIds: string[]): Promise<StoreEntryMetadata[]> {
    return this.withTransparentReauth("findNewEntries", async () => {
      this.logger.debug(`Finding new entries from remote`);
      const token = await this.ensureAuthenticated();
      //TODO improve this by using a bloom filter
      const newEntries = await this.transport.findNewEntries(token, knownIds);

      this.logger.debug(`Found ${newEntries.length} new entries from remote`);
      return newEntries;
    });
  }

  /**
   * Find new entries for a specific document from the remote store.
   */
  async findNewEntriesForDoc(knownIds: string[], docId: string): Promise<StoreEntryMetadata[]> {
    return this.withTransparentReauth("findNewEntriesForDoc", async () => {
      this.logger.debug(`Finding new entries for doc ${docId} from remote`);
      const token = await this.ensureAuthenticated();
      const newEntries = await this.transport.findNewEntriesForDoc(token, knownIds, docId);

      this.logger.debug(`Found ${newEntries.length} new entries for doc ${docId}`);
      return newEntries;
    });
  }

  /**
   * Find entries by type and creation date range from the remote store.
   */
  async findEntries(
    type: StoreEntryType,
    creationDateFrom: number | null,
    creationDateUntil: number | null
  ): Promise<StoreEntryMetadata[]> {
    return this.withTransparentReauth("findEntries", async () => {
      this.logger.debug(`Finding entries of type ${type} from remote`);
      const token = await this.ensureAuthenticated();
      const entries = await this.transport.findEntries(
        token,
        type,
        creationDateFrom,
        creationDateUntil
      );

      this.logger.debug(`Found ${entries.length} entries of type ${type}`);
      return entries;
    });
  }

  private supportsReceiptOrderCursorProtocol(
    capabilities: NetworkSyncCapabilities,
  ): boolean {
    const match = /^sync-v(\d+)$/.exec(capabilities.protocolVersion);
    const version = match ? Number(match[1]) : 0;
    return version >= 4;
  }

  /**
   * Get all entry IDs from the remote store.
   * Used for synchronization to identify which entries the remote has.
   */
  async getAllIds(): Promise<string[]> {
    return this.withTransparentReauth("getAllIds", async () => {
      this.logger.debug(`Getting all entry IDs from remote`);
      const token = await this.ensureAuthenticated();
      const allIds = await this.transport.getAllIds(token);

      this.logger.debug(`Remote has ${allIds.length} entry IDs`);
      return allIds;
    });
  }

  /**
   * Cursor-based metadata scan from the remote store.
   * Uses transport-native scan support when available, with a compatibility fallback.
   */
  async scanEntriesSince(
    cursor: StoreScanCursor | null,
    limit: number = Number.MAX_SAFE_INTEGER,
    filters?: StoreScanFilters
  ): Promise<StoreScanResult> {
    return this.withTransparentReauth("scanEntriesSince", async () => {
      const capabilities = await this.getCapabilities();
      if (
        capabilities.supportsCursorScan &&
        this.transport.scanEntriesSince &&
        this.supportsReceiptOrderCursorProtocol(capabilities)
      ) {
        const token = await this.ensureAuthenticated();
        const result = await this.transport.scanEntriesSince(token, cursor, limit, filters);
        if (capabilities.supportsPayloadOnlyEntries && this.transport.getEntryPayloadsBinary) {
          this.rememberScannedMetadata(result.entries);
        }
        return result;
      }

      // Compatibility fallback: fetch metadata via legacy endpoint and paginate client-side.
      const all = await this.findNewEntries([]);
      const filtered = all
        .filter((meta) => {
          if (filters?.docId && meta.docId !== filters.docId) {
            return false;
          }
          if (filters?.entryTypes && filters.entryTypes.length > 0 && !filters.entryTypes.includes(meta.entryType)) {
            return false;
          }
          if (filters?.creationDateFrom !== undefined && filters.creationDateFrom !== null && meta.createdAt < filters.creationDateFrom) {
            return false;
          }
          if (filters?.creationDateUntil !== undefined && filters.creationDateUntil !== null && meta.createdAt >= filters.creationDateUntil) {
            return false;
          }
          return true;
        })
        .sort((a, b) => {
          const leftReceiptOrder = a.receiptOrder ?? 0;
          const rightReceiptOrder = b.receiptOrder ?? 0;
          return leftReceiptOrder === rightReceiptOrder
            ? a.id.localeCompare(b.id)
            : leftReceiptOrder - rightReceiptOrder;
        });

      const startIndex =
        cursor === null
          ? 0
          : filtered.findIndex((meta) =>
              (meta.receiptOrder ?? 0) > cursor.receiptOrder ||
              ((meta.receiptOrder ?? 0) === cursor.receiptOrder && meta.id > cursor.id)
            );

      if (startIndex === -1) {
        return { entries: [], nextCursor: cursor, hasMore: false };
      }

      const page = filtered.slice(startIndex, startIndex + limit);
      const last = page.length > 0 ? page[page.length - 1] : null;
      return {
        entries: page,
        nextCursor: last ? { receiptOrder: last.receiptOrder ?? 0, id: last.id } : cursor,
        hasMore: startIndex + page.length < filtered.length,
      };
    });
  }

  /**
   * Fetch the remote store head (`{ epoch, maxReceiptOrder }`) for
   * persisted-cursor sync (sync-v5, phase 1). Throws when the remote server
   * does not advertise `supportsStoreHead`; callers that want a soft
   * fallback should catch and treat it as "head unknown".
   */
  async getStoreHead(): Promise<StoreHead> {
    return this.withTransparentReauth("getStoreHead", async () => {
      const capabilities = await this.getCapabilities();
      if (!capabilities.supportsStoreHead || !this.transport.getStoreHead) {
        throw new Error("Remote server does not support getStoreHead");
      }
      const token = await this.ensureAuthenticated();
      return this.transport.getStoreHead(token);
    });
  }

  async getIdBloomSummary(): Promise<StoreIdBloomSummary> {
    return this.withTransparentReauth("getIdBloomSummary", async () => {
      const capabilities = await this.getCapabilities();
      if (capabilities.supportsIdBloomSummary && this.transport.getIdBloomSummary) {
        const token = await this.ensureAuthenticated();
        return this.transport.getIdBloomSummary(token);
      }

      // Compatibility fallback for older transports.
      const ids = await this.getAllIds();
      return createIdBloomSummary(ids);
    });
  }

  async getCapabilities(): Promise<NetworkSyncCapabilities> {
    if (this.capabilitiesCache) {
      return this.capabilitiesCache;
    }
    const sharedIdentity = this.getCacheIdentity();
    if (canShareCapabilities(this.transport)) {
      const shared = sharedCapabilitiesByIdentity.get(sharedIdentity);
      if (shared) {
        this.capabilitiesCache = shared;
        return shared;
      }
    }
    if (this.capabilitiesPromise) {
      return this.capabilitiesPromise;
    }
    this.capabilitiesPromise = this.withTransparentReauth("getCapabilities", async () => {
      const token = await this.ensureAuthenticated();
      if (this.transport.getCapabilities) {
        const capabilities = await this.transport.getCapabilities(token);
        // Clock-skew guard (docs/accesscontrol.md §4): if the server reports its
        // time and our local clock diverges beyond tolerance, refuse to sync —
        // a wrong local clock would make `createdAt`/trusted-time decisions
        // unsafe. Only the clock-skew arm is enforced here (no strict mode), so
        // servers that do not report `serverTime` are unaffected.
        const negotiation = negotiateSync(Date.now(), {
          serverTime: capabilities.serverTime,
          supportsAccessControlV1: capabilities.supportsAccessControlV1,
        });
        if (!negotiation.ok) {
          throw new NetworkError(
            NetworkErrorType.SERVER_ERROR,
            `Refusing to sync: ${negotiation.reason}`,
          );
        }
        this.capabilitiesCache = capabilities;
        if (canShareCapabilities(this.transport)) {
          sharedCapabilitiesByIdentity.set(sharedIdentity, capabilities);
        }
        return this.capabilitiesCache;
      }
      this.capabilitiesCache = {
        protocolVersion: "sync-v1",
        supportsCursorScan: false,
        supportsIdBloomSummary: false,
        supportsCompactionStatus: false,
        supportsMaterializationPlanning: false,
        supportsBatchMaterializationPlanning: false,
        supportsAttachmentReadPlanning: false,
      };
      if (canShareCapabilities(this.transport)) {
        sharedCapabilitiesByIdentity.set(sharedIdentity, this.capabilitiesCache);
      }
      return this.capabilitiesCache;
    });
    try {
      return await this.capabilitiesPromise;
    } finally {
      if (this.capabilitiesPromise) {
        this.capabilitiesPromise = null;
      }
    }
  }

  /**
   * Subscribe to the server's live change feed (sync-v5, phase 5).
   *
   * Opens the SSE stream via the transport and keeps it alive with
   * auto-reconnect and exponential backoff (1 s → 60 s, reset on every
   * received event / orderly close). When the server does not advertise
   * `supportsChangeEvents` (or the transport cannot stream), the
   * subscription deactivates itself silently — callers keep their existing
   * polling behavior.
   *
   * The server does not replay changes announced while the stream was down
   * (server restart, network loss, before the first connect). `onConnected`
   * runs every time the stream is (re)established, so the caller can catch
   * up with a pull.
   *
   * @returns an unsubscribe function that closes the stream and stops
   *          reconnecting.
   */
  subscribeToChanges(
    onChange: (event: StoreChangeEvent) => void,
    options?: { onConnected?: () => void },
  ): () => void {
    const controller = new AbortController();
    void this.runChangeSubscriptionLoop(onChange, controller.signal, options?.onConnected);
    return () => controller.abort();
  }

  /**
   * This client's id on live channels, so the server does not echo its own
   * messages; others answer it with `publishLive(..., { to })` (§6.15).
   */
  readonly liveClientId = Array.from(
    globalThis.crypto.getRandomValues(new Uint8Array(12)),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");

  /**
   * Subscribe to this store's live channel (capability `supportsLiveChannel`):
   * ephemeral messages other clients publish with {@link publishLive}. Nothing
   * is replayed after a reconnect. `onState` reports `connected`,
   * `connecting` (reconnecting with backoff) and `unavailable` (the server has
   * no live channel; the subscription then ends).
   *
   * @returns an unsubscribe function that closes the stream.
   */
  subscribeToLive(
    onMessage: (event: StoreLiveEvent) => void,
    options?: {
      onState?: (state: "connecting" | "connected" | "unavailable") => void;
      /** Sub-channels to carry too: `lobby` (guests knocking), `call:<id>` (§6.15). */
      channels?: string[];
    },
  ): () => void {
    // All live subscribers of this store share ONE event stream (the main
    // channel plus the union of their sub-channels). Browsers allow only six
    // HTTP/1.1 connections per server; a stream per subscriber used them up and
    // left every other request of the app waiting.
    const subscriber: LiveSubscriber = {
      onMessage,
      channels: options?.channels?.length ? new Set(options.channels) : null,
      ...(options?.onState ? { onState: options.onState } : {}),
    };
    this.liveSubscribers.add(subscriber);
    this.reportLiveState(subscriber, this.liveState);
    this.syncLiveStream();
    return () => {
      if (this.liveSubscribers.delete(subscriber)) this.syncLiveStream();
    };
  }

  private readonly liveSubscribers = new Set<LiveSubscriber>();
  private liveStream: { key: string; controller: AbortController } | null = null;
  private liveState: "connecting" | "connected" | "unavailable" = "connecting";

  private reportLiveState(subscriber: LiveSubscriber, state: "connecting" | "connected" | "unavailable") {
    try {
      subscriber.onState?.(state);
    } catch (error) {
      this.logger.warn("Live subscription onState callback failed", error);
    }
  }

  private setLiveState(state: "connecting" | "connected" | "unavailable") {
    if (this.liveState === state) return;
    this.liveState = state;
    for (const subscriber of [...this.liveSubscribers]) this.reportLiveState(subscriber, state);
  }

  /** (Re)open the shared live stream for the current subscribers, or close it when none are left. */
  private syncLiveStream() {
    const channels = [...new Set([...this.liveSubscribers].flatMap((subscriber) => [...(subscriber.channels ?? [])]))].sort();
    const key = this.liveSubscribers.size > 0 ? JSON.stringify(channels) : "";
    if (this.liveStream?.key === key) return;
    this.liveStream?.controller.abort();
    this.liveStream = null;
    if (!key) {
      this.liveState = "connecting";
      return;
    }
    const controller = new AbortController();
    this.liveStream = { key, controller };
    const dispatch = (event: StoreLiveEvent) => {
      for (const subscriber of [...this.liveSubscribers]) {
        const wanted = event.channel === undefined ? subscriber.channels === null : !!subscriber.channels?.has(event.channel);
        if (!wanted) continue;
        try {
          subscriber.onMessage(event);
        } catch (error) {
          this.logger.warn("Live subscription handler failed", error);
        }
      }
    };
    void this.runChangeSubscriptionLoop(
      () => undefined,
      controller.signal,
      () => {
        if (!controller.signal.aborted) this.setLiveState("connected");
      },
      {
        onLive: dispatch,
        onDown: () => {
          if (!controller.signal.aborted) this.setLiveState("connecting");
        },
        onUnavailable: () => {
          if (!controller.signal.aborted) this.setLiveState("unavailable");
        },
        ...(channels.length ? { channels } : {}),
      },
    );
  }

  /**
   * Publish one message (already encrypted by the caller) on this store's live
   * channel, or on a sub-channel (`channel`), or to one stream only (`to`, the
   * `from` of a message received, §6.15).
   */
  async publishLive(payload: Uint8Array, options?: { channel?: string; to?: string }): Promise<void> {
    const capabilities = await this.getCapabilities();
    if (!capabilities.supportsLiveChannel || !this.transport.publishLive) {
      throw new NetworkError(NetworkErrorType.SERVER_ERROR, "The server has no live channel");
    }
    const send = async () =>
      this.transport.publishLive!(await this.ensureAuthenticated(), bytesToBase64(payload), this.liveClientId, options);
    try {
      await send();
    } catch (error) {
      if (!this.isInvalidTokenError(error)) {
        throw error;
      }
      // Expired token: sign in again once.
      this.clearAuthCache();
      await send();
    }
  }

  private async runChangeSubscriptionLoop(
    onChange: (event: StoreChangeEvent) => void,
    signal: AbortSignal,
    onConnected?: () => void,
    live?: {
      onLive: (event: StoreLiveEvent) => void;
      onDown: () => void;
      onUnavailable: () => void;
      channels?: string[];
    },
  ): Promise<void> {
    const initialBackoffMs = 1_000;
    const maxBackoffMs = 60_000;
    let backoffMs = initialBackoffMs;

    while (!signal.aborted) {
      try {
        const capabilities = await this.getCapabilities();
        if (!capabilities.supportsChangeEvents || !this.transport.subscribeToChanges) {
          this.logger.info(
            "Remote does not support change events; live subscription disabled",
          );
          live?.onUnavailable();
          return;
        }
        if (live && !capabilities.supportsLiveChannel) {
          this.logger.info("Remote has no live channel");
          live.onUnavailable();
          return;
        }
        const token = await this.ensureAuthenticated();
        await this.transport.subscribeToChanges(
          token,
          (event) => {
            backoffMs = initialBackoffMs;
            onChange(event);
          },
          {
            signal,
            onOpen: () => {
              backoffMs = initialBackoffMs;
              try {
                onConnected?.();
              } catch (error) {
                this.logger.warn("Change subscription onConnected callback failed", error);
              }
            },
            ...(live
              ? {
                  live: {
                    clientId: this.liveClientId,
                    onLive: live.onLive,
                    ...(live.channels?.length ? { channels: live.channels } : {}),
                  },
                }
              : {}),
          },
        );
        // Orderly stream end (server restart / idle close): reconnect quickly.
        backoffMs = initialBackoffMs;
      } catch (error) {
        if (signal.aborted) {
          return;
        }
        // Expired token: clear the cached auth so the next attempt
        // re-authenticates instead of failing in a loop.
        if (this.isInvalidTokenError(error)) {
          this.clearAuthCache();
        }
        this.logger.debug(
          `Change subscription failed; reconnecting in ${backoffMs}ms`,
          error,
        );
      }
      if (signal.aborted) {
        return;
      }
      live?.onDown();
      await ClientNetworkContentAddressedStore.sleepWithAbort(backoffMs, signal);
      backoffMs = Math.min(backoffMs * 2, maxBackoffMs);
    }
  }

  private static sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      const onDone = () => {
        signal.removeEventListener("abort", onDone);
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(onDone, ms);
      signal.addEventListener("abort", onDone);
    });
  }

  async getCompactionStatus(): Promise<StoreCompactionStatus> {
    return this.withTransparentReauth("getCompactionStatus", async () => {
      const capabilities = await this.getCapabilities();
      if (capabilities.supportsCompactionStatus && this.transport.getCompactionStatus) {
        const token = await this.ensureAuthenticated();
        return this.transport.getCompactionStatus(token);
      }
      // Compatibility fallback for older transports.
      return {
        enabled: false,
        compactionMinFiles: 0,
        compactionMaxBytes: 0,
        totalCompactions: 0,
        totalCompactedFiles: 0,
        totalCompactedBytes: 0,
        totalCompactionDurationMs: 0,
        lastCompactionAt: null,
        lastCompactedFiles: 0,
        lastCompactedBytes: 0,
        lastCompactionDurationMs: 0,
      };
    });
  }

  async planDocumentMaterialization(
    docId: string,
    options?: MaterializationPlanOptions
  ): Promise<DocumentMaterializationPlan> {
    return this.withTransparentReauth("planDocumentMaterialization", async () => {
      const capabilities = await this.getCapabilities();
      if (!capabilities.supportsMaterializationPlanning || !this.transport.planDocumentMaterialization) {
        throw new Error("Remote server does not support required materialization planning protocol");
      }
      const token = await this.ensureAuthenticated();
      return this.transport.planDocumentMaterialization(token, docId, options);
    });
  }

  async planDocumentMaterializationBatch(
    docIds: string[],
    options?: MaterializationPlanOptions
  ): Promise<DocumentMaterializationBatchPlan> {
    return this.withTransparentReauth("planDocumentMaterializationBatch", async () => {
      const capabilities = await this.getCapabilities();
      if (!capabilities.supportsBatchMaterializationPlanning || !this.transport.planDocumentMaterializationBatch) {
        throw new Error("Remote server does not support required batch materialization planning protocol");
      }
      const token = await this.ensureAuthenticated();
      return this.transport.planDocumentMaterializationBatch(token, docIds, options);
    });
  }

  /**
   * Resolve dependencies for an entry.
   * 
   * Delegates to the remote server for efficient server-side traversal.
   */
  async resolveDependencies(
    startId: string,
    options?: Record<string, unknown>
  ): Promise<string[]> {
    return this.withTransparentReauth("resolveDependencies", async () => {
      this.logger.debug(`Resolving dependencies for ${startId}`);

      const token = await this.ensureAuthenticated();
      const resolvedIds = await this.transport.resolveDependencies(token, startId, options);

      this.logger.debug(`Resolved ${resolvedIds.length} dependencies`);
      return resolvedIds;
    });
  }

  /**
   * Purge document history from the store.
   * 
   * Note: Network stores are proxies that forward operations to remote servers.
   * Purging should be done on local stores after syncing data from remote stores.
   * This method is a no-op for network stores.
   * 
   * @param docId The document ID whose entry history should be purged
   */
  async purgeDocHistory(docId: string): Promise<void> {
    this.logger.warn(`purgeDocHistory() called on network store for doc ${docId}. Network stores do not support purging directly. Purge should be done on local stores after syncing from remote.`);
    // No-op: Network stores forward to server, purging should be done on local stores
  }

  /**
   * Ensure we have a valid access token, authenticating if necessary.
   */
  /**
   * Route every authenticated call through `provider` instead of the tenant
   * handshake. See {@link externalTokenProvider}.
   */
  setExternalTokenProvider(provider: (() => Promise<string>) | null): void {
    this.externalTokenProvider = provider;
  }

  /**
   * Sign in with a fetch key: the store's keys are those of the fetch key, and
   * this certificate says which device it fetches for. Set it before first use.
   */
  setFetchKeyCertificate(certificate: FetchKeyCertificate): void {
    this.fetchKeyCertificate = certificate;
  }

  private async ensureAuthenticated(): Promise<string> {
    if (this.externalTokenProvider) {
      return this.externalTokenProvider();
    }
    const now = Date.now();
    const sharedState = this.getSharedAuthenticationState();
    const sharedKey = this.getSharedAuthenticationKey();

    // Check if we have a valid token
    if (this.accessToken && this.tokenExpiry > now + 60000) { // 1 minute buffer
      this.logger.debug(`[auth-share] Reusing local cached token for ${sharedKey}`);
      return this.accessToken;
    }

    if (sharedState.accessToken && sharedState.tokenExpiry > now + 60000) {
      this.accessToken = sharedState.accessToken;
      this.tokenExpiry = sharedState.tokenExpiry;
      this.logger.debug(`[auth-share] Adopting shared cached token for ${sharedKey}`);
      return this.accessToken;
    }

    if (this.authenticationPromise) {
      this.logger.info(`[auth-share] Awaiting local in-flight authentication for ${sharedKey}`);
      return this.authenticationPromise;
    }

    if (sharedState.authenticationPromise) {
      this.logger.info(`[auth-share] Awaiting shared in-flight authentication for ${sharedKey}`);
      const joined = sharedState.authenticationPromise;
      this.authenticationPromise = joined;
      try {
        const token = await joined;
        this.accessToken = sharedState.accessToken ?? token;
        this.tokenExpiry = sharedState.tokenExpiry;
        return token;
      } finally {
        // Compare with the promise we joined, not with the shared slot: the
        // owning store clears that slot as soon as its own await resumes, which
        // happens before ours. Comparing with the slot left the settled promise
        // here for good, and once its token expired every later call (and the
        // re-authentication after a 401) got that expired token back.
        if (this.authenticationPromise === joined) {
          this.authenticationPromise = null;
        }
      }
    }

    this.logger.info(`[auth-share] Starting shared authentication for ${sharedKey}`);
    this.authenticationPromise = this.performAuthentication(sharedState);
    sharedState.authenticationPromise = this.authenticationPromise;
    try {
      return await this.authenticationPromise;
    } finally {
      if (sharedState.authenticationPromise === this.authenticationPromise) {
        sharedState.authenticationPromise = null;
      }
      if (this.authenticationPromise) {
        this.authenticationPromise = null;
      }
    }
  }

  private async performAuthentication(sharedState: SharedAuthenticationState): Promise<string> {
    const now = Date.now();
    const authUsername = this.getActiveAuthUsername();
    this.logger.debug(`Authenticating user: ${authUsername}`);

    // Request a challenge. Prefer a non-empty username; always attach the
    // signing public key that will actually sign (override PEM when set, else
    // the store's default device PEM) so multi-device grants can be checked
    // before the client signs.
    const challengeSigningPublicKey = this.getActiveSigningPublicKeyPem();
    const fetchKey = this.fetchKeyCertificate;
    const challenge = await this.transport
      .requestChallenge(
        authUsername.trim() ? authUsername : undefined,
        challengeSigningPublicKey
          ? { signingPublicKey: challengeSigningPublicKey, ...(fetchKey ? { fetchKey } : {}) }
          : undefined,
      )
      .catch((error: unknown) => {
        // A server that knows fetch keys never says this about one. An older
        // one looks for the key itself in its directory.
        if (fetchKey && error instanceof NetworkError && error.type === NetworkErrorType.USER_NOT_FOUND) {
          throw new NetworkError(NetworkErrorType.SERVER_ERROR, "This server does not know fetch keys yet");
        }
        throw error;
      });
    this.logger.debug(`Received challenge: ${challenge}`);

    // Sign the challenge
    const signature = await this.signChallengeWithKey(challenge, this.getActiveSigningKey());
    this.logger.debug(`Signed challenge`);

    // Authenticate
    const result = await this.transport.authenticate(challenge, signature);

    if (!result.success || !result.token) {
      throw new NetworkError(
        NetworkErrorType.INVALID_SIGNATURE,
        result.error || "Authentication failed"
      );
    }

    this.accessToken = result.token;
    sharedState.accessToken = result.token;

    // Parse token expiry from JWT (simple extraction)
    try {
      const parts = result.token.split(".");
      if (parts.length === 3) {
        const payload = JSON.parse(atob(parts[1].replace(/-/g, "+").replace(/_/g, "/")));
        this.tokenExpiry = payload.exp * 1000; // Convert to milliseconds
      }
    } catch {
      // Default to 1 hour if we can't parse
      this.tokenExpiry = now + 3600000;
    }
    sharedState.tokenExpiry = this.tokenExpiry;

    this.logger.debug(`Authentication successful`);
    return this.accessToken;
  }

  /**
   * Sign a challenge with the user's private signing key.
   */
  private async signChallenge(challenge: string): Promise<Uint8Array> {
    return this.signChallengeWithKey(challenge, this.signingKey);
  }

  private async signChallengeWithKey(challenge: string, signingKey: CryptoKey): Promise<Uint8Array> {
    const subtle = this.cryptoAdapter.getSubtle();
    const messageBytes = authChallengeSigningBytes(challenge);
    
    const signature = await subtle.sign(
      { name: "Ed25519" },
      signingKey,
      messageBytes
    );
    
    return new Uint8Array(signature);
  }

  private rememberScannedMetadata(entries: StoreEntryMetadata[]): void {
    for (const entry of entries) {
      this.scannedMetadata.set(entry.id, entry);
    }
    // Oldest first (Map keeps insertion order). Only a scan nobody fetched
    // from gets this far; the next getEntries just asks for full frames.
    while (this.scannedMetadata.size > SCANNED_METADATA_LIMIT) {
      const oldest = this.scannedMetadata.keys().next().value as string;
      this.scannedMetadata.delete(oldest);
    }
  }

  /**
   * Binary getEntries for ids whose metadata came with a recent scan: those
   * are fetched payload-only and joined with the remembered metadata; any
   * other id in the batch is fetched with full frames as before.
   */
  private async getEntriesUsingScannedMetadata(ids: string[]): Promise<StoreEntry[]> {
    // Take this request's metadata now: a concurrent getEntries for the same ids
    // (a live pull next to a manual sync) consumes the shared map while this one
    // still waits for its payloads.
    const knownMetadata = new Map<string, StoreEntryMetadata>();
    for (const id of ids) {
      const metadata = this.scannedMetadata.get(id);
      if (metadata) knownMetadata.set(id, metadata);
    }
    const known = [...knownMetadata.keys()];
    const unknown = ids.filter((id) => !knownMetadata.has(id));
    const token = await this.ensureAuthenticated();

    const [payloads, fullBatch] = await Promise.all([
      this.transport.getEntryPayloadsBinary!(token, known),
      unknown.length > 0 && this.transport.getEntriesBinary
        ? this.transport.getEntriesBinary(token, unknown)
        : Promise.resolve(null),
    ]);
    this.throwIfSyncAborted();

    const joined: NetworkSessionEncryptedEntry[] = [];
    for (const payload of payloads.entries) {
      const metadata = knownMetadata.get(payload.id);
      if (!metadata) {
        // The server answered for an id it was not asked for.
        throw new Error(`Remote returned a payload for unrequested entry ${payload.id}`);
      }
      joined.push({ ...metadata, iv: payload.iv, sessionEncryptedPayload: payload.sessionEncryptedPayload });
    }
    for (const id of known) {
      this.scannedMetadata.delete(id);
    }

    const entries = await this.decryptSessionEncryptedEntries({
      wrappedSessionKey: payloads.wrappedSessionKey,
      entries: joined,
    });
    if (fullBatch) {
      entries.push(...(await this.decryptSessionEncryptedEntries(fullBatch)));
    }
    this.logger.debug(
      `Decrypted ${entries.length} entries (binary, ${known.length} payload-only)`,
    );
    return entries;
  }

  /**
   * Decrypt a session-key-wrapped entry batch (sync-v5, phase 2): one RSA
   * unwrap for the AES-256-GCM session key, then AES-GCM per entry.
   */
  private async decryptSessionEncryptedEntries(
    batch: SessionEncryptedEntriesBatch
  ): Promise<StoreEntry[]> {
    if (batch.entries.length === 0) {
      return [];
    }

    const subtle = this.cryptoAdapter.getSubtle();
    let sessionKeyBytes: Uint8Array;
    try {
      sessionKeyBytes = await this.rsaEncryption.unwrapKey(
        batch.wrappedSessionKey,
        this.getActivePrivateEncryptionKey()
      );
    } catch (error) {
      const name = error instanceof Error ? error.name : "Error";
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Cannot unwrap the directory sync session key: it is wrapped to a different device's encryption key (${name}: ${message})`,
      );
    }
    const sessionKey = await subtle.importKey(
      "raw",
      sessionKeyBytes.buffer.slice(
        sessionKeyBytes.byteOffset,
        sessionKeyBytes.byteOffset + sessionKeyBytes.byteLength,
      ) as ArrayBuffer,
      { name: "AES-GCM", length: 256 },
      false,
      ["decrypt"]
    );

    const results: StoreEntry[] = [];
    for (const enc of batch.entries) {
      this.throwIfSyncAborted();
      const decrypted = await subtle.decrypt(
        {
          name: "AES-GCM",
          iv: enc.iv.buffer.slice(enc.iv.byteOffset, enc.iv.byteOffset + enc.iv.byteLength) as ArrayBuffer,
        },
        sessionKey,
        enc.sessionEncryptedPayload.buffer.slice(
          enc.sessionEncryptedPayload.byteOffset,
          enc.sessionEncryptedPayload.byteOffset + enc.sessionEncryptedPayload.byteLength,
        ) as ArrayBuffer,
      );
      const { iv: _iv, sessionEncryptedPayload: _payload, ...metadata } = enc;
      results.push({
        ...(metadata as StoreEntryMetadata),
        encryptedData: new Uint8Array(decrypted),
      });
    }
    return results;
  }

  /**
   * Decrypt network-encrypted entries.
   * Transforms NetworkEncryptedEntry[] to StoreEntry[].
   */
  private async decryptNetworkEntries(
    encryptedEntries: NetworkEncryptedEntry[]
  ): Promise<StoreEntry[]> {
    const results: StoreEntry[] = [];
    
    for (const enc of encryptedEntries) {
      this.throwIfSyncAborted();
      // Decrypt the RSA layer to get the original symmetric-encrypted payload
      const encryptedData = await this.rsaEncryption.decrypt(
        enc.rsaEncryptedPayload,
        this.getActivePrivateEncryptionKey()
      );

      const { rsaEncryptedPayload: _payload, ...metadata } = enc;
      const entry: StoreEntry = {
        ...(metadata as StoreEntryMetadata),
        encryptedData,
      };

      results.push(entry);
    }
    
    return results;
  }

  /**
   * Tokens are shared per server, person AND device key: two devices of the
   * same person in one runtime (a recovery runs the rescue device and the new
   * device side by side, docs/userkeys.md §12) must not share a session, or
   * the server wraps the second one's transport key to the first one's
   * encryption key.
   */
  private buildSharedAuthenticationKey(username: string, signingPublicKeyPem?: string): string {
    const device = signingPublicKeyPem ? signingPublicKeyPem.replace(/\s+/g, "") : "";
    return `${resolveTransportIdentity(this.transport)}::${username}::${device}`;
  }

  private getSharedAuthenticationKey(): string {
    return this.buildSharedAuthenticationKey(
      // What the token is good for depends on the device a fetch key belongs to.
      this.fetchKeyCertificate?.deviceSigningPublicKey.replace(/\s+/g, "") ?? this.getActiveAuthUsername(),
      this.getActiveSigningPublicKeyPem(),
    );
  }

  private static getSharedAuthenticationRegistry(): Map<string, SharedAuthenticationState> {
    const globalAuthState = globalThis as MindooDBGlobalAuthState;
    if (!globalAuthState.__mindoodbSharedAuthenticationState) {
      globalAuthState.__mindoodbSharedAuthenticationState = new Map<string, SharedAuthenticationState>();
    }
    return globalAuthState.__mindoodbSharedAuthenticationState;
  }

  private getSharedAuthenticationState(): SharedAuthenticationState {
    const key = this.getSharedAuthenticationKey();
    const registry = ClientNetworkContentAddressedStore.getSharedAuthenticationRegistry();
    const existing = registry.get(key);
    if (existing) {
      return existing;
    }
    const created: SharedAuthenticationState = {
      accessToken: null,
      tokenExpiry: 0,
      authenticationPromise: null,
    };
    registry.set(key, created);
    return created;
  }

  private clearSharedAuthenticationState(sharedKey: string): void {
    const existing = ClientNetworkContentAddressedStore.getSharedAuthenticationRegistry().get(sharedKey);
    if (!existing) {
      return;
    }
    existing.accessToken = null;
    existing.tokenExpiry = 0;
    existing.authenticationPromise = null;
  }

  /**
   * Clear the cached access token.
   * Call this if you need to force re-authentication.
   */
  clearAuthCache(): void {
    const sharedState = this.getSharedAuthenticationState();
    const sharedKey = this.getSharedAuthenticationKey();
    this.logger.info(`[auth-share] Clearing auth cache for ${sharedKey}`);
    this.accessToken = null;
    this.tokenExpiry = 0;
    this.capabilitiesCache = null;
    this.capabilitiesPromise = null;
    if (canShareCapabilities(this.transport)) {
      sharedCapabilitiesByIdentity.delete(this.getCacheIdentity());
    }
    sharedState.accessToken = null;
    sharedState.tokenExpiry = 0;
  }

  private async refreshAuthentication(): Promise<string> {
    this.clearAuthCache();
    return this.ensureAuthenticated();
  }

  private isInvalidTokenError(error: unknown): error is NetworkError {
    return error instanceof NetworkError && error.type === NetworkErrorType.INVALID_TOKEN;
  }

  private async withTransparentReauth<T>(
    operationName: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (!this.isInvalidTokenError(error)) {
        throw error;
      }

      this.logger.warn(`Received invalid token during ${operationName}, refreshing authentication and retrying once`);
      await this.refreshAuthentication();
      return operation();
    }
  }

  /**
   * Set or clear a temporary per-sync authentication override.
   * Intended for bootstrap scenarios (for example authenticating as admin).
   *
   * When overriding, pass `signingPublicKey` (PEM) for the same key material as
   * `signingKey`. Auth challenges bind username + device key; leaving the
   * store's default PEM in place while signing with a different key causes the
   * server to reject the challenge as an unknown device.
   */
  setSyncAuthOverride(
    override: {
      username: string;
      signingKey: CryptoKey;
      signingPublicKey?: string;
      privateEncryptionKey?: CryptoKey | string;
    } | null
  ): void {
    const previousKey = this.getSharedAuthenticationKey();
    this.syncAuthOverride = override
      ? {
          ...override,
          ...(typeof override.signingPublicKey === "string" && override.signingPublicKey.trim()
            ? { signingPublicKey: override.signingPublicKey.trim() }
            : {}),
        }
      : null;
    // Changing auth identity requires token refresh.
    this.clearAuthCache();
    this.clearSharedAuthenticationState(previousKey);
  }

  clearSyncAuthOverride(): void {
    if (this.syncAuthOverride) {
      const previousKey = this.getSharedAuthenticationKey();
      this.syncAuthOverride = null;
      this.clearAuthCache();
      this.clearSharedAuthenticationState(previousKey);
    }
  }

  private getActiveAuthUsername(): string {
    return this.syncAuthOverride?.username ?? this.username;
  }

  private getActiveSigningKey(): CryptoKey {
    return this.syncAuthOverride?.signingKey ?? this.signingKey;
  }

  private getActiveSigningPublicKeyPem(): string | undefined {
    const fromOverride = this.syncAuthOverride?.signingPublicKey;
    if (typeof fromOverride === "string" && fromOverride.trim().length > 0) {
      return fromOverride.trim();
    }
    return this.signingPublicKeyPem;
  }

  private getActivePrivateEncryptionKey(): CryptoKey | string {
    return this.syncAuthOverride?.privateEncryptionKey ?? this.privateEncryptionKey;
  }
}
