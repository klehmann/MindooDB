import type { FetchKeyCertificate } from "../../fetchkeys/FetchKeyCertificate";
import type {
  StoreEntry,
  StoreEntryMetadata,
  StoreEntryType,
  StoreScanCursor,
  StoreScanFilters,
  StoreScanResult,
  StoreIdBloomSummary,
  StoreCompactionStatus,
} from "../../types";
import type {
  AttachmentReadPlan,
  AttachmentReadPlanOptions,
  DocumentMaterializationBatchPlan,
  DocumentMaterializationPlan,
  MaterializationPlanOptions,
  PutEntriesAck,
  StoreHead,
  StoreKind,
} from "../types";
import type {
  NetworkEncryptedEntry,
  SessionEncryptedEntriesBatch,
  SessionEncryptedPayloadBatch,
  StoreChangeEvent,
  StoreLiveEvent,
  AuthResult,
  NetworkSyncCapabilities,
} from "./types";

/**
 * Abstract interface for network communication in MindooDB sync.
 * 
 * This interface defines the protocol for secure communication between
 * clients and servers (or peer-to-peer). It can be implemented for various
 * transport protocols like HTTP, WebSocket, WebRTC, etc.
 * 
 * The authentication flow is:
 * 1. Client calls requestChallenge(username) to get a challenge string
 * 2. Client signs the challenge with their private signing key
 * 3. Client calls authenticate(challenge, signature) to get a JWT token
 * 4. Client uses the token for subsequent findNewEntries() and getEntries() calls
 * 
 * Security features:
 * - Challenge-response prevents replay attacks
 * - JWT tokens have expiration for session management
 * - Entry payloads are RSA-encrypted with recipient's public key
 */
export interface NetworkTransport {
  /**
   * Optional stable identifier for this transport (e.g. the server URL).
   * Used for local cache scoping so the same DB opened against different
   * servers produces different cache entries.
   */
  getIdentity?(): string;

  /**
   * Request a challenge string for authentication.
   * 
   * The server generates a unique challenge (UUID v7) that the client
   * must sign with their private signing key to prove identity.
   * 
   * The username is optional: a client may identify itself by its device
   * signing public key (`options.signingPublicKey`) instead, so the server
   * never needs the cleartext name.
   *
   * @param username The username requesting authentication (optional)
   * @param options.signingPublicKey The device signing public key the client is
   *        identifying with, when no username is supplied
   * @param options.fetchKey The certificate of a fetch key that will sign the
   *        challenge instead of the device (docs/network-sync-protocol.md §5.5.1)
   * @returns The challenge string (UUID v7) to be signed
   * @throws NetworkError with type USER_NOT_FOUND if user doesn't exist
   * @throws NetworkError with type USER_REVOKED if user has been revoked
   */
  requestChallenge(
    username?: string,
    options?: { signingPublicKey?: string; fetchKey?: FetchKeyCertificate },
  ): Promise<string>;

  /**
   * Authenticate by providing a signed challenge.
   * 
   * The server verifies the signature using the user's public signing key
   * from the tenant directory. If valid, returns a JWT access token.
   * 
   * @param challenge The challenge string that was signed
   * @param signature The Ed25519 signature of the challenge
   * @returns AuthResult with success status and JWT token (if successful)
   * @throws NetworkError with type INVALID_SIGNATURE if signature verification fails
   * @throws NetworkError with type CHALLENGE_EXPIRED if challenge has expired or was already used
   * @throws NetworkError with type USER_REVOKED if user has been revoked
   */
  authenticate(challenge: string, signature: Uint8Array): Promise<AuthResult>;

  /**
   * Get advertised sync capabilities from the remote endpoint.
   * Optional for backward compatibility.
   */
  getCapabilities?(token: string): Promise<NetworkSyncCapabilities>;

  /**
   * Find entries that the remote has which we don't have locally.
   * 
   * This is used to identify which entries need to be synchronized.
   * The returned StoreEntryMetadata contains metadata only (no encrypted payload).
   * 
   * @param token JWT access token from authenticate()
   * @param haveIds List of entry IDs we already have locally
   * @returns List of entry metadata for entries that exist remotely but not locally
   * @throws NetworkError with type INVALID_TOKEN if token is invalid or expired
   * @throws NetworkError with type USER_REVOKED if user has been revoked since token was issued
   */
  findNewEntries(
    token: string,
    haveIds: string[]
  ): Promise<StoreEntryMetadata[]>;

  /**
   * Find entries for a specific document that the remote has which we don't have locally.
   * 
   * This is an optimized version of findNewEntries that only returns entries for a specific document.
   * 
   * @param token JWT access token from authenticate()
   * @param haveIds List of entry IDs we already have locally for this document
   * @param docId The document ID to filter by
   * @returns List of entry metadata for the specified document that exist remotely but not locally
   * @throws NetworkError with type INVALID_TOKEN if token is invalid or expired
   * @throws NetworkError with type USER_REVOKED if user has been revoked since token was issued
   */
  findNewEntriesForDoc(
    token: string,
    haveIds: string[],
    docId: string
  ): Promise<StoreEntryMetadata[]>;

  /**
   * Find entries by type and creation date range from the remote store.
   * 
   * This enables efficient server-side filtering for time-travel queries.
   * 
   * @param token JWT access token from authenticate()
   * @param type The entry type to filter by
   * @param creationDateFrom Optional start timestamp (inclusive). If null, no lower bound.
   * @param creationDateUntil Optional end timestamp (exclusive). If null, no upper bound.
   * @returns List of entry metadata matching the criteria
   * @throws NetworkError with type INVALID_TOKEN if token is invalid or expired
   * @throws NetworkError with type USER_REVOKED if user has been revoked since token was issued
   */
  findEntries(
    token: string,
    type: StoreEntryType,
    creationDateFrom: number | null,
    creationDateUntil: number | null
  ): Promise<StoreEntryMetadata[]>;

  /**
   * Cursor-based metadata scan from remote store.
   *
   * Optional transport capability. Implementations that do not support this
   * can omit it; callers should fall back to findNewEntries/getAllIds paths.
   */
  scanEntriesSince?(
    token: string,
    cursor: StoreScanCursor | null,
    limit?: number,
    filters?: StoreScanFilters
  ): Promise<StoreScanResult>;

  /**
   * Optional probabilistic ID summary for sync optimization.
   */
  getIdBloomSummary?(token: string): Promise<StoreIdBloomSummary>;

  /**
   * Optional cheap head descriptor (`{ epoch, maxReceiptOrder }`) for
   * persisted-cursor sync (sync-v5, phase 1). Gated by the
   * `supportsStoreHead` capability.
   */
  getStoreHead?(token: string): Promise<StoreHead>;

  /**
   * Optional compaction observability for remote store monitoring.
   */
  getCompactionStatus?(token: string): Promise<StoreCompactionStatus>;

  /**
   * Compute a causal materialization plan for one document on the remote store.
   */
  planDocumentMaterialization?(
    token: string,
    docId: string,
    options?: MaterializationPlanOptions
  ): Promise<DocumentMaterializationPlan>;

  /**
   * Compute causal materialization plans for multiple documents on the remote store.
   */
  planDocumentMaterializationBatch?(
    token: string,
    docIds: string[],
    options?: MaterializationPlanOptions
  ): Promise<DocumentMaterializationBatchPlan>;

  /**
   * Compute an attachment read plan on the remote store.
   *
   * This allows the remote side to walk its local attachment metadata and
   * return a backend-agnostic chunk plan to the client with a single request.
   */
  planAttachmentReadByWalkingMetadata?(
    token: string,
    lastChunkId: string,
    attachmentSize: number,
    options: AttachmentReadPlanOptions
  ): Promise<AttachmentReadPlan>;

  /**
   * Get entries from the remote store.
   * 
   * The returned entries have their payloads RSA-encrypted with the
   * requesting user's public encryption key. The client must decrypt
   * these with their private key to get the original payload.
   * 
   * @param token JWT access token from authenticate()
   * @param ids The IDs of entries to retrieve
   * @returns NetworkEncryptedEntry[] with RSA-encrypted payloads
   * @throws NetworkError with type INVALID_TOKEN if token is invalid or expired
   * @throws NetworkError with type USER_REVOKED if user has been revoked since token was issued
   */
  getEntries(
    token: string,
    ids: string[]
  ): Promise<NetworkEncryptedEntry[]>;

  /**
   * Get entries in the session-key transport format (sync-v5, phase 2).
   *
   * The response carries one AES-256-GCM session key, RSA-wrapped for the
   * requesting user, plus per-entry AES-GCM payloads — one RSA operation per
   * batch instead of one per entry. Gated by the `supportsSessionKeyWrap`
   * capability; callers fall back to {@link getEntries} when absent.
   */
  getEntriesSessionWrapped?(
    token: string,
    ids: string[]
  ): Promise<SessionEncryptedEntriesBatch>;

  /**
   * Get entries via the binary wire format v2 (sync-v5, phase 3).
   *
   * Same session-key encryption as {@link getEntriesSessionWrapped}, but the
   * response travels as length-prefixed `application/octet-stream` framing
   * instead of JSON+base64 — no base64 inflation, no large-JSON parse. Gated
   * by the `supportsBinaryEntries` capability.
   */
  getEntriesBinary?(
    token: string,
    ids: string[]
  ): Promise<SessionEncryptedEntriesBatch>;

  /**
   * Like {@link getEntriesBinary}, but the response carries only id, IV and
   * payload per entry: for callers that already hold the metadata from
   * `scanEntriesSince`. Gated by the `supportsPayloadOnlyEntries` capability.
   */
  getEntryPayloadsBinary?(
    token: string,
    ids: string[]
  ): Promise<SessionEncryptedPayloadBatch>;

  /**
   * Get metadata for a single entry from the remote store.
   *
   * Useful for metadata-first dependency planning where the payload is not
   * needed yet.
   *
   * @param token JWT access token from authenticate()
   * @param id The entry ID to retrieve metadata for
   * @returns The entry metadata, or null if the entry does not exist
   */
  getEntryMetadata(
    token: string,
    id: string
  ): Promise<StoreEntryMetadata | null>;

  /**
   * Push entries to the remote store.
   * 
   * This is used to send locally-created entries to the server for storage.
   * The server will verify that the entry was created by a trusted user
   * (by checking the createdByPublicKey against the tenant directory).
   * 
   * Returns the witness receipts the server stamped onto the accepted entries
   * (stamped metadata carrying `receivedAt`/`receivedByPublicKey`/
   * `receivedDateSignature`), so the client can persist the attestation locally
   * (docs/accesscontrol.md §5.3), plus the per-entry rejections the server
   * skipped (signature-class validation failures; see {@link PutEntriesAck}).
   * Older servers that fail the whole batch on a signature-class failure
   * surface as a thrown INVALID_SIGNATURE error instead.
   *
   * @param token JWT access token from authenticate()
   * @param entries The entries to push to the remote store
   * @returns Witness receipts for the accepted entries plus per-entry rejections
   * @throws NetworkError with type INVALID_TOKEN if token is invalid or expired
   * @throws NetworkError with type USER_REVOKED if user has been revoked since token was issued
   * @throws NetworkError with type INVALID_SIGNATURE if entry signature verification fails (pre-sync-v5 servers)
   */
  putEntries(token: string, entries: StoreEntry[]): Promise<PutEntriesAck>;

  /**
   * Push entries via the binary wire format v2 (sync-v5, phase 3).
   *
   * Semantically identical to {@link putEntries} (same witness receipts and
   * per-entry rejections), but the request body is length-prefixed
   * `application/octet-stream` framing instead of JSON+base64. Gated by the
   * `supportsBinaryEntries` capability; callers fall back to
   * {@link putEntries} when absent.
   */
  putEntriesBinary?(token: string, entries: StoreEntry[]): Promise<PutEntriesAck>;

  /**
   * Open the server's live change feed (sync-v5, phase 5, capability
   * `supportsChangeEvents`) and invoke `onEvent` for every announced change.
   *
   * The returned promise stays pending while the stream is open and settles
   * when the stream ends (resolves on orderly close or abort, rejects on
   * transport errors). Reconnect/backoff is the caller's responsibility —
   * see `ClientNetworkContentAddressedStore.subscribeToChanges`.
   *
   * `onOpen` runs once the server has accepted the subscription. Changes
   * announced before that are not replayed.
   */
  subscribeToChanges?(
    token: string,
    onEvent: (event: StoreChangeEvent) => void,
    options?: {
      signal?: AbortSignal;
      onOpen?: () => void;
      /**
       * Also carry this store's live channel on the stream (capability
       * `supportsLiveChannel`): `onLive` gets every message other clients
       * publish; `clientId` keeps the server from echoing this client's own.
       */
      live?: {
        clientId: string;
        onLive: (event: StoreLiveEvent) => void;
        /** Sub-channels of this store's database to carry too (`lobby`, `call:<id>`, §6.15). */
        channels?: string[];
      };
    }
  ): Promise<void>;

  /**
   * Publish one message on this store's live channel (capability
   * `supportsLiveChannel`). `payload` is base64 of bytes the server cannot
   * read; it is relayed to current subscribers and never stored.
   */
  publishLive?(
    token: string,
    payload: string,
    clientId: string,
    options?: { channel?: string; to?: string },
  ): Promise<void>;

  /**
   * Check which of the provided IDs exist in the remote store.
   * 
   * This is more efficient than getAllIds() when checking a small number of IDs,
   * as it only transfers the IDs that exist rather than all IDs in the store.
   * 
   * @param token JWT access token from authenticate()
   * @param ids The IDs to check for existence
   * @returns List of IDs that exist in the remote store (subset of input)
   * @throws NetworkError with type INVALID_TOKEN if token is invalid or expired
   * @throws NetworkError with type USER_REVOKED if user has been revoked since token was issued
   */
  hasEntries(token: string, ids: string[]): Promise<string[]>;

  /**
   * The server's state of guest tickets the caller owns (wrong PINs, lock,
   * usage; docs/accesscontrol.md §6.14). Optional: HTTP only.
   */
  getGuestTicketStatus?(token: string, ticketIds: string[]): Promise<import("../../guestTickets").GuestTicketStatus[]>;

  /**
   * Get all entry IDs from the remote store.
   * 
   * This is used for synchronization to identify which entries the remote has.
   * Returns only the IDs (not the full entries) for efficiency.
   * 
   * @param token JWT access token from authenticate()
   * @returns List of all entry IDs in the remote store
   * @throws NetworkError with type INVALID_TOKEN if token is invalid or expired
   * @throws NetworkError with type USER_REVOKED if user has been revoked since token was issued
   */
  getAllIds(token: string): Promise<string[]>;

  /**
   * Resolve the dependency chain starting from an entry ID.
   * 
   * Returns IDs in dependency order, traversing backward through dependencyIds.
   * This is more efficient than client-side traversal as it avoids multiple round trips.
   * 
   * @param token JWT access token from authenticate()
   * @param startId The entry ID to start traversal from
   * @param options Optional traversal options:
   *   - stopAtEntryType: Stop when encountering an entry of this type (e.g., "doc_snapshot")
   *   - maxDepth: Maximum number of hops to traverse
   *   - includeStart: Whether to include startId in the result (default: true)
   * @returns List of entry IDs in dependency order (oldest first)
   * @throws NetworkError with type INVALID_TOKEN if token is invalid or expired
   * @throws NetworkError with type USER_REVOKED if user has been revoked since token was issued
   */
  resolveDependencies(
    token: string,
    startId: string,
    options?: Record<string, unknown>
  ): Promise<string[]>;
}

/**
 * Configuration options for network transport implementations.
 */
export interface NetworkTransportConfig {
  /**
   * Base URL for the remote server (for HTTP transport)
   */
  baseUrl?: string;

  /**
   * Timeout for network requests in milliseconds (default: 30000)
   */
  timeout?: number;

  /**
   * Number of retry attempts for failed requests (default: 3)
   */
  retryAttempts?: number;

  /**
   * Base delay for exponential backoff in milliseconds (default: 1000)
   */
  retryDelayMs?: number;

  /**
   * Tenant ID for scoping requests
   */
  tenantId: string;

  /**
   * Database ID for scoping requests (optional)
   */
  dbId?: string;

  /**
   * Store kind for selecting the docs or attachments sync endpoint.
   */
  storeKind?: StoreKind;

  /**
   * Requests this client may have in flight against one server before further
   * ones queue (default: 6). The budget is shared by every transport pointing
   * at that server, so a host opening several databases at once approaches the
   * server's rate limit as a queue instead of a burst of 429s.
   *
   * Applies when the first transport for a server is created; later transports
   * join the existing gate.
   */
  maxConcurrentRequests?: number;
}
