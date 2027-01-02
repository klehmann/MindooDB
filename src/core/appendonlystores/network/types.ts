import type { FetchKeyCertificate } from "../../fetchkeys/FetchKeyCertificate";
import type { StoreEntryMetadata } from "../../types";

/**
 * Network-encrypted entry for secure transport over the network.
 * 
 * Extends StoreEntryMetadata (metadata stays clear for routing/filtering)
 * but adds an RSA-encrypted version of the payload for transport security.
 * 
 * The metadata (docId, id, etc.) is transmitted unencrypted to allow
 * efficient filtering and routing without requiring decryption. The actual
 * payload data is RSA-encrypted with the recipient's public encryption key.
 */
export interface NetworkEncryptedEntry extends StoreEntryMetadata {
  /**
   * The original symmetric-encrypted payload, wrapped in RSA encryption
   * for secure network transport.
   * 
   * Must be decrypted with the recipient's RSA private key to get the
   * original StoreEntry.encryptedData (which is still encrypted with
   * the symmetric key).
   * 
   * This provides defense-in-depth: even if RSA is compromised, the
   * underlying symmetric encryption remains intact.
   */
  rsaEncryptedPayload: Uint8Array;
}

/**
 * Entry payload encrypted with a per-response AES-256-GCM session key
 * (sync-v5, phase 2). The session key itself travels once per batch, wrapped
 * with the recipient's RSA public key (see {@link SessionEncryptedEntriesBatch}).
 */
export interface NetworkSessionEncryptedEntry extends StoreEntryMetadata {
  /** Fresh 96-bit AES-GCM IV for this entry. */
  iv: Uint8Array;
  /** The entry's stored (symmetric-encrypted) payload, AES-GCM-encrypted with the batch session key. */
  sessionEncryptedPayload: Uint8Array;
}

/**
 * Response format of `getEntries` when the session-key transport encryption
 * was negotiated (capability `supportsSessionKeyWrap`, sync-v5, phase 2).
 *
 * Security model is unchanged from the per-entry-RSA format: the session key
 * is wrapped with the requester's public encryption key resolved from the
 * directory grant, so only that user can decrypt the batch. The win is one
 * RSA operation per batch instead of one per entry (client and server).
 */
export interface SessionEncryptedEntriesBatch {
  /** Random AES-256-GCM key for this response, RSA-OAEP-wrapped for the requester. */
  wrappedSessionKey: Uint8Array;
  entries: NetworkSessionEncryptedEntry[];
}

/**
 * One entry of a payload-only `getEntries` response (capability
 * `supportsPayloadOnlyEntries`): the payload, AES-GCM-encrypted with the
 * batch session key, and only the id it belongs to. The caller joins it with
 * the metadata it got from the scan.
 */
export interface NetworkSessionEncryptedPayload {
  id: string;
  iv: Uint8Array;
  sessionEncryptedPayload: Uint8Array;
}

/** Payload-only counterpart of {@link SessionEncryptedEntriesBatch}. */
export interface SessionEncryptedPayloadBatch {
  wrappedSessionKey: Uint8Array;
  entries: NetworkSessionEncryptedPayload[];
}

export type { RejectedPutEntry, PutEntriesAck } from "../types";

/**
 * One change announcement from the server's live change feed (sync-v5,
 * phase 5, capability `supportsChangeEvents`).
 *
 * Carries only metadata — which database/store changed and up to which
 * receiptOrder — never content. Clients compare `maxReceiptOrder` against
 * their persisted scan cursor (phase 1) and trigger a pull when behind.
 */
export interface StoreChangeEvent {
  dbId: string;
  /** "docs" | "attachments" */
  storeKind: string;
  /** Store head after the write, when the server store supports it. */
  epoch?: string;
  maxReceiptOrder?: number;
}

/**
 * One message from a database's live channel (capability
 * `supportsLiveChannel`): ephemeral, never stored, never replayed.
 */
export interface StoreLiveEvent {
  dbId: string;
  /** Username the server took from the publisher's token. */
  sender: string;
  /** Base64 of the client-encrypted message. */
  payload: string;
  /** The sub-channel (`lobby`, `call:<id>`, §6.15); absent: the main channel. */
  channel?: string;
  /** The message was addressed to this stream only. */
  addressed?: boolean;
  /** The publisher's stream id: answer it with `publishLive(..., { to })`. */
  from?: string;
}

/**
 * User public keys retrieved from the tenant directory.
 * Used for authentication (signature verification) and encryption (transport encryption).
 */
export interface UserPublicKeys {
  /**
   * The user's public signing key (Ed25519, PEM format).
   * Used for verifying signatures on challenges during authentication.
   */
  signingPublicKey: string;

  /**
   * The user's public encryption key (RSA-OAEP, PEM format).
   * Used for encrypting change payloads for network transport.
   */
  encryptionPublicKey: string;
}

/**
 * JWT token payload structure for authenticated sessions.
 */
export interface NetworkAuthTokenPayload {
  /**
   * Subject of the authenticated session. Historically the cleartext username
   * the client posted to `/auth/challenge`. With key-based challenges the
   * username is optional, so `sub` may instead carry the authenticated device
   * signing key (Ed25519, PEM) when no username was supplied. Treat it as an
   * opaque principal id; identity for the read gate is resolved from
   * {@link deviceSigningKey} where present.
   */
  sub: string;

  /**
   * Issued at: timestamp when the token was issued (Unix epoch seconds)
   */
  iat: number;

  /**
   * Expiration: timestamp when the token expires (Unix epoch seconds)
   */
  exp: number;

  /**
   * Tenant ID this token is valid for
   */
  tenantId: string;

  /**
   * Optional: database ID if token is scoped to a specific database
   */
  dbId?: string;

  /**
   * Optional: the signing public key (Ed25519, PEM) the device actually
   * authenticated with (docs/accesscontrol.md §6.5). Determined by the server
   * from which of the user's granted/wipe-targeted keys verified the challenge.
   * Used to target a specific device for remote wipe.
   */
  deviceSigningKey?: string;

  /**
   * Optional: set when the authenticating device's signing key is the target of
   * an admin-requested remote wipe (`wipeRequestedForSigningKeys`, §6.5). A
   * wipe-scoped token may only fetch the admin-signed grant document carrying
   * the directive, and bypasses the normal revocation check so a revoked device
   * can still learn it must wipe.
   */
  wipe?: boolean;

  /**
   * Set for a guest that signed in with a guest ticket key and its PIN
   * (docs/accesscontrol.md §6.14): the ticket id. Such a token opens only the
   * ticket's database, in the ticket's mode, while the ticket stays valid.
   */
  guestTicketId?: string;

  /**
   * A guest's transport key (RSA-OAEP SPKI PEM) it sent when signing in: a
   * guest has no grant, so entries it reads are wrapped to this key.
   */
  guestEncryptionPublicKey?: string;

  /**
   * Set for a guest a member let into a call (docs/accesscontrol.md §6.15):
   * the admission id. Such a token opens no documents; it carries the call's
   * live sub-channels of the admission's database while the admission holds.
   */
  guestAdmissionId?: string;

  /**
   * Set when a fetch key signed in for the device in {@link deviceSigningKey}
   * (docs/network-sync-protocol.md §5.5.1): the key's RSA-OAEP public key (SPKI
   * PEM), which entries are wrapped to. Such a token only reads, see
   * `AuthenticationService.validateToken`.
   */
  fetchEncryptionPublicKey?: string;
}

/**
 * Challenge stored server-side for authentication.
 */
export interface AuthChallenge {
  /**
   * The challenge string (UUID v7)
   */
  challenge: string;

  /**
   * The username this challenge was issued for. Optional: with key-based
   * challenges the client may identify itself by its signing public key
   * instead (see {@link signingPublicKey}), so the server no longer requires
   * the cleartext username.
   */
  username?: string;

  /**
   * The device signing public key (Ed25519, PEM) this challenge was issued for,
   * when the client identified itself by key rather than username. Used by
   * {@link AuthenticationService.authenticate} to scope candidate keys.
   */
  signingPublicKey?: string;

  /** Issued for a guest ticket key (docs/accesscontrol.md §6.14): signing in also needs the PIN. */
  guest?: boolean;

  /** Issued for an admitted guest's key (§6.15): no PIN, the admission is the proof. */
  guestAdmission?: boolean;

  /** Issued for a fetch key whose certificate was checked (docs/network-sync-protocol.md §5.5.1). */
  fetchKey?: FetchKeyCertificate;

  /**
   * Timestamp when the challenge was created (Unix epoch milliseconds)
   */
  createdAt: number;

  /**
   * Timestamp when the challenge expires (Unix epoch milliseconds)
   */
  expiresAt: number;

  /**
   * Whether the challenge has been used (for single-use enforcement)
   */
  used: boolean;
}

/**
 * Result of an authentication attempt.
 */
export interface AuthResult {
  /**
   * Whether authentication was successful
   */
  success: boolean;

  /**
   * JWT access token (only present if success is true)
   */
  token?: string;

  /**
   * Error message (only present if success is false)
   */
  error?: string;

  /** Guest ticket sign-in refused for a wrong PIN: attempts left before the lock. */
  remainingPinAttempts?: number;

  /** Guest ticket sign-in refused because the ticket is locked (too many wrong PINs). */
  locked?: boolean;

  /** Guest ticket sign-in with a remembered device (§6.14): ms epoch until which it may renew without the PIN. */
  guestRememberedUntil?: number;

  /** Admitted guest sign-in: when the admission ends (ms, server clock), extensions included (§6.16). */
  guestAdmissionExpiresAt?: number;
}

/**
 * Advertised sync capabilities for transport-level feature negotiation.
 * Used by clients to choose fast paths while preserving compatibility.
 */
export interface NetworkSyncCapabilities {
  /**
   * Version of the advertised sync protocol shape.
   * Useful for coarse compatibility checks and rollout diagnostics.
   */
  protocolVersion: string;
  /**
   * Remote store supports cursor-based metadata scans via `scanEntriesSince()`.
   * Clients can avoid full known-id exchanges when reconciling large stores.
   */
  supportsCursorScan: boolean;
  /**
   * Remote store supports Bloom-filter summaries via `getIdBloomSummary()`.
   * Clients can use probabilistic prefiltering before exact reconciliation.
   */
  supportsIdBloomSummary: boolean;
  /**
   * Remote store exposes compaction/index observability via `getCompactionStatus()`.
   * This is informational and used for monitoring/debugging rather than correctness.
   */
  supportsCompactionStatus: boolean;
  /**
   * Remote store can compute a materialization plan for one document.
   * Clients can ask the server which snapshot and change entries are needed
   * instead of scanning and planning locally.
   */
  supportsMaterializationPlanning: boolean;
  /**
   * Remote store can compute materialization plans for multiple documents in one call.
   * Clients can reduce round trips when opening or refreshing many documents.
   */
  supportsBatchMaterializationPlanning: boolean;
  /**
   * Remote store can compute attachment read plans from chunk metadata.
   * Clients can delegate attachment range planning to the server instead of
   * walking attachment chunk metadata over the network.
   */
  supportsAttachmentReadPlanning: boolean;
  /**
   * Server's current wall-clock time (ms since Unix epoch) at the moment it
   * answered the capabilities request. Clients use this for the clock-skew
   * guard before syncing against an access-controlled tenant
   * (docs/accesscontrol.md §4 "Clock-skew guard"), so a client with a wrong
   * local clock cannot mis-stamp `createdAt`/trusted-time decisions.
   */
  serverTime?: number;
  /**
   * Whether the server implements the v1 access-control protocol (witness
   * receipts + Tier 1 enforcement, docs/accesscontrol.md §5–§7). Clients use
   * this to negotiate whether to enforce the clock-skew guard and to expect
   * witness receipts on accepted entries.
   */
  supportsAccessControlV1?: boolean;
  /**
   * Whether the server enforces remote-wipe serving (docs/accesscontrol.md
   * §6.5): a device whose signing key is wipe-targeted is served only the
   * admin-signed grant document carrying the directive and no other data.
   */
  supportsRemoteWipeV1?: boolean;
  /**
   * Remote store exposes a cheap head descriptor via `getStoreHead()`
   * (`{ epoch, maxReceiptOrder }`). Clients persist their scan cursor together
   * with the epoch and can skip a pull entirely when the head shows nothing
   * new (sync-v5, phase 1).
   */
  supportsStoreHead?: boolean;
  /**
   * `getEntries` can wrap a per-response AES-256-GCM session key with the
   * requester's RSA public key instead of RSA-encrypting every entry payload
   * individually (sync-v5, phase 2). Negotiated via a request flag; the
   * legacy per-entry-RSA format remains the default.
   */
  supportsSessionKeyWrap?: boolean;
  /**
   * A device may sign in with a fetch key, which only reads
   * (docs/network-sync-protocol.md §5.5.1).
   */
  supportsFetchKeys?: boolean;
  /**
   * `getEntries`/`putEntries` support the length-prefixed
   * `application/octet-stream` binary framing (sync-v5, phase 3), which
   * avoids Base64 and large-JSON overhead.
   */
  supportsBinaryEntries?: boolean;
  /**
   * Binary `getEntries` accepts `payloadOnly`: the response frames carry only
   * id, IV and payload, without the metadata the client already received
   * from `scanEntriesSince`. Halves what a pull downloads per entry; the
   * session-key encryption is the same.
   */
  supportsPayloadOnlyEntries?: boolean;
  /**
   * Server exposes a Server-Sent-Events change feed (`GET .../events`) that
   * announces new entries per database (sync-v5, phase 5). Clients can
   * subscribe instead of polling.
   */
  supportsChangeEvents?: boolean;
  /** Live channel available: `publishLive` and `event: live` on the event stream. */
  supportsLiveChannel?: boolean;
}

/**
 * Network transport error types for error handling.
 */
export enum NetworkErrorType {
  /** Token is invalid or expired */
  INVALID_TOKEN = "INVALID_TOKEN",
  /** User has been revoked */
  USER_REVOKED = "USER_REVOKED",
  /** Signature verification failed */
  INVALID_SIGNATURE = "INVALID_SIGNATURE",
  /** Challenge expired or already used */
  CHALLENGE_EXPIRED = "CHALLENGE_EXPIRED",
  /** Network communication error */
  NETWORK_ERROR = "NETWORK_ERROR",
  /** Request payload exceeded the remote server limit */
  PAYLOAD_TOO_LARGE = "PAYLOAD_TOO_LARGE",
  /** Request was rate limited by the remote server */
  RATE_LIMITED = "RATE_LIMITED",
  /** Server-side error */
  SERVER_ERROR = "SERVER_ERROR",
  /** User not found in directory */
  USER_NOT_FOUND = "USER_NOT_FOUND",
  /** Entry was denied by a Tier 1 access-control rule (docs/accesscontrol.md §7) */
  ACCESS_DENIED = "ACCESS_DENIED",
  /** Local/server clock skew exceeded tolerance during sync (§4 clock-skew guard) */
  CLOCK_SKEW = "CLOCK_SKEW",
}

/**
 * Network transport error with type for structured error handling.
 */
export class NetworkError extends Error {
  constructor(
    public readonly type: NetworkErrorType,
    message: string,
    public readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "NetworkError";
  }
}

/**
 * True when `error` is a {@link NetworkError}.
 *
 * Checks the `name` rather than the prototype: an error crossing a realm
 * boundary (worker, bundled copy of the library) fails `instanceof` while still
 * carrying its type.
 */
export function isNetworkError(error: unknown): error is NetworkError {
  return (
    error instanceof Error &&
    error.name === "NetworkError" &&
    typeof (error as NetworkError).type === "string"
  );
}

/**
 * Validate a remote-supplied error type against {@link NetworkErrorType}.
 *
 * Both transports carry the far side's classification now (an HTTP error body's
 * `type`, an Iroh response's `errorType`), which means the value arrives from
 * the other end of the wire and must be checked before it is trusted. Returns
 * `undefined` for anything unrecognised so the caller keeps whatever default it
 * derived locally — the field is advisory, and neither an old peer nor a
 * hostile one should be able to steer a client into a type it has no handling
 * for.
 */
export function parseNetworkErrorType(value: unknown): NetworkErrorType | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  return (Object.values(NetworkErrorType) as string[]).includes(value)
    ? (value as NetworkErrorType)
    : undefined;
}
