import type { GuestTicketAccess } from "../../core/guestTickets";
import {
  GUEST_CHAT_WRITE_LIMITS,
  guestChatMayRead,
  isGuestChatEntryShape,
  type GuestAdmissionAccess,
  type GuestAdmissionChat,
} from "../../core/guestAdmissions";
import type { ContentAddressedStore } from "../../core/types";
import type {
  StoreEntry,
  StoreEntryMetadata,
  MindooTenantDirectory,
  StoreEntryType,
  StoreScanCursor,
  StoreScanFilters,
  StoreScanResult,
  StoreIdBloomSummary,
  StoreCompactionStatus,
} from "../../core/types";
import { USER_DIRECTORY_DB_ID } from "../../core/types";
import {
  evaluateBuiltinWrite,
  entryTypeToBuiltinOp,
  isPersonalUserdirectoryDocId,
  isPurgeRequestDocId,
  type BuiltinWriteOp,
} from "../../core/builtinDbInvariants";
import { mayCreatePeerDeviceDoc } from "../../core/peerdevices/PeerDeviceDocument";
import { isVersioned } from "../../core/storeEntryTime";
import type {
  PutEntriesAck,
  PutRejectionClass,
  RejectedPutEntry,
  StoreHead,
} from "../../core/appendonlystores/types";
import type {
  AttachmentReadPlan,
  AttachmentReadPlanOptions,
  DocumentMaterializationBatchPlan,
  DocumentMaterializationPlan,
  MaterializationPlanOptions,
} from "../../core/appendonlystores/types";
import { createIdBloomSummary } from "../../core/appendonlystores/bloom";
import type { CryptoAdapter } from "../../core/crypto/CryptoAdapter";
import type {
  NetworkEncryptedEntry,
  NetworkSessionEncryptedEntry,
  SessionEncryptedEntriesBatch,
  NetworkAuthTokenPayload,
  NetworkSyncCapabilities,
} from "../../core/appendonlystores/network/types";
import { NetworkError, NetworkErrorType } from "../../core/appendonlystores/network/types";
import { RSAEncryption } from "../../core/crypto/RSAEncryption";
import { verifyEntrySignatureCrypto } from "../../core/crypto/EntrySignature";
import { computeContentHash } from "../../core/utils/idGeneration";
import {
  verifyWitnessReceipt,
  witnessFieldsFromEntry,
} from "../../core/crypto/WitnessReceipt";
import { AuthenticationService } from "../../core/appendonlystores/network/AuthenticationService";
import { Logger, MindooLogger, getDefaultLogLevel } from "../../core/logging";
import type { TimestampProvider } from "../../core/accesscontrol/timestamp/TimestampProvider";
import type { AccessDecision } from "../../core/accesscontrol/types";
import { DEFAULT_DEPOSIT_MAX_RECIPIENTS, docIdMatchesPrefixes } from "../../core/accesscontrol/types";
import { sealedKeyId } from "../../core/userkeys/sealedTypes";
import { StoreKind } from "../../core/types";
import { signingKeysEqual } from "../../core/accesscontrol/DirectoryStateNode";
import { isRootOnlyDirectoryDocId } from "../../core/accesscontrol/adminKeys";
import { evaluateJoinRequestsWrite } from "../../core/builtinDbInvariants";

/**
 * Server-side Tier 1 access evaluator (docs/accesscontrol.md §7). Given a
 * pushed entry and the database it targets, returns whether the entry is
 * allowed by the identity-tier policy at the entry's trusted time. Supplied by
 * the host server, which has access to the directory-state node and can resolve
 * the author's identity set; kept as a callback so this transport layer stays
 * decoupled from the directory implementation and remains easy to unit-test.
 */
export type ServerTier1Evaluator = (
  entry: StoreEntry,
  dbid: string
) => Promise<AccessDecision>;

/**
 * Resolves a wipe-targeted signing key to the id of the admin-signed grant
 * document carrying its remote-wipe directive (docs/accesscontrol.md §6.5), or
 * null if the key is not wipe-targeted. Supplied by the host server from the
 * directory; kept as a callback so this transport layer stays decoupled.
 */
export type WipeGrantDocIdResolver = (signingKey: string) => Promise<string | null>;

/**
 * Server-side database-open gate. Given the authenticated principal and the
 * store's database id, returns whether that database may be synced at all under
 * the tenant's `databaseCreationPolicy`. Coarser than the per-entry read
 * evaluator: a denied database rejects every sync operation (reads and writes)
 * for that database. `"directory"` is never gated (it must always sync), and the
 * tenant admin is exempt. Supplied by the host server from the directory.
 */
export type ServerDbAccessEvaluator = (
  principal: { signingKey?: string },
  dbid: string
) => Promise<boolean>;

/**
 * Like {@link ServerDbAccessEvaluator}, but also reports the deposit right
 * (docs/accesscontrol.md §6.10): `"read"` syncs normally, `"deposit"` may only
 * push sealed `doc_create` entries (and their attachment chunks), `"none"` is
 * rejected. `readOnly` with `"read"` (free/busy readers, §6.11) pulls but
 * every pushed entry is refused. When supplied it takes precedence over
 * `dbAccessEvaluator`.
 */
export type ServerDbAccessModeEvaluator = (
  principal: { signingKey?: string },
  dbid: string
) => Promise<{
  mode: "read" | "deposit" | "none";
  readOnly?: boolean;
  /** With `"read"`: pushes only for documents whose id starts with one of these (send on behalf, §6.11). */
  writeDocIdPrefixes?: string[];
  /** With `"read"`: no pushes for documents whose id starts with one of these (edit delegates, §6.11). */
  denyWriteDocIdPrefixes?: string[];
  maxRecipients?: number;
  docIdPrefixes?: string[];
  internalMail?: { maxBytesPerMail: number; maxMailsPerHour: number };
  /** Set for a guest ticket key (§6.14): what the ticket may do here. */
  guestTicket?: GuestTicketAccess;
  reason?: string;
}>;

/**
 * Resolves the per-user revoked decryption-key-id blacklist for the
 * authenticated principal (docs/accesscontrol.md §13). Derived from the
 * `acl_keydistribution_` `pullfrom` lists at the directory head. When present,
 * the server silently omits store entries whose `decryptionKeyId` is revoked
 * from every read/serve path, and refuses pushes carrying a revoked
 * `decryptionKeyId`. Supplied by the host server from the directory; kept as a
 * callback so this transport layer stays decoupled. The `"directory"` store is
 * never blacklisted (it must always sync so the policy can be read).
 */
export type ServerRevokedKeyResolver = (
  principal: { signingKey?: string }
) => Promise<Set<string>>;

/**
 * Resolves the set of docIds whose history has been purged for this store's
 * database (docs/accesscontrol.md §13). When present, the server refuses to
 * ingest any pushed entry belonging to a purged document, so a stale client
 * that has not yet reconciled cannot re-introduce purged data. Supplied by the
 * host server from its persistent purge registry; kept as a callback so this
 * transport layer stays decoupled. Never wired for the `"directory"` store.
 */
export type ServerPurgedDocResolver = () => Promise<Set<string>> | Set<string>;

/**
 * Author-scoped read (docs/accesscontrol.md §6.12): what one principal may see
 * of a database whose `docReadScope` is `"own"`. `scopeId` distinguishes the
 * scoped view in the store head's epoch, so a client re-scans from the start
 * when its scope changes (mode switched, reader rule added or removed).
 * `ownsDocument` decides whether the principal is the same person as the
 * document's creator (grant level: any of their devices).
 */
export interface ServerReadScope {
  scopeId: string;
  ownsDocument(creatorSigningKey: string, creatorTrustedTime: number): Promise<boolean>;
}

/**
 * Resolves the read scope of the authenticated principal for this store's
 * database: `null` reads everything (scope `"all"`, the tenant admin, a
 * `doc_read_all` reader); a {@link ServerReadScope} limits every read path to
 * the principal's own documents and refuses writes into other documents.
 * Supplied by the host server from the directory.
 */
export type ServerReadScopeResolver = (
  principal: { signingKey?: string }
) => Promise<ServerReadScope | null>;

/**
 * The signing key and trusted time of a document's `doc_create`, or null while
 * it is unknown. Defaults to a lookup in the store itself; the attachments
 * store of a database is given the lookup of its docs store.
 */
export type ServerDocCreatorResolver = (
  docId: string
) => Promise<{ signingKey: string; trustedTime: number } | null>;

/**
 * Checks a pushed entry of a purge request in a personal database
 * (docs/accesscontrol.md §6.11, "Purge"): returns null to accept, or the
 * reason to refuse. Supplied by the host server, which can decrypt the
 * `$publicinfos` payload and resolve the signer's rights. `batch` is the whole
 * push, so a `doc_delete` pushed together with the request counts.
 */
export type ServerPurgeRequestValidator = (
  entry: StoreEntry,
  batch: StoreEntry[],
) => Promise<string | null>;

/**
 * A trusted peer server, resolved from a `/system/peer/*` JWT.
 *
 * A peer is not a tenant user: it holds no grant in the tenant directory and
 * cannot decrypt anything it relays. It authenticates against
 * `trusted-servers.json` at the cluster level and then mirrors the tenant's
 * encrypted stores wholesale.
 */
export interface ServerPeerPrincipal {
  name: string;
  signingPublicKey: string;
  encryptionPublicKey: string;
}

/** Resolve a bearer token to a trusted peer, or null when it is not a peer token. */
export type ServerPeerTokenResolver = (
  token: string,
) => Promise<ServerPeerPrincipal | null>;

/** Is this witness key one we trust to have stamped a receipt? */
export type ServerTrustedWitnessResolver = (receivedByPublicKey: string) => boolean;

/**
 * A validated token payload, plus the peer identity when the caller
 * authenticated as a trusted server rather than as a tenant user.
 */
type ResolvedTokenPayload = NetworkAuthTokenPayload & {
  peer?: ServerPeerPrincipal;
  /** Set for a principal that may only deposit into this database (§6.10). */
  deposit?: {
    maxRecipients: number;
    docIdPrefixes?: string[];
    /** Internal mail between members (§6.11): size and rate limits per sender and mailbox. */
    internalMail?: { maxBytesPerMail: number; maxMailsPerHour: number };
  };
  /** Set for a principal that may read this database but not write it (free/busy readers, §6.11). */
  readOnly?: boolean;
  /** Set for a principal that may write only documents with these id prefixes (send on behalf, §6.11). */
  writeDocIdPrefixes?: string[];
  /** Set for a principal that may not write documents with these id prefixes (edit delegates, §6.11). */
  denyWriteDocIdPrefixes?: string[];
  /** Set for a guest ticket (§6.14): deposit quotas, or the one document it may read. */
  guestTicket?: GuestTicketAccess;
  /** Set for an admitted guest with chat rights (§6.15): which documents it reads and writes. */
  guestChat?: GuestAdmissionAccess & { chat: GuestAdmissionChat };
};

/**
 * Usage of guest tickets (§6.14), kept by the host server across both stores
 * of a database and across restarts: a deposit ticket's documents and bytes.
 */
export interface ServerGuestTicketUsage {
  /**
   * Count an accepted entry of a deposit ticket, or return why it is over the
   * ticket's quota (then nothing is counted).
   */
  recordDeposit(
    ticketId: string,
    entry: { isCreate: boolean; bytes: number },
    limits: { maxDocs: number; maxBytes: number },
  ): string | null;
}

/**
 * Whether an entry signed by a key no grant holds was written by a guest
 * ticket (§6.14) for this database: then it is trusted like a grant-signed
 * entry. Supplied by the host server from the directory.
 */
export type ServerGuestTicketEntryCheck = (
  entry: { createdByPublicKey: string; entryType: string; docId: string; decryptionKeyId?: string },
  dbId: string,
) => Promise<boolean>;

/** Optional access-control wiring for the server store (docs/accesscontrol.md §5–§7). */
export interface ServerAccessControlOptions {
  /** The trusted-time provider used to stamp receipts on accepted entries (§5, §13). */
  timestampProvider?: TimestampProvider;
  /** The database id witnessed entries are bound to (the store's db context). */
  witnessDbid?: string;
  /** Tier 1 evaluator; when present, denied pushes are rejected with ACCESS_DENIED. */
  tier1Evaluator?: ServerTier1Evaluator;
  /**
   * Remote-wipe resolver (§6.5). When present, a wipe-scoped token is served
   * only the admin-signed grant document carrying its directive (on the
   * directory store) and nothing else (on data stores); pushes are denied.
   */
  wipeGrantDocIdResolver?: WipeGrantDocIdResolver;
  /**
   * Database-open gate. When present, every authenticated sync operation on a
   * non-allowed database is rejected with ACCESS_DENIED (reads and writes).
   * Absent keeps the legacy behavior (any synced database id is accepted).
   */
  dbAccessEvaluator?: ServerDbAccessEvaluator;
  /** Database-open gate with deposit support (§6.10); preferred over `dbAccessEvaluator`. */
  dbAccessModeEvaluator?: ServerDbAccessModeEvaluator;
  /**
   * Per-user revoked-key blacklist resolver (§13). When present, store entries
   * whose `decryptionKeyId` is revoked for the principal are silently omitted
   * from reads and rejected on push. Absent keeps unfiltered serving. Never
   * wired for the `"directory"` store.
   */
  revokedKeyResolver?: ServerRevokedKeyResolver;
  /**
   * Purged-document denylist resolver (§13). When present, pushed entries
   * belonging to a purged document are rejected with ACCESS_DENIED so a stale
   * client cannot re-introduce purged history. Never wired for the
   * `"directory"` store.
   */
  purgedDocResolver?: ServerPurgedDocResolver;
  /**
   * Author-scoped read resolver (§6.12). When present and it returns a scope,
   * every read path serves only documents created by the principal (same
   * grant), and pushes into other documents are refused. Never wired for the
   * `"directory"` or `"userdirectory"` store.
   */
  readScopeResolver?: ServerReadScopeResolver;
  /** Where the creator of a document is looked up for {@link readScopeResolver}. */
  docCreatorResolver?: ServerDocCreatorResolver;
  /**
   * Purge-request check for personal databases (§6.11). When present, every
   * pushed entry of a `purgereq_` document goes through it.
   */
  purgeRequestValidator?: ServerPurgeRequestValidator;
  /**
   * Builtin write-invariant context for `userdirectory` (docs/userkeys.md §6.5).
   * When present, `handlePutEntries` rejects illegal creates/changes/deletes
   * before they are witnessed. Independent of the ACL master switch.
   */
  builtinWriteContext?: BuiltinWriteContext;
  /**
   * Resolves a bearer token to a trusted peer server (server-to-server
   * replication). Tried only after the tenant `AuthenticationService` has
   * rejected the token, so client behavior is untouched.
   */
  peerTokenResolver?: ServerPeerTokenResolver;
  /**
   * Decides whether a witness key on an incoming entry is trusted
   * (convergence invariant 3). Consulted for peer pushes and for client pushes
   * of entries that already carry another server's receipt.
   */
  trustedWitnessResolver?: ServerTrustedWitnessResolver;
  /**
   * Admin check for pushes into the `directory` store (docs/accesscontrol.md
   * §6.13): an entry is refused (rejection class `policy`) unless its signer is
   * the root admin key or a delegated admin at the server's clock, and only the
   * root may write admin-key and trusted-witness documents. Only wired for the
   * `"directory"` store.
   */
  directoryAdminCheck?: ServerDirectoryAdminCheck;
  /**
   * Write rule for pushes into `joinrequests` (docs/invitations.md): creates
   * only by a join-request server key, changes and undeletes only by admins,
   * deletes by either. Only wired for the `"joinrequests"` store.
   */
  joinRequestsWriteCheck?: ServerJoinRequestsWriteCheck;
  /** Quotas of guest deposit tickets (§6.14). */
  guestTicketUsage?: ServerGuestTicketUsage;
  /** Trust for entries guest tickets wrote (§6.14). */
  guestTicketEntryCheck?: ServerGuestTicketEntryCheck;
  /**
   * What an admitted guest's token may do now (§6.15), or null when the
   * admission no longer holds for this key. Supplied by the host server.
   */
  guestAdmissionAccess?: (admissionId: string, signingKey: string) => Promise<GuestAdmissionAccess | null>;
}

/** See {@link ServerAccessControlOptions.joinRequestsWriteCheck}. */
export interface ServerJoinRequestsWriteCheck {
  isAdminAt: (signingKey: string, T: number) => Promise<boolean>;
  isJoinRequestServerKey: (signingKey: string) => Promise<boolean>;
}

/** See {@link ServerAccessControlOptions.directoryAdminCheck}. */
export interface ServerDirectoryAdminCheck {
  rootAdminKey: string;
  isAdminAt: (signingKey: string, T: number) => Promise<boolean>;
}

/**
 * Server-side context for the hard-wired `userdirectory` write invariant.
 * `resolveDocumentUsernameHash` supplies the `username_hash` stored on the
 * document (from a decrypted create payload, or a test stub).
 * `resolveCreatorSigningKey` supplies the signing key of a document's
 * `doc_create` — the ownership signal for personal documents, whose payload the
 * server cannot read because it is sealed to its owner.
 */
export interface BuiltinWriteContext {
  adminPublicKey: string;
  /**
   * Whether a signing key is a tenant admin at time `T` — the root, or a
   * delegated admin key valid then (docs/accesscontrol.md §6.13). Absent: only
   * `adminPublicKey` counts.
   */
  isAdminAt?: (signingKey: string, T: number) => Promise<boolean>;
  resolveDocumentUsernameHash?: (entry: StoreEntry) => Promise<string | null>;
  resolveCreatorSigningKey?: (entry: StoreEntry) => Promise<string | null>;
}

/**
 * Server-side network handler for ContentAddressedStore operations.
 * 
 * This class handles incoming sync requests from clients:
 * 1. Validates authentication tokens
 * 2. Retrieves entries from the local store
 * 3. Encrypts entries with the requesting user's RSA public key
 * 4. Returns encrypted entries to the client
 * 
 * This is not a ContentAddressedStore implementation itself, but rather
 * a service that wraps a local ContentAddressedStore and handles network requests.
 */
/** Sliding window of the internal-mail rate limit. */
const INTERNAL_MAIL_WINDOW_MS = 60 * 60 * 1000;
/** How often the internal-mail counters are pruned at most. */
const INTERNAL_MAIL_PRUNE_INTERVAL_MS = 60 * 1000;

/** The key of one `getEntries` response; filled by the first part of it. */
export interface TransportSession {
  opened?: { encryptionPublicKey: string; wrappedSessionKey: Uint8Array; sessionKey: CryptoKey };
}

export class ServerNetworkContentAddressedStore {
  private localStore: ContentAddressedStore;
  private directory: MindooTenantDirectory;
  private authService: AuthenticationService;
  private rsaEncryption: RSAEncryption;
  private cryptoAdapter: CryptoAdapter;
  private logger: Logger;
  /** Trusted-time provider for stamping receipts; undefined disables access-control v1. */
  private timestampProvider?: TimestampProvider;
  /** Database id bound into witness receipts for this store. */
  private witnessDbid?: string;
  /** Optional Tier 1 evaluator; undefined keeps the legacy membership-only check. */
  private tier1Evaluator?: ServerTier1Evaluator;
  /** Optional remote-wipe resolver; undefined disables wipe-scoped serving. */
  private wipeGrantDocIdResolver?: WipeGrantDocIdResolver;
  /** Optional database-open gate; undefined keeps any-database serving. */
  private dbAccessEvaluator?: ServerDbAccessEvaluator;
  private dbAccessModeEvaluator?: ServerDbAccessModeEvaluator;
  /** Optional per-user revoked-key blacklist resolver; undefined disables it. */
  private revokedKeyResolver?: ServerRevokedKeyResolver;
  /** Optional purged-document denylist resolver; undefined disables it. */
  private purgedDocResolver?: ServerPurgedDocResolver;
  /** Optional builtin write-invariant context for `userdirectory`. */
  private builtinWriteContext?: BuiltinWriteContext;
  private directoryAdminCheck?: ServerDirectoryAdminCheck;
  private joinRequestsWriteCheck?: ServerJoinRequestsWriteCheck;
  /** Optional peer-token resolver enabling server-to-server replication. */
  private peerTokenResolver?: ServerPeerTokenResolver;
  /** Optional trusted-witness check used to preserve replicated receipts. */
  private trustedWitnessResolver?: ServerTrustedWitnessResolver;
  private readScopeResolver?: ServerReadScopeResolver;
  private docCreatorResolver?: ServerDocCreatorResolver;
  /** docId → creator of its `doc_create` (never changes once known). */
  private docCreatorByDocId = new Map<string, { signingKey: string; trustedTime: number }>();
  private purgeRequestValidator?: ServerPurgeRequestValidator;
  private guestTicketUsage?: ServerGuestTicketUsage;
  private guestTicketEntryCheck?: ServerGuestTicketEntryCheck;
  private guestAdmissionAccess?: (admissionId: string, signingKey: string) => Promise<GuestAdmissionAccess | null>;
  /** Internal mail limits (§6.11): bytes per deposited document, accept times per sender. */
  /** Bytes per internal mail doc and when it was last seen (pruned after an hour). */
  private internalMailBytesByDocId = new Map<string, { bytes: number; at: number }>();
  /** doc_create times per sender within the last hour (pruned, empty senders dropped). */
  private internalMailTimesBySender = new Map<string, number[]>();
  private internalMailPrunedAt = 0;
  /** Cached `username_hash` per userdirectory docId, filled as creates are seen. */
  private userdirectoryHashByDocId = new Map<string, string>();
  /** Cached create signing key per personal userdirectory docId (its owner). */
  private personalDocCreatorKeyByDocId = new Map<string, string>();
  /** The directory database id, where grant documents live (§6.5). */
  private static readonly DIRECTORY_DB_ID = "directory";
  /**
   * Server-side cap on a single `scanEntriesSince` page (DoS guard). A client
   * may request fewer, but never more — an unbounded/huge `limit` would let a
   * caller force the server to materialize and serialize the entire store in one
   * response. Clients page via `nextCursor`/`hasMore` to read more.
   */
  static readonly MAX_SCAN_PAGE_SIZE = 1000;

  /**
   * Create a new ServerNetworkContentAddressedStore.
   * 
   * @param localStore The local store containing the actual data
   * @param directory The tenant directory for user lookup
   * @param authService The authentication service for token validation
   * @param cryptoAdapter The crypto adapter for encryption
   * @param logger Optional logger instance
   */
  constructor(
    localStore: ContentAddressedStore,
    directory: MindooTenantDirectory,
    authService: AuthenticationService,
    cryptoAdapter: CryptoAdapter,
    logger?: Logger,
    accessControl?: ServerAccessControlOptions
  ) {
    this.localStore = localStore;
    this.directory = directory;
    this.authService = authService;
    this.cryptoAdapter = cryptoAdapter;
    this.logger =
      logger ||
      new MindooLogger(getDefaultLogLevel(), `ServerNetworkStore:${localStore.getId()}`, true);
    const rsaLogger = this.logger.createChild("RSAEncryption");
    this.rsaEncryption = new RSAEncryption(cryptoAdapter, rsaLogger);
    this.timestampProvider = accessControl?.timestampProvider;
    this.witnessDbid = accessControl?.witnessDbid;
    this.tier1Evaluator = accessControl?.tier1Evaluator;
    this.wipeGrantDocIdResolver = accessControl?.wipeGrantDocIdResolver;
    this.dbAccessEvaluator = accessControl?.dbAccessEvaluator;
    this.dbAccessModeEvaluator = accessControl?.dbAccessModeEvaluator;
    this.revokedKeyResolver = accessControl?.revokedKeyResolver;
    this.purgedDocResolver = accessControl?.purgedDocResolver;
    this.builtinWriteContext = accessControl?.builtinWriteContext;
    this.directoryAdminCheck = accessControl?.directoryAdminCheck;
    this.joinRequestsWriteCheck = accessControl?.joinRequestsWriteCheck;
    this.peerTokenResolver = accessControl?.peerTokenResolver;
    this.trustedWitnessResolver = accessControl?.trustedWitnessResolver;
    this.readScopeResolver = accessControl?.readScopeResolver;
    this.docCreatorResolver = accessControl?.docCreatorResolver;
    this.purgeRequestValidator = accessControl?.purgeRequestValidator;
    this.guestTicketUsage = accessControl?.guestTicketUsage;
    this.guestTicketEntryCheck = accessControl?.guestTicketEntryCheck;
    this.guestAdmissionAccess = accessControl?.guestAdmissionAccess;
  }

  /**
   * Resolve the reader's RSA encryption public key for transport encryption.
   * Prefers the authenticated device signing key (so key-based tokens whose
   * `sub` is a key, not a username, still resolve), falling back to a
   * username-based lookup for legacy tokens. Returns null when no active grant
   * is found.
   */
  private async resolveReaderEncryptionKey(
    payload: ResolvedTokenPayload,
  ): Promise<string | null> {
    // A peer has no directory grant; its transport key comes from the
    // trusted-servers entry that authenticated it.
    if (payload.peer) {
      return payload.peer.encryptionPublicKey;
    }
    // A fetch key brings its own, as the device's key is locked.
    if (payload.fetchEncryptionPublicKey) {
      return payload.fetchEncryptionPublicKey;
    }
    // A guest (§6.14) has no grant: it sent a transport key when signing in.
    if (payload.guestTicketId) {
      return payload.guestEncryptionPublicKey ?? null;
    }
    // An admitted guest (§6.15): the key its admission names.
    if (payload.guestChat) {
      return payload.guestChat.guestEncryptionKey ?? null;
    }
    if (payload.deviceSigningKey && typeof this.directory.getUserBySigningPublicKey === "function") {
      const lookup = await this.directory.getUserBySigningPublicKey(payload.deviceSigningKey);
      if (lookup?.encryptionPublicKey) {
        this.logger.info(
          `[transport-wrap] Using encryption key for device signing key (sub=${payload.sub.slice(0, 12)}…)`,
        );
        return lookup.encryptionPublicKey;
      }
      // Do not fall back to getUserPublicKeys: that returns keys[0] of the
      // grant — the first device. Wrapping the session key to that RSA key
      // makes the authenticating second device fail unwrap with OperationError.
      this.logger.warn(
        `[transport-wrap] No encryption key for authenticated device signing key (sub=${payload.sub.slice(0, 12)}…); refusing first-device fallback`,
      );
      return null;
    }
    const userKeys = await this.directory.getUserPublicKeys(payload.sub);
    if (userKeys?.encryptionPublicKey) {
      this.logger.info(
        `[transport-wrap] Using encryption key from username lookup (legacy token, sub=${payload.sub.slice(0, 12)}…)`,
      );
    }
    return userKeys?.encryptionPublicKey ?? null;
  }

  /**
   * Compute the id allow-list for a (possibly wipe-scoped) token
   * (docs/accesscontrol.md §6.5). Returns:
   *  - `null` for a normal token: serving is unrestricted; OR
   *  - a `Set<string>` for a wipe-scoped token: only these entry ids may be
   *    served. On the directory store this is exactly the admin-signed grant
   *    document carrying the directive; on any data store it is empty.
   */
  private async wipeAllowedIds(
    payload: NetworkAuthTokenPayload,
  ): Promise<Set<string> | null> {
    if (!payload.wipe || !payload.deviceSigningKey || !this.wipeGrantDocIdResolver) {
      return null;
    }
    // A wipe-targeted device gets no data-database content at all.
    if (this.localStore.getId() !== ServerNetworkContentAddressedStore.DIRECTORY_DB_ID) {
      return new Set<string>();
    }
    const grantDocId = await this.wipeGrantDocIdResolver(payload.deviceSigningKey);
    if (!grantDocId) {
      return new Set<string>();
    }
    const metas = await this.localStore.findNewEntriesForDoc([], grantDocId);
    return new Set(metas.map((m) => m.id));
  }

  /**
   * The authenticated principal used for blacklist resolution: the device
   * signing public key carried by the token (§13).
   */
  private readPrincipal(payload: NetworkAuthTokenPayload): { signingKey?: string } {
    return { signingKey: payload.deviceSigningKey };
  }

  /**
   * The set of revoked decryption key ids for the request's principal (§13), or
   * `null` when the blacklist is disabled (no resolver) or this is the directory
   * store (never blacklisted, so its policy can always be read). Resolved once
   * per request and reused across the per-entry filter.
   */
  private async resolveRevokedKeyIds(
    payload: ResolvedTokenPayload,
  ): Promise<Set<string> | null> {
    // Per-user blacklist; a peer replica has no user principal to resolve it
    // for and must mirror the store completely.
    if (payload.peer) return null;
    if (!this.revokedKeyResolver) return null;
    if (this.localStore.getId() === ServerNetworkContentAddressedStore.DIRECTORY_DB_ID) {
      return null;
    }
    return this.revokedKeyResolver(this.readPrincipal(payload));
  }

  /** Drop metadata whose `decryptionKeyId` is in the revoked set (§13). */
  private filterMetasByRevokedKeys<T extends { decryptionKeyId?: string }>(
    metas: T[],
    revoked: Set<string> | null,
  ): T[] {
    if (!revoked || revoked.size === 0) return metas;
    return metas.filter((m) => !m.decryptionKeyId || !revoked.has(m.decryptionKeyId));
  }

  /**
   * Drop ids whose entry `decryptionKeyId` is revoked (§13). Resolves each id's
   * metadata from the local store; ids with no resolvable metadata are kept
   * (they carry no revocable key).
   */
  private async filterIdsByRevokedKeys(
    ids: string[],
    revoked: Set<string> | null,
  ): Promise<string[]> {
    if (!revoked || revoked.size === 0) return ids;
    const kept: string[] = [];
    for (const id of ids) {
      const meta = await this.localStore.getEntryMetadata(id);
      if (!meta?.decryptionKeyId || !revoked.has(meta.decryptionKeyId)) {
        kept.push(id);
      }
    }
    return kept;
  }

  /**
   * The read scope of the request's principal (§6.12), or `null` when it reads
   * everything. Peers mirror the store completely; the directory stores are
   * never scoped.
   */
  private async resolveReadScope(payload: ResolvedTokenPayload): Promise<ServerReadScope | null> {
    if (payload.peer) return null;
    if (!this.readScopeResolver) return null;
    const dbId = this.localStore.getId();
    if (dbId === ServerNetworkContentAddressedStore.DIRECTORY_DB_ID || dbId === USER_DIRECTORY_DB_ID) {
      return null;
    }
    return this.readScopeResolver(this.readPrincipal(payload));
  }

  /** The creator of `docId`'s `doc_create`, cached once known. */
  private async docCreator(docId: string): Promise<{ signingKey: string; trustedTime: number } | null> {
    const cached = this.docCreatorByDocId.get(docId);
    if (cached) return cached;
    let found: { signingKey: string; trustedTime: number } | null = null;
    if (this.docCreatorResolver) {
      found = await this.docCreatorResolver(docId);
    } else {
      const metas = await this.localStore.findNewEntriesForDoc([], docId);
      const create = metas.find((m) => m.entryType === "doc_create");
      if (create) {
        found = { signingKey: create.createdByPublicKey, trustedTime: create.receivedAt ?? create.createdAt };
      }
    }
    if (found) this.docCreatorByDocId.set(docId, found);
    return found;
  }

  /**
   * A per-request decision cache for "may the principal see this document".
   * Fail-closed: a document whose `doc_create` is unknown is hidden.
   */
  private scopeChecker(scope: ServerReadScope): (docId: string) => Promise<boolean> {
    const decided = new Map<string, Promise<boolean>>();
    return (docId: string) => {
      let decision = decided.get(docId);
      if (!decision) {
        decision = (async () => {
          const creator = await this.docCreator(docId);
          return creator ? scope.ownsDocument(creator.signingKey, creator.trustedTime) : false;
        })();
        decided.set(docId, decision);
      }
      return decision;
    };
  }

  /** Drop metadata of documents outside the principal's read scope (§6.12). */
  private async filterMetasByReadScope<T extends { docId: string }>(
    metas: T[],
    scope: ServerReadScope | null,
  ): Promise<T[]> {
    if (!scope || metas.length === 0) return metas;
    const visible = this.scopeChecker(scope);
    const kept: T[] = [];
    for (const meta of metas) {
      if (await visible(meta.docId)) kept.push(meta);
    }
    return kept;
  }

  /** Drop ids of entries outside the principal's read scope (§6.12). */
  private async filterIdsByReadScope(ids: string[], scope: ServerReadScope | null): Promise<string[]> {
    if (!scope || ids.length === 0) return ids;
    const visible = this.scopeChecker(scope);
    const kept: string[] = [];
    for (const id of ids) {
      const meta = await this.localStore.getEntryMetadata(id);
      if (meta && (await visible(meta.docId))) kept.push(id);
    }
    return kept;
  }

  /** Both per-user read filters (§13 revoked keys, §6.12 read scope) on metadata. */
  private async filterMetasForReader<T extends { docId: string; decryptionKeyId?: string }>(
    metas: T[],
    payload: ResolvedTokenPayload,
  ): Promise<T[]> {
    // A guest in a meeting's chat (§6.15): its chat's documents from its admission on.
    if (payload.guestChat) {
      // By when the document was created (its doc_create's witness time), not by
      // the entry: a later change or snapshot of an older message stays out.
      const access = payload.guestChat;
      const kept: T[] = [];
      for (const meta of metas) {
        if (meta.docId === access.chat.groupDocId) {
          kept.push(meta);
          continue;
        }
        if (!access.chat.readPrefixes.some((prefix) => meta.docId.startsWith(prefix))) continue;
        const creator = await this.docCreator(meta.docId);
        if (creator && guestChatMayRead(access.chat, access.readFrom, meta.docId, creator.trustedTime)) kept.push(meta);
      }
      return kept;
    }
    // A read guest ticket (§6.14) sees its one document and nothing else.
    if (payload.guestTicket) {
      const only = payload.guestTicket.mode === "read" ? payload.guestTicket.docId : null;
      return only ? metas.filter((m) => m.docId === only) : [];
    }
    const revoked = await this.resolveRevokedKeyIds(payload);
    const scope = await this.resolveReadScope(payload);
    return this.filterMetasByReadScope(this.filterMetasByRevokedKeys(metas, revoked), scope);
  }

  /** Both per-user read filters (§13 revoked keys, §6.12 read scope) on ids. */
  private async filterIdsForReader(ids: string[], payload: ResolvedTokenPayload): Promise<string[]> {
    if (payload.guestChat) {
      const kept: string[] = [];
      for (const id of ids) {
        const meta = await this.localStore.getEntryMetadata(id);
        if (meta && (await this.filterMetasForReader([meta], payload)).length === 1) kept.push(id);
      }
      return kept;
    }
    if (payload.guestTicket) return [];
    const revoked = await this.resolveRevokedKeyIds(payload);
    const scope = await this.resolveReadScope(payload);
    return this.filterIdsByReadScope(await this.filterIdsByRevokedKeys(ids, revoked), scope);
  }

  /**
   * Get the ID of the underlying store.
   */
  getId(): string {
    return this.localStore.getId();
  }

  /**
   * Handle a challenge request from a client.
   *
   * The username is optional: a client may identify itself by its device
   * signing public key instead, so the server never needs the cleartext name.
   *
   * @param username The username requesting authentication (optional)
   * @param options.signingPublicKey The device signing public key the client is
   *        identifying with, when no username is supplied
   * @returns The challenge string
   */
  async handleChallengeRequest(
    username?: string,
    options?: { signingPublicKey?: string; fetchKey?: unknown },
  ): Promise<string> {
    this.logger.debug(`Handling challenge request${username ? ` for user: ${username}` : " by signing key"}`);
    return this.authService.generateChallenge(username, options);
  }

  /**
   * Handle an authentication request from a client.
   * 
   * @param challenge The challenge string
   * @param signature The client's signature
   * @returns The authentication result with JWT token
   */
  async handleAuthenticate(challenge: string, signature: Uint8Array): Promise<{
    success: boolean;
    token?: string;
    error?: string;
  }> {
    this.logger.debug(`Handling authentication for challenge: ${challenge}`);
    return this.authService.authenticate(challenge, signature);
  }

  /**
   * Handle a findNewEntries request from a client.
   * 
   * @param token The JWT access token
   * @param knownIds The entry IDs the client already has
   * @returns List of new entry metadata
   */
  async handleFindNewEntries(
    token: string,
    knownIds: string[]
  ): Promise<StoreEntryMetadata[]> {
    this.logger.debug(`Handling findNewEntries request`);
    
    // Validate token
    const tokenPayload = await this.validateToken(token, false, true);
    this.logger.debug(`Token validated for user: ${tokenPayload.sub}`);
    
    // Find new entries
    const newEntries = await this.localStore.findNewEntries(knownIds);
    this.logger.debug(`Found ${newEntries.length} new entries`);
    
    const allowed = await this.wipeAllowedIds(tokenPayload);
    const scoped = allowed ? newEntries.filter((e) => allowed.has(e.id)) : newEntries;
    return this.filterMetasForReader(scoped, tokenPayload);
  }

  /**
   * Handle a findNewEntriesForDoc request from a client.
   * This is an optimized version that only returns entries for a specific document.
   * 
   * @param token The JWT access token
   * @param knownIds The entry IDs the client already has for this document
   * @param docId The document ID to filter by
   * @returns List of new entry metadata for the specified document
   */
  async handleFindNewEntriesForDoc(
    token: string,
    knownIds: string[],
    docId: string
  ): Promise<StoreEntryMetadata[]> {
    this.logger.debug(`Handling findNewEntriesForDoc request for doc ${docId}`);
    
    // Validate token
    const tokenPayload = await this.validateToken(token, false, true);
    this.logger.debug(`Token validated for user: ${tokenPayload.sub}`);
    
    // Find new entries for the specific document
    const newEntries = await this.localStore.findNewEntriesForDoc(knownIds, docId);
    this.logger.debug(`Found ${newEntries.length} new entries for doc ${docId}`);
    
    const allowed = await this.wipeAllowedIds(tokenPayload);
    const scoped = allowed ? newEntries.filter((e) => allowed.has(e.id)) : newEntries;
    return this.filterMetasForReader(scoped, tokenPayload);
  }

  /**
   * Handle a findEntries request from a client.
   * 
   * @param token The JWT access token
   * @param type The entry type to filter by
   * @param creationDateFrom Optional start timestamp (inclusive)
   * @param creationDateUntil Optional end timestamp (exclusive)
   * @returns List of entry metadata matching the criteria
   */
  async handleFindEntries(
    token: string,
    type: StoreEntryType,
    creationDateFrom: number | null,
    creationDateUntil: number | null
  ): Promise<StoreEntryMetadata[]> {
    this.logger.debug(`Handling findEntries request for type ${type}`);
    
    // Validate token
    const tokenPayload = await this.validateToken(token, false, true);
    this.logger.debug(`Token validated for user: ${tokenPayload.sub}`);
    
    // Find entries
    const entries = await this.localStore.findEntries(
      type,
      creationDateFrom,
      creationDateUntil
    );
    this.logger.debug(`Found ${entries.length} entries`);
    
    const allowed = await this.wipeAllowedIds(tokenPayload);
    const scoped = allowed ? entries.filter((e) => allowed.has(e.id)) : entries;
    return this.filterMetasForReader(scoped, tokenPayload);
  }

  /**
   * Handle a cursor-based scanEntriesSince request from a client.
   * Uses local store native support when available, with legacy fallback.
   */
  async handleScanEntriesSince(
    token: string,
    cursor: StoreScanCursor | null,
    limit?: number,
    filters?: StoreScanFilters
  ): Promise<StoreScanResult> {
    this.logger.debug(`Handling scanEntriesSince request`);

    // Validate token
    const tokenPayload = await this.validateToken(token, false, true);
    this.logger.debug(`Token validated for user: ${tokenPayload.sub}`);

    // Wipe-scoped token (§6.5): return only the allowed entries (the grant
    // directive on the directory store, nothing on data stores) in a single
    // terminal page, regardless of cursor.
    const allowed = await this.wipeAllowedIds(tokenPayload);
    if (allowed) {
      if (allowed.size === 0) {
        return { entries: [], nextCursor: cursor, hasMore: false };
      }
      const all = await this.localStore.findNewEntries([]);
      const entries = all.filter((e) => allowed.has(e.id));
      return { entries, nextCursor: cursor, hasMore: false };
    }

    // Clamp the page size server-side (DoS guard): never trust the client's
    // `limit` to bound the work/response. A missing or non-finite limit falls
    // back to the maximum page size.
    const requestedLimit =
      typeof limit === "number" && Number.isFinite(limit)
        ? Math.floor(limit)
        : ServerNetworkContentAddressedStore.MAX_SCAN_PAGE_SIZE;
    const effectiveLimit = Math.max(
      1,
      Math.min(requestedLimit, ServerNetworkContentAddressedStore.MAX_SCAN_PAGE_SIZE),
    );

    // Per-user revoked-key blacklist (§13): silently omit revoked entries from
    // the page. Filtering after paging only shrinks a page; the store's own
    // cursor still advances so the client keeps making progress.
    // The read scope (§6.12) filters the same way: a page may come back empty
    // while `nextCursor`/`hasMore` still move on over hidden entries.
    if (this.localStore.scanEntriesSince) {
      // The epoch is read before the page: a store switched in between then
      // shows the old epoch with a page from the new numbering at worst, and
      // the next page reveals the switch.
      const epoch = await this.scanEpochFor(tokenPayload);
      const result = await this.localStore.scanEntriesSince(cursor, effectiveLimit, filters);
      return {
        ...result,
        entries: await this.filterMetasForReader(result.entries, tokenPayload),
        ...(epoch !== undefined ? { epoch } : {}),
      };
    }

    // Fallback: emulate cursor scan using existing metadata query.
    const all = filters?.docId
      ? await this.localStore.findNewEntriesForDoc([], filters.docId)
      : await this.localStore.findNewEntries([]);
    const sorted = all
      .filter((meta) => {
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

    const max = effectiveLimit;
    const startIndex =
      cursor === null
        ? 0
        : sorted.findIndex((meta) =>
            (meta.receiptOrder ?? 0) > cursor.receiptOrder ||
            ((meta.receiptOrder ?? 0) === cursor.receiptOrder && meta.id > cursor.id)
          );

    if (startIndex === -1) {
      return { entries: [], nextCursor: cursor, hasMore: false };
    }

    const page = sorted.slice(startIndex, startIndex + max);
    const last = page.length > 0 ? page[page.length - 1] : null;
    return {
      entries: await this.filterMetasForReader(page, tokenPayload),
      nextCursor: last ? { receiptOrder: last.receiptOrder ?? 0, id: last.id } : cursor,
      hasMore: startIndex + page.length < sorted.length,
    };
  }

  /**
   * Handle a getIdBloomSummary request from a client.
   */
  async handleGetIdBloomSummary(token: string): Promise<StoreIdBloomSummary> {
    this.logger.debug(`Handling getIdBloomSummary request`);

    const tokenPayload = await this.validateToken(token, false, false, false, true);
    this.logger.debug(`Token validated for user: ${tokenPayload.sub}`);

    if (this.localStore.getIdBloomSummary) {
      return this.localStore.getIdBloomSummary();
    }

    const ids = await this.localStore.getAllIds();
    return createIdBloomSummary(ids);
  }

  /**
   * Handle sync capability negotiation.
   */
  /**
   * @param options.allowGuest Let a guest ticket token (§6.14) through: only
   *   the capability probe of the sync routes it uses. Change feeds and live
   *   messages, which also run this check, leave it off.
   * @param options.allowFetchKey The same for the token of a fetch key.
   */
  async handleGetCapabilities(
    token: string,
    options?: { allowGuest?: boolean; allowFetchKey?: boolean },
  ): Promise<NetworkSyncCapabilities> {
    const allowGuest = options?.allowGuest === true;
    const tokenPayload = await this.validateToken(token, true, allowGuest, !allowGuest, options?.allowFetchKey === true);
    this.logger.debug(`Token validated for user: ${tokenPayload.sub}`);

    return {
      protocolVersion: "sync-v5",
      supportsCursorScan: typeof this.localStore.scanEntriesSince === "function",
      supportsIdBloomSummary: typeof this.localStore.getIdBloomSummary === "function",
      supportsCompactionStatus: typeof this.localStore.getCompactionStatus === "function",
      supportsMaterializationPlanning:
        typeof this.localStore.planDocumentMaterialization === "function",
      supportsBatchMaterializationPlanning:
        typeof this.localStore.planDocumentMaterializationBatch === "function",
      supportsAttachmentReadPlanning:
        typeof this.localStore.planAttachmentReadByWalkingMetadata === "function",
      // Access-control v1 negotiation (docs/accesscontrol.md §4). `serverTime`
      // lets the client run its clock-skew guard before syncing; the flag
      // advertises that this server stamps witness receipts and enforces Tier 1.
      serverTime: Date.now(),
      supportsAccessControlV1: this.timestampProvider !== undefined,
      supportsRemoteWipeV1: this.wipeGrantDocIdResolver !== undefined,
      // sync-v5 fast paths (all optional, negotiated per capability).
      supportsStoreHead: typeof this.localStore.getStoreHead === "function",
      supportsSessionKeyWrap: true,
      supportsFetchKeys: true,
      // Note: supportsBinaryEntries and supportsChangeEvents are HTTP-layer
      // features (octet-stream framing routes, SSE endpoint) and are added by
      // MindooDBServer on top of this transport-agnostic set.
    };
  }

  /**
   * Handle a getStoreHead request (sync-v5, phase 1).
   *
   * Returns the store's cursor epoch and highest assigned receiptOrder so a
   * client with a persisted scan cursor can decide to skip the pull entirely.
   * Cheap: token validation + an in-memory read on the local store.
   */
  /**
   * The epoch a scan page reports: the store head's epoch, scoped like
   * {@link handleGetStoreHead}, so it compares equal to the head the client
   * fetched at the start of its sync.
   */
  private async scanEpochFor(tokenPayload: ResolvedTokenPayload): Promise<string | undefined> {
    if (!this.localStore.getStoreHead) {
      return undefined;
    }
    const head = await this.localStore.getStoreHead();
    const scope = await this.resolveReadScope(tokenPayload);
    return scope ? `${head.epoch}:scope:${scope.scopeId}` : head.epoch;
  }

  async handleGetStoreHead(token: string): Promise<StoreHead> {
    const tokenPayload = await this.validateToken(token, false, false, false, true);
    if (!this.localStore.getStoreHead) {
      throw new NetworkError(
        NetworkErrorType.SERVER_ERROR,
        "Local store does not support getStoreHead",
      );
    }
    const head = await this.localStore.getStoreHead();
    // A scoped reader (§6.12) gets its own epoch lineage: when the scope
    // changes (mode switched, reader rule added or removed) the epoch differs
    // and the client re-scans from the start instead of trusting a cursor that
    // skipped entries it could not see before.
    const scope = await this.resolveReadScope(tokenPayload);
    return scope ? { ...head, epoch: `${head.epoch}:scope:${scope.scopeId}` } : head;
  }

  /**
   * Handle a getCompactionStatus request from a client.
   */
  async handleGetCompactionStatus(token: string): Promise<StoreCompactionStatus> {
    this.logger.debug(`Handling getCompactionStatus request`);

    const tokenPayload = await this.validateToken(token);
    this.logger.debug(`Token validated for user: ${tokenPayload.sub}`);

    if (this.localStore.getCompactionStatus) {
      return this.localStore.getCompactionStatus();
    }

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
  }

  /**
   * Handle a getEntries request from a client.
   * Encrypts the entries with the client's RSA public key.
   * 
   * @param token The JWT access token
   * @param ids The IDs of entries to retrieve
   * @returns The entries with RSA-encrypted payloads
   */
  async handleGetEntries(
    token: string,
    ids: string[]
  ): Promise<NetworkEncryptedEntry[]> {
    this.logger.debug(`Handling getEntries request for ${ids.length} entries`);

    const { servableEntries, encryptionPublicKey, username } =
      await this.loadServableEntriesForReader(token, ids);

    // Encrypt each entry with the user's RSA public key
    const encryptedEntries = await this.encryptEntriesForUser(
      servableEntries,
      encryptionPublicKey
    );
    
    this.logger.debug(`Encrypted ${encryptedEntries.length} entries for user: ${username}`);
    return encryptedEntries;
  }

  /**
   * Handle a getEntries request in the session-key format (sync-v5, phase 2).
   *
   * A single random AES-256-GCM key protects every payload in the response
   * and is wrapped once with the requester's RSA public key — the same key
   * that the per-entry format would have used for each entry, so the "only
   * the granted user can read this" guarantee is unchanged while the RSA
   * cost drops from O(entries) to O(1) per batch on both sides.
   *
   * A host that answers one request in parts passes the same `session` for
   * each: the parts share the key, and every part checks the reader's rights.
   */
  async handleGetEntriesSessionWrapped(
    token: string,
    ids: string[],
    session: TransportSession = {},
  ): Promise<SessionEncryptedEntriesBatch> {
    this.logger.debug(`Handling session-wrapped getEntries request for ${ids.length} entries`);

    const { servableEntries, encryptionPublicKey, username } =
      await this.loadServableEntriesForReader(token, ids);

    const subtle = this.cryptoAdapter.getSubtle();
    if (!session.opened) {
      const sessionKeyBytes = this.cryptoAdapter.getRandomValues(new Uint8Array(32));
      session.opened = {
        encryptionPublicKey,
        wrappedSessionKey: await this.rsaEncryption.wrapKey(sessionKeyBytes, encryptionPublicKey),
        sessionKey: await subtle.importKey(
          "raw",
          sessionKeyBytes.buffer as ArrayBuffer,
          { name: "AES-GCM", length: 256 },
          false,
          ["encrypt"],
        ),
      };
    } else if (session.opened.encryptionPublicKey !== encryptionPublicKey) {
      throw new NetworkError(NetworkErrorType.INVALID_TOKEN, "The reader's key changed during the transfer");
    }
    const { wrappedSessionKey, sessionKey } = session.opened;

    const entries: NetworkSessionEncryptedEntry[] = [];
    for (const entry of servableEntries) {
      const iv = this.cryptoAdapter.getRandomValues(new Uint8Array(12));
      const ciphertext = await subtle.encrypt(
        { name: "AES-GCM", iv: iv.buffer as ArrayBuffer },
        sessionKey,
        entry.encryptedData.buffer.slice(
          entry.encryptedData.byteOffset,
          entry.encryptedData.byteOffset + entry.encryptedData.byteLength,
        ) as ArrayBuffer,
      );
      entries.push({
        ...this.toMetadata(entry),
        iv,
        sessionEncryptedPayload: new Uint8Array(ciphertext),
      });
    }

    this.logger.debug(`Session-encrypted ${entries.length} entries for user: ${username}`);
    return { wrappedSessionKey, entries };
  }

  /**
   * Shared read path of both `getEntries` formats: validate the token,
   * resolve the requester's transport-encryption public key from the
   * directory grant, apply wipe scoping (§6.5) and the revoked-key blacklist
   * (§13), and load the servable entries from the local store.
   */
  private async loadServableEntriesForReader(
    token: string,
    ids: string[],
  ): Promise<{
    servableEntries: StoreEntry[];
    encryptionPublicKey: string;
    username: string;
  }> {
    // Validate token
    const tokenPayload = await this.validateToken(token, false, true);
    const username = tokenPayload.sub;
    this.logger.debug(`Token validated for user: ${username}`);

    // Resolve the reader's RSA encryption public key for transport encryption.
    // Prefer the authenticated device signing key, which works for key-based
    // tokens whose `sub` is a key rather than a cleartext username; fall back to
    // the username for legacy tokens.
    const encryptionPublicKey = await this.resolveReaderEncryptionKey(tokenPayload);
    if (!encryptionPublicKey) {
      throw new NetworkError(
        NetworkErrorType.USER_NOT_FOUND,
        `User "${username}" is not found, or has no active access grant on this server. `
          + `The tenant's directory database may not have been synced to this server yet, `
          + `or the access was revoked.`,
      );
    }
    
    this.logger.debug(`Retrieved encryption key for user: ${username}`);
    
    // Restrict a wipe-scoped token to only the grant directive (§6.5).
    const allowed = await this.wipeAllowedIds(tokenPayload);
    // Each entry once: an id repeated in the request must not be read,
    // encrypted and sent again and again.
    const distinctIds = [...new Set(ids)];
    const requestedIds = allowed ? distinctIds.filter((id) => allowed.has(id)) : distinctIds;

    // Get the entries from local store
    const entries = await this.localStore.getEntries(requestedIds);
    this.logger.debug(`Retrieved ${entries.length} entries from local store`);

    // Per-user revoked-key blacklist (§13): fail-closed on the data-serving
    // path. Even if a client already knows a revoked entry's id, the server
    // never hands back its bytes. A StoreEntry carries its own decryptionKeyId,
    // so we filter without an extra metadata lookup.
    // Read scope (§6.12): fail-closed as well, by the entry's document.
    const servableEntries = await this.filterMetasForReader(entries, tokenPayload);

    return { servableEntries, encryptionPublicKey, username };
  }

  async handleGetEntryMetadata(
    token: string,
    id: string
  ): Promise<StoreEntryMetadata | null> {
    this.logger.debug(`Handling getEntryMetadata request for ${id}`);

    const tokenPayload = await this.validateToken(token, false, true);
    this.logger.debug(`Token validated for user: ${tokenPayload.sub}`);

    const allowed = await this.wipeAllowedIds(tokenPayload);
    if (allowed && !allowed.has(id)) {
      return null;
    }
    const meta = await this.localStore.getEntryMetadata(id);
    if (!meta) return null;
    if (tokenPayload.guestTicket || tokenPayload.guestChat) {
      return (await this.filterMetasForReader([meta], tokenPayload)).length > 0 ? meta : null;
    }
    // Per-user revoked-key blacklist (§13): fail-closed — never reveal metadata
    // for a revoked entry.
    const revoked = await this.resolveRevokedKeyIds(tokenPayload);
    if (revoked && meta.decryptionKeyId && revoked.has(meta.decryptionKeyId)) {
      return null;
    }
    // Read scope (§6.12): nothing about other people's documents.
    const scope = await this.resolveReadScope(tokenPayload);
    if (scope && (await this.filterMetasByReadScope([meta], scope)).length === 0) {
      return null;
    }
    return meta;
  }

  /**
   * Handle a putEntries request from a client.
   *
   * Refused entries are rejected PER ENTRY and reported in the returned ack,
   * each carrying a {@link PutRejectionClass} that says why: one refused entry
   * must not permanently block a database's push sync, and the pushing side
   * needs to tell a corrupt entry (final) from a legitimate write whose right
   * was withdrawn (keepable, and offerable again once the right returns).
   *
   * Two conditions still fail the whole request, because they are about the
   * session rather than about an entry: a device targeted for remote wipe (here)
   * and a database outside the tenant's allowed list (in
   * {@link validateToken}).
   *
   * @param token The JWT access token
   * @param entries The entries to store
   * @returns Witness receipts for the accepted entries plus per-entry rejections
   */
  async handlePutEntries(token: string, entries: StoreEntry[]): Promise<PutEntriesAck> {
    this.logger.debug(`Handling putEntries request for ${entries.length} entries`);
    
    // Validate token
    const tokenPayload = await this.validateToken(token, true);
    this.logger.debug(`Token validated for user: ${tokenPayload.sub}`);

    // Server-to-server push: enables witness-receipt preservation below.
    const peerIngest = tokenPayload.peer !== undefined;

    // A wipe-targeted device may not push anything (§6.5): it exists only to
    // receive the wipe directive and then delete its local copy.
    if (tokenPayload.wipe && this.wipeGrantDocIdResolver) {
      throw new NetworkError(
        NetworkErrorType.ACCESS_DENIED,
        "Device is targeted for remote wipe and may not push entries",
      );
    }

    // Per-user revoked-key blacklist (§13): a revoked key id is also a write
    // blacklist — the user may neither receive further updates for it nor push
    // new ones. Resolved once per batch (null for the directory store / when the
    // blacklist is disabled).
    const revokedKeyIds = await this.resolveRevokedKeyIds(tokenPayload);

    // Purged-document denylist (§13): entries belonging to a document whose
    // history was purged on the server may never be re-ingested, so a stale
    // client cannot resurrect purged data. Resolved once per batch (null when
    // disabled / for the directory store).
    const purgedDocIds = this.purgedDocResolver
      ? await this.purgedDocResolver()
      : null;

    // Author-scoped read (§6.12): a scoped principal may only write its own
    // documents (create new ones, change its own), never into other people's.
    const readScope = await this.resolveReadScope(tokenPayload);
    const ownsForWrite = readScope ? this.scopeChecker(readScope) : null;

    // A single acceptance time for this batch so receipts are consistent and a
    // batch cannot interleave with the witness's own monotonic clock (§5.3).
    const receivedAt = Date.now();
    const stampedMetadata: StoreEntryMetadata[] = [];

    // Storage-format floor (requireMetadataSignatureSince): this is the
    // authoritative v2 enforcement point. The server compares the admin-signed
    // cutoff against its OWN clock (receivedAt) — never the entry's
    // attacker-settable createdAt — so once the cutoff has passed, no new v1
    // entry can be ingested and a forged v1 entry cannot bypass the floor by
    // backdating. Resolved once per batch. The directory store is exempt: it
    // must always accept so the policy that defines the floor can be read.
    let requireMetadataSignature = false;
    if (
      (this.witnessDbid ?? this.localStore.getId()) !== "directory" &&
      typeof this.directory.getRequireMetadataSignatureSince === "function"
    ) {
      const cutoff = await this.directory.getRequireMetadataSignatureSince();
      requireMetadataSignature = cutoff !== undefined && receivedAt >= cutoff;
    }

    // Idempotent re-push: entries the store already holds are acknowledged
    // with their STORED metadata (original witness receipt) further below
    // instead of being re-validated and re-stamped with a fresh receivedAt.
    // Re-stamping a duplicate would hand the pushing client a receipt that
    // differs from the one it already applied, so applyWitnessReceipts would
    // re-anchor the entry to a fresh receiptOrder on every push — the
    // client's cursor scan then re-discovers (and re-pushes) the same
    // entries indefinitely (first-sync loop).
    const existingIds = new Set(
      await this.localStore.hasEntries(entries.map((e) => e.id)),
    );

    // Process each entry
    const toStore: StoreEntry[] = [];
    // Per-entry rejections for signature-class failures. The rejected entry is
    // skipped (never stored, never witnessed, never propagated); everything
    // else in the batch proceeds normally.
    const rejected: RejectedPutEntry[] = [];
    // Audit #4 (revocation lag): force a directory trust refresh once at the
    // start of the batch so a just-pushed revocation is observed immediately
    // instead of lagging by up to DIRECTORY_SYNC_INTERVAL_MS. The refresh
    // updates the shared trust cache, so subsequent entries in the batch reuse
    // it without re-syncing.
    let forceTrustRefresh = true;
    const dbId = this.witnessDbid ?? this.localStore.getId();
    for (const entry of entries) {
      // Reject a push carrying a revoked decryptionKeyId (§13). The user has
      // been removed from this key's distribution, so the server refuses to
      // ingest or propagate further writes under it.
      if (
        revokedKeyIds &&
        entry.decryptionKeyId &&
        revokedKeyIds.has(entry.decryptionKeyId)
      ) {
        this.rejectEntry(
          rejected,
          entry.id,
          `Entry ${entry.id} carries a revoked decryptionKeyId and may not be pushed`,
          "revoked-key",
        );
        continue;
      }

      // Reject a push for a purged document (§13). The document's history was
      // physically purged on the server; re-ingesting these entries would
      // resurrect data that must stay deleted.
      if (purgedDocIds && entry.docId && purgedDocIds.has(entry.docId)) {
        this.rejectEntry(
          rejected,
          entry.id,
          `Entry ${entry.id} belongs to a purged document and may not be pushed`,
          "purged",
        );
        continue;
      }

      // Duplicate push: acknowledge with the stored metadata (including the
      // original witness receipt, when present) so the client's receipt
      // application stays idempotent. The entry was fully validated when it
      // was first accepted; content-addressed ids guarantee the payload is
      // identical. Deliberate blocks (revoked key, purged doc, above) still
      // apply to duplicates.
      if (existingIds.has(entry.id)) {
        const stored = await this.localStore.getEntryMetadata(entry.id);
        if (stored) {
          stampedMetadata.push(stored);
          continue;
        }
      }

      // First trusted receipt wins (docs/accesscontrol.md §5.1, convergence
      // invariant 3). An entry that already carries the receipt of a server
      // this node trusts keeps it, whether a peer replicates it or a client
      // pushes it here after syncing with another server of the cluster.
      // Re-stamping would give the same entry a different `receivedAt` on
      // every server it reaches, and the replicas would never agree on its
      // trusted time.
      //
      // - Peer push: the receipt is verified at the end of the loop, and a
      //   receipt that does not verify rejects the entry (a peer only relays
      //   what a trusted server accepted; anything else is tampering).
      // - Client push: verified here, before the time-based checks, because
      //   the outcome decides which time those checks use. A receipt that does
      //   NOT verify (witness outside this cluster, unknown key, bad signature)
      //   is not an error: a client may legitimately carry a receipt from a
      //   server this node does not know. Such an entry is judged and stamped
      //   as a fresh write, as before.
      const carriesReceipt = this.hasWitnessReceipt(entry);
      const keepClientReceipt =
        !peerIngest && carriesReceipt && (await this.verifyReplicatedReceipt(entry, dbId));
      const keepsReceipt = peerIngest ? carriesReceipt : keepClientReceipt;
      // Time at which the time-dependent checks below judge the entry: the
      // kept receipt's `receivedAt` (the trusted server accepted it then, under
      // the policy in force at that time), otherwise this batch's clock.
      const judgedAt = keepsReceipt ? entry.receivedAt! : receivedAt;

      // Join requests (docs/invitations.md): the server creates, admins decide.
      if (this.joinRequestsWriteCheck) {
        const op = entryTypeToBuiltinOp(entry.entryType);
        const T = judgedAt;
        if (op) {
          const decision = evaluateJoinRequestsWrite({
            op,
            docId: entry.docId,
            signerIsAdmin: await this.joinRequestsWriteCheck.isAdminAt(entry.createdByPublicKey, T),
            signerIsJoinRequestServer: await this.joinRequestsWriteCheck.isJoinRequestServerKey(entry.createdByPublicKey),
          });
          if (!decision.allowed) {
            this.rejectEntry(rejected, entry.id, `Entry ${entry.id}: ${decision.reason}`, "policy");
            continue;
          }
        }
      }

      // Directory writes (docs/accesscontrol.md §6.13): only administrators, judged
      // at this server's clock — a deactivated admin cannot push backdated
      // entries. An entry that keeps the receipt of the trusted server that
      // first accepted it (peer or client push) is judged at that time.
      if (this.directoryAdminCheck && dbId === ServerNetworkContentAddressedStore.DIRECTORY_DB_ID) {
        const denied = await this.evaluateDirectoryAdminWrite(entry, judgedAt);
        if (denied) {
          this.rejectEntry(rejected, entry.id, denied, "policy");
          continue;
        }
      }

      // Verify the entry was created by a trusted user (baseline Tier 1).
      let isValidKey = await this.directory.validatePublicSigningKey(
        entry.createdByPublicKey,
        { forceRefresh: forceTrustRefresh },
      );
      forceTrustRefresh = false;
      // Written by a guest ticket (§6.14): the guest itself pushes it fresh
      // (its token was checked against the ticket), anyone else only with
      // the receipt of a trusted server that accepted it from the guest.
      let guestEntry = false;
      if (tokenPayload.guestChat) {
        const problem = this.guestChatWriteProblem(entry, tokenPayload);
        if (problem) {
          this.rejectEntry(rejected, entry.id, `Entry ${entry.id}: ${problem}`, "policy");
          continue;
        }
        // Its quota: documents and bytes across both stores, kept with the tickets' usage.
        const over = this.guestTicketUsage
          ? this.guestTicketUsage.recordDeposit(
              `admission:${tokenPayload.guestChat.admissionId}`,
              { isCreate: entry.entryType === "doc_create", bytes: entry.encryptedData.byteLength },
              GUEST_CHAT_WRITE_LIMITS,
            )
          : null;
        if (over) {
          this.rejectEntry(rejected, entry.id, `Entry ${entry.id}: ${over.replace("guest ticket", "guest's admission")}`, "policy");
          continue;
        }
        isValidKey = true;
        guestEntry = true;
      }
      if (!isValidKey) {
        // The guest's own entries: its token was checked against the ticket,
        // and the deposit check below decides what it may push.
        const ownDeposit =
          tokenPayload.guestTicket?.mode === "deposit" &&
          tokenPayload.deviceSigningKey !== undefined &&
          entry.createdByPublicKey === tokenPayload.deviceSigningKey;
        if (
          ownDeposit ||
          (keepsReceipt && this.guestTicketEntryCheck && (await this.guestTicketEntryCheck(entry, dbId)))
        ) {
          isValidKey = true;
          guestEntry = true;
        }
      }
      if (!isValidKey) {
        this.rejectEntry(
          rejected,
          entry.id,
          `Entry ${entry.id} was not signed by a trusted user`,
          "untrusted-key",
        );
        continue;
      }

      // Zero-trust ingest (audit finding #1 & #5): the server must not witness or
      // propagate an entry it cannot authenticate. Verify that the served bytes
      // hash to the entry's contentHash and that the author signature (the
      // metadata-binding signature when present, otherwise the legacy ciphertext
      // signature) is valid. A trusted key alone is NOT sufficient: anyone
      // holding any trusted key could otherwise push entries with mismatched or
      // absent signatures.
      const subtle = this.cryptoAdapter.getSubtle();
      const actualHash = await computeContentHash(entry.encryptedData, subtle);
      if (actualHash !== entry.contentHash) {
        this.rejectEntry(rejected, entry.id, `Entry ${entry.id} content hash does not match its payload`);
        continue;
      }
      // Enforce the v2 floor with a clear, dedicated error before the generic
      // signature check (which would also reject it via requireMetadataSignature).
      if (requireMetadataSignature && !entry.metadataSignature) {
        this.rejectEntry(
          rejected,
          entry.id,
          `Entry ${entry.id} must carry a v2 metadata signature (tenant requires v2 as of the configured cutoff)`,
        );
        continue;
      }
      const isValidSignature = await verifyEntrySignatureCrypto(
        entry,
        entry.encryptedData,
        entry.createdByPublicKey,
        subtle,
        { requireMetadataSignature },
      );
      if (!isValidSignature) {
        this.rejectEntry(rejected, entry.id, `Entry ${entry.id} has an invalid author signature`);
        continue;
      }

      // Deposit-only principal (docs/accesscontrol.md §6.10): the deposit check
      // replaces Tier 1 for its entries, because the doc_deposit rule is what
      // authorizes them. Anything that is not a sealed create (or a chunk of
      // one) is refused.
      if (tokenPayload.deposit) {
        const denied =
          (await this.evaluateDepositEntry(
            entry,
            tokenPayload,
            tokenPayload.deposit.maxRecipients,
            tokenPayload.deposit.docIdPrefixes,
          )) ?? this.evaluateInternalMailLimits(entry, tokenPayload.deposit.internalMail);
        if (denied) {
          this.rejectEntry(rejected, entry.id, denied.reason, denied.rejectionClass);
          continue;
        }
        // Guest deposit tickets (§6.14): documents and bytes within the ticket's quota.
        const guest = tokenPayload.guestTicket;
        if (guest?.mode === "deposit") {
          const over = this.guestTicketUsage
            ? this.guestTicketUsage.recordDeposit(
                guest.ticketId,
                { isCreate: entry.entryType === "doc_create", bytes: entry.encryptedData.byteLength },
                { maxDocs: guest.maxDocs, maxBytes: guest.maxBytes },
              )
            : "guest ticket quotas are not available on this server";
          if (over) {
            this.rejectEntry(rejected, entry.id, `Entry ${entry.id}: ${over}`, "policy");
            continue;
          }
        }
      }

      // Read-only principal (free/busy readers, §6.11): nothing it pushes is accepted.
      if (tokenPayload.readOnly) {
        this.rejectEntry(
          rejected,
          entry.id,
          `Entry ${entry.id}: this user may read database "${this.witnessDbid ?? this.localStore.getId()}" but not write it`,
          "policy",
        );
        continue;
      }

      // Send on behalf (§6.11, "Delegation"): only documents of the allowed kinds.
      if (
        tokenPayload.writeDocIdPrefixes?.length &&
        !tokenPayload.writeDocIdPrefixes.some((prefix) => entry.docId.startsWith(prefix))
      ) {
        this.rejectEntry(
          rejected,
          entry.id,
          `Entry ${entry.id}: this user may only write ${tokenPayload.writeDocIdPrefixes.join(", ")} documents in database "${this.witnessDbid ?? this.localStore.getId()}"`,
          "policy",
        );
        continue;
      }

      // Edit delegates (§6.11, "Delegation"): not the documents that decide who
      // can decrypt (account group documents, deposit keys).
      if (
        tokenPayload.denyWriteDocIdPrefixes?.length &&
        tokenPayload.denyWriteDocIdPrefixes.some((prefix) => entry.docId.startsWith(prefix))
      ) {
        this.rejectEntry(
          rejected,
          entry.id,
          `Entry ${entry.id}: this user may not write ${tokenPayload.denyWriteDocIdPrefixes.join(", ")} documents in database "${this.witnessDbid ?? this.localStore.getId()}"`,
          "policy",
        );
        continue;
      }

      // Purge requests in personal databases (§6.11): only by someone who may
      // read the database, only for documents that are already deleted.
      // Independent of the ACL master switch, like the builtin invariants.
      if (this.purgeRequestValidator && isPurgeRequestDocId(entry.docId)) {
        const denied = await this.purgeRequestValidator(entry, entries);
        if (denied) {
          this.rejectEntry(rejected, entry.id, `Entry ${entry.id}: ${denied}`, "policy");
          continue;
        }
      }

      // Builtin `userdirectory` write invariant (docs/userkeys.md §6.5). Runs
      // before Tier 1 so it holds even when the ACL master switch is on.
      if (dbId === USER_DIRECTORY_DB_ID && this.builtinWriteContext) {
        const denied = await this.evaluateUserdirectoryInvariant(entry, receivedAt, entries);
        if (denied) {
          this.rejectEntry(rejected, entry.id, denied, "policy");
          continue;
        }
      }

      // Rule-based Tier 1 enforcement (docs/accesscontrol.md §7). The server can
      // only decide the identity tier; content-tier (Tier 2) gates are deferred
      // to clients and treated as allowed here.
      if (this.tier1Evaluator && !tokenPayload.deposit && !guestEntry) {
        const decision = await this.tier1Evaluator(entry, this.witnessDbid ?? this.localStore.getId());
        if (!decision.allowed) {
          this.rejectEntry(
            rejected,
            entry.id,
            `Entry ${entry.id} denied by Tier 1 policy: ${decision.reason}`,
            "policy",
          );
          continue;
        }
      }

      if (readScope && ownsForWrite) {
        const ownsIt =
          entry.entryType === "doc_create"
            ? await readScope.ownsDocument(entry.createdByPublicKey, receivedAt)
            : await this.ownsDocumentInBatch(entry, entries, readScope, ownsForWrite);
        if (!ownsIt) {
          this.rejectEntry(
            rejected,
            entry.id,
            `Entry ${entry.id} writes into a document outside the principal's read scope`,
            "policy",
          );
          continue;
        }
      }

      // Stamp a witness receipt onto the accepted entry (§5.3). Self-authored
      // entries (the witness pushing its own data) are not self-witnessed.
      //
      // Legacy entries (no `entryVersion`) are NOT witnessed: they predate the
      // witness era and the version-aware trusted-time rule treats them as
      // stable at their `createdAt` (see core/storeEntryTime.ts). Stamping a
      // `receivedAt = now` on them when an old local DB first syncs to a fresh
      // server would collapse every old doc onto "today" and re-introduce the
      // "access since: today" bug. Only witness-era entries (see `isVersioned`)
      // are eligible for a receipt.
      //
      // Convergence invariant 3 (peer replication): an entry arriving from a
      // trusted peer usually already carries the receipt of the server that
      // first accepted it. Re-stamping it would set `receivedAt = now` on
      // documents that are years old — exactly the "access since: today" bug
      // the legacy-entry rule above guards against, but for every replicated
      // document. The receipt is safe to carry across servers because
      // `StampedWitnessFields` holds no local ordering value: only
      // `receivedAt`, the witness key, and the signature binding them to this
      // entry and database. So verify the signature against a witness we trust
      // and keep it. A receipt that fails verification is a rejection, never a
      // silent overwrite.
      //
      // The same rule holds for client pushes (first trusted receipt wins, see
      // `keepClientReceipt` above): a client that synced the entry with server
      // A and now pushes it to server B hands B A's receipt. B keeps it, so
      // the client's ack carries the receipt it already holds and A and B agree
      // on `receivedAt` when they replicate later. An unverifiable client
      // receipt falls through to the stamp below and is replaced.
      if (peerIngest && carriesReceipt) {
        const preserved = await this.verifyReplicatedReceipt(entry, dbId);
        if (!preserved) {
          this.rejectEntry(
            rejected,
            entry.id,
            `Entry ${entry.id} carries a witness receipt that is not verifiable against a trusted server`,
          );
          continue;
        }
        toStore.push(entry);
        stampedMetadata.push(this.toMetadata(entry));
      } else if (keepClientReceipt) {
        toStore.push(entry);
        stampedMetadata.push(this.toMetadata(entry));
      } else if (
        this.timestampProvider
        && isVersioned(entry)
        && entry.createdByPublicKey !== this.timestampProvider.issuerPublicKey
      ) {
        const stamp = await this.timestampProvider.stamp(
          entry,
          { dbid: this.witnessDbid ?? this.localStore.getId(), receivedAt }
        );
        const witnessed: StoreEntry = { ...entry, ...stamp };
        toStore.push(witnessed);
        stampedMetadata.push(this.toMetadata(witnessed));
      } else {
        toStore.push(entry);
        stampedMetadata.push(this.toMetadata(entry));
      }
    }
    
    // Store all entries (witnessed where applicable)
    await this.localStore.putEntries(toStore);
    this.logger.debug(
      `Successfully stored ${toStore.length} entries` +
        (rejected.length > 0 ? ` (${rejected.length} rejected)` : ""),
    );
    return { receipts: stampedMetadata, rejected };
  }

  /**
   * What a deposit-only principal may push (docs/accesscontrol.md §6.10):
   *
   * - `doc_create` of a sealed document (`decryptionKeyId` is
   *   `$sealed:<docId>`) carrying 1..`maxRecipients` recipient wraps, signed
   *   by the depositing device itself, for a document id the store does not
   *   hold yet. An existing id is refused as `"exists"`, which a depositor
   *   reads as "already delivered".
   * - `attachment_chunk` entries of such a document, signed by the depositor.
   *
   * Changes, deletes, undeletes and snapshots are always refused: a depositor
   * cannot read the document, so it has no business editing it.
   */
  private async evaluateDepositEntry(
    entry: StoreEntry,
    tokenPayload: ResolvedTokenPayload,
    maxRecipients: number,
    docIdPrefixes?: string[],
  ): Promise<{ reason: string; rejectionClass: PutRejectionClass } | null> {
    const policy = (reason: string) => ({ reason: `Entry ${entry.id}: ${reason}`, rejectionClass: "policy" as const });
    // Allowed document ids (§6.10 `docIdPrefixes`); applies to chunks too, which carry the docId.
    if (entry.docId && !docIdMatchesPrefixes(entry.docId, docIdPrefixes)) {
      return policy(`deposited document ids must start with ${docIdPrefixes!.map((p) => `"${p}"`).join(" or ")}`);
    }
    if (!entry.docId || entry.decryptionKeyId !== sealedKeyId(entry.docId)) {
      return policy("deposit-only principals may only push documents sealed with their own key ($sealed:<docId>)");
    }
    if (tokenPayload.deviceSigningKey && entry.createdByPublicKey !== tokenPayload.deviceSigningKey) {
      return policy("deposit-only principals may only push entries they signed themselves");
    }
    if (entry.entryType === "attachment_chunk") {
      return this.localStore.getStoreKind() === StoreKind.attachments
        ? null
        : policy("attachment chunks belong in the attachment store");
    }
    if (entry.entryType !== "doc_create") {
      return policy(`deposit-only principals may only create documents, not push ${entry.entryType}`);
    }
    const wraps = entry.recipients?.wraps?.length ?? 0;
    if (wraps < 1 || wraps > maxRecipients) {
      return policy(`a deposited document needs 1 to ${maxRecipients} recipient wraps (has ${wraps})`);
    }
    const existing = await this.localStore.findNewEntriesForDoc([], entry.docId);
    if (existing.length > 0) {
      return { reason: `Entry ${entry.id}: document ${entry.docId} already exists`, rejectionClass: "exists" };
    }
    return null;
  }

  /**
   * Size and rate limits of internal mail (§6.11): per sender (signing key)
   * and mailbox (this store), a document plus its attachment chunks may not
   * exceed `maxBytesPerMail` (each store counts its own entries), and at most
   * `maxMailsPerHour` documents are accepted per sender in a sliding hour.
   * Counters are in memory: a server restart resets them.
   */
  private evaluateInternalMailLimits(
    entry: StoreEntry,
    limits: { maxBytesPerMail: number; maxMailsPerHour: number } | undefined,
  ): { reason: string; rejectionClass: PutRejectionClass } | null {
    if (!limits) return null;
    const now = Date.now();
    this.pruneInternalMailCounters(now);
    const policy = (reason: string) => ({ reason: `Entry ${entry.id}: ${reason}`, rejectionClass: "policy" as const });
    const bytes = (this.internalMailBytesByDocId.get(entry.docId)?.bytes ?? 0) + entry.encryptedData.byteLength;
    if (bytes > limits.maxBytesPerMail) {
      return policy(`internal mail is limited to ${limits.maxBytesPerMail} bytes per mail`);
    }
    if (entry.entryType === "doc_create") {
      const recent = (this.internalMailTimesBySender.get(entry.createdByPublicKey) ?? []).filter(
        (t) => now - t < INTERNAL_MAIL_WINDOW_MS,
      );
      if (recent.length >= limits.maxMailsPerHour) {
        this.internalMailTimesBySender.set(entry.createdByPublicKey, recent);
        return policy(`internal mail is limited to ${limits.maxMailsPerHour} mails per hour per sender and mailbox`);
      }
      recent.push(now);
      this.internalMailTimesBySender.set(entry.createdByPublicKey, recent);
    }
    this.internalMailBytesByDocId.set(entry.docId, { bytes, at: now });
    return null;
  }

  /**
   * Drops counters outside the one-hour window, at most once a minute: byte
   * counts of mails not touched for an hour (a mail's document and attachment
   * chunks arrive within minutes) and senders without a create in the last hour.
   * Keeps memory bounded by the traffic of the last hour, for the server's lifetime.
   */
  private pruneInternalMailCounters(now: number): void {
    if (now - this.internalMailPrunedAt < INTERNAL_MAIL_PRUNE_INTERVAL_MS) return;
    this.internalMailPrunedAt = now;
    for (const [docId, counter] of this.internalMailBytesByDocId) {
      if (now - counter.at >= INTERNAL_MAIL_WINDOW_MS) this.internalMailBytesByDocId.delete(docId);
    }
    for (const [sender, times] of this.internalMailTimesBySender) {
      const recent = times.filter((t) => now - t < INTERNAL_MAIL_WINDOW_MS);
      if (recent.length === 0) this.internalMailTimesBySender.delete(sender);
      else if (recent.length !== times.length) this.internalMailTimesBySender.set(sender, recent);
    }
  }

  /** Test hook: sizes of the internal-mail counters. */
  internalMailCounterSizes(): { docs: number; senders: number } {
    return { docs: this.internalMailBytesByDocId.size, senders: this.internalMailTimesBySender.size };
  }

  /**
   * Enforce the hard-wired `userdirectory` write invariant. Returns a denial
   * message, or `null` when the entry is allowed.
   */
  /**
   * For a non-create entry under a read scope: is its document the principal's?
   * The `doc_create` may be in the same batch (not yet stored).
   */
  private async ownsDocumentInBatch(
    entry: StoreEntry,
    batch: StoreEntry[],
    scope: ServerReadScope,
    owns: (docId: string) => Promise<boolean>,
  ): Promise<boolean> {
    const create = batch.find((e) => e.docId === entry.docId && e.entryType === "doc_create");
    if (create && !(await this.localStore.hasEntries([create.id])).length) {
      return scope.ownsDocument(create.createdByPublicKey, Date.now());
    }
    if (await this.docCreator(entry.docId)) {
      return owns(entry.docId);
    }
    // The document is not on the server yet: attachment chunks are pushed
    // before the document that references them. The entry's own author decides
    // (the principal's own write); reads stay hidden until the doc_create is in.
    return scope.ownsDocument(entry.createdByPublicKey, Date.now());
  }

  /** Reason a `directory` entry is refused under §6.13, or null. */
  private async evaluateDirectoryAdminWrite(entry: StoreEntry, at: number): Promise<string | null> {
    const check = this.directoryAdminCheck!;
    if (signingKeysEqual(entry.createdByPublicKey, check.rootAdminKey)) return null;
    if (isRootOnlyDirectoryDocId(entry.docId)) {
      return `Entry ${entry.id}: only the root admin key may write ${entry.docId}`;
    }
    if (!(await check.isAdminAt(entry.createdByPublicKey, at))) {
      return `Entry ${entry.id}: the signing key is not a tenant administrator at the server's time`;
    }
    return null;
  }

  private async evaluateUserdirectoryInvariant(
    entry: StoreEntry,
    trustedTime: number,
    batch: StoreEntry[] = [],
  ): Promise<string | null> {
    const op = entryTypeToBuiltinOp(entry.entryType);
    if (!op || !this.builtinWriteContext) {
      return null;
    }
    if (isPersonalUserdirectoryDocId(entry.docId)) {
      return this.evaluatePersonalUserdirectoryEntry(entry, op, trustedTime, batch);
    }
    let documentUsernameHash: string | null =
      this.userdirectoryHashByDocId.get(entry.docId) ?? null;
    if (!documentUsernameHash && this.builtinWriteContext.resolveDocumentUsernameHash) {
      try {
        documentUsernameHash = await this.builtinWriteContext.resolveDocumentUsernameHash(entry);
      } catch {
        documentUsernameHash = null;
      }
    }
    if (documentUsernameHash) {
      this.userdirectoryHashByDocId.set(entry.docId, documentUsernameHash);
    }
    let signerUsernameHash: string | null = null;
    if (typeof this.directory.resolveUsernameHashForSigningKey === "function") {
      signerUsernameHash = await this.directory.resolveUsernameHashForSigningKey(
        entry.createdByPublicKey,
        trustedTime,
      );
    }
    const decision = evaluateBuiltinWrite({
      dbId: USER_DIRECTORY_DB_ID,
      op,
      signerKey: entry.createdByPublicKey,
      adminPublicKey: this.builtinWriteContext.adminPublicKey,
      signerIsAdmin: this.builtinWriteContext.isAdminAt
        ? await this.builtinWriteContext.isAdminAt(entry.createdByPublicKey, trustedTime)
        : undefined,
      documentUsernameHash,
      signerUsernameHash,
    });
    if (!decision.allowed) {
      return `Entry ${entry.id} denied by userdirectory invariant: ${decision.reason}`;
    }
    return null;
  }

  /**
   * Personal `userdirectory` document (docs/userkeys.md §7.6): sealed to its
   * owner, so the server cannot read `username_hash` out of it. Ownership is
   * the person who signed `doc_create`, which grants answer without any
   * decryption. Both hashes are resolved at the same trusted time so a device
   * that was re-granted since the create still maps to the same person.
   */
  private async evaluatePersonalUserdirectoryEntry(
    entry: StoreEntry,
    op: BuiltinWriteOp,
    trustedTime: number,
    batch: StoreEntry[],
  ): Promise<string | null> {
    const resolveHash = async (signingKey: string | null): Promise<string | null> => {
      if (!signingKey) return null;
      if (typeof this.directory.resolveUsernameHashForSigningKey !== "function") return null;
      return this.directory.resolveUsernameHashForSigningKey(signingKey, trustedTime);
    };
    const signerUsernameHash = await resolveHash(entry.createdByPublicKey);
    let creatorUsernameHash: string | null = null;
    if (op === "doc_create") {
      if (!(await mayCreatePeerDeviceDoc(entry.docId, entry.createdByPublicKey, this.cryptoAdapter.getSubtle()))) {
        return `Entry ${entry.id} denied by userdirectory invariant: only the device itself can create its peer-device record`;
      }
      creatorUsernameHash = signerUsernameHash;
    } else {
      let creatorKey = this.personalDocCreatorKeyByDocId.get(entry.docId) ?? null;
      if (!creatorKey) {
        // A new document arrives as create + first change in one push, and
        // nothing is stored until the whole batch passed. Without this the very
        // first change of every roamed workspace would be rejected.
        creatorKey =
          batch.find(
            (candidate) =>
              candidate.entryType === "doc_create" && candidate.docId === entry.docId,
          )?.createdByPublicKey ?? null;
      }
      if (!creatorKey && this.builtinWriteContext?.resolveCreatorSigningKey) {
        try {
          creatorKey = await this.builtinWriteContext.resolveCreatorSigningKey(entry);
        } catch {
          creatorKey = null;
        }
        if (creatorKey) {
          this.personalDocCreatorKeyByDocId.set(entry.docId, creatorKey);
        }
      }
      // Not `resolveHash`: a device its person has lost since still made the
      // document, and the person's other devices may change and delete it.
      creatorUsernameHash =
        creatorKey && typeof this.directory.resolveCreatorUsernameHash === "function"
          ? await this.directory.resolveCreatorUsernameHash(creatorKey, trustedTime)
          : await resolveHash(creatorKey);
    }
    const decision = evaluateBuiltinWrite({
      dbId: USER_DIRECTORY_DB_ID,
      op,
      signerKey: entry.createdByPublicKey,
      adminPublicKey: this.builtinWriteContext!.adminPublicKey,
      signerIsAdmin: this.builtinWriteContext?.isAdminAt
        ? await this.builtinWriteContext.isAdminAt(entry.createdByPublicKey, trustedTime)
        : undefined,
      docId: entry.docId,
      signerUsernameHash,
      creatorUsernameHash,
    });
    if (!decision.allowed) {
      return `Entry ${entry.id} denied by userdirectory invariant: ${decision.reason}`;
    }
    return null;
  }

  /** Does this entry already carry a complete witness receipt? */
  private hasWitnessReceipt(
    entry: StoreEntry,
  ): entry is StoreEntry & {
    receivedAt: number;
    receivedByPublicKey: string;
    receivedDateSignature: Uint8Array;
  } {
    return (
      typeof entry.receivedAt === "number" &&
      typeof entry.receivedByPublicKey === "string" &&
      entry.receivedByPublicKey.length > 0 &&
      entry.receivedDateSignature !== undefined &&
      entry.receivedDateSignature !== null
    );
  }

  /**
   * Verify a receipt that travelled with an entry from another server
   * (convergence invariant 3).
   *
   * Two conditions, both required: the witness key must be one this node
   * trusts (its own, or an entry in `trusted-servers.json`), and the signature
   * must verify over the §5.2 layout — including `dbid`, so a receipt cannot be
   * transplanted from one database onto another.
   */
  private async verifyReplicatedReceipt(
    entry: StoreEntry & {
      receivedAt: number;
      receivedByPublicKey: string;
      receivedDateSignature: Uint8Array;
    },
    dbid: string,
  ): Promise<boolean> {
    const witnessKey = entry.receivedByPublicKey;
    const isOwnWitnessKey = this.timestampProvider?.issuerPublicKey === witnessKey;
    if (!isOwnWitnessKey && !this.trustedWitnessResolver?.(witnessKey)) {
      return false;
    }

    try {
      const fields = witnessFieldsFromEntry(entry, {
        dbid,
        receivedAt: entry.receivedAt,
        receivedByPublicKey: witnessKey,
      });
      return await verifyWitnessReceipt(
        fields,
        entry.receivedDateSignature,
        witnessKey,
        this.cryptoAdapter.getSubtle(),
      );
    } catch (error) {
      this.logger.warn(`Failed to verify replicated witness receipt for ${entry.id}`, error);
      return false;
    }
  }

  /**
   * Record a per-entry rejection and log it.
   *
   * The class travels with the rejection because it decides what the pushing
   * side may do with the entry: a `"signature"` failure is final, while a
   * `"policy"` denial is a legitimate write that lost its right and can regain
   * it (see {@link PutRejectionClass}).
   */
  private rejectEntry(
    rejected: RejectedPutEntry[],
    id: string,
    reason: string,
    rejectionClass: PutRejectionClass = "signature",
  ): void {
    this.logger.warn(`putEntries rejected entry (${rejectionClass}): ${reason}`);
    rejected.push({ id, reason, rejectionClass });
  }

  /** Project a store entry to its metadata (including any witness fields). */
  private toMetadata(entry: StoreEntry): StoreEntryMetadata {
    const { encryptedData: _encryptedData, ...metadata } = entry;
    return metadata as StoreEntryMetadata;
  }

  /**
   * Handle a hasEntries request from a client.
   * Checks which of the provided IDs exist in the store.
   * 
   * @param token The JWT access token
   * @param ids The IDs to check for existence
   * @returns List of IDs that exist in the store
   */
  async handleHasEntries(token: string, ids: string[]): Promise<string[]> {
    this.logger.debug(`Handling hasEntries request for ${ids.length} IDs`);
    
    // Validate token
    const tokenPayload = await this.validateToken(token, true);
    this.logger.debug(`Token validated for user: ${tokenPayload.sub}`);
    
    // Check which IDs exist in local store
    const existingIds = await this.localStore.hasEntries(ids);
    this.logger.debug(`Found ${existingIds.length} existing entries out of ${ids.length} checked`);
    
    // A guest in a chat learns only about what it may read.
    if (tokenPayload.guestChat) return this.filterIdsForReader(existingIds, tokenPayload);
    const allowed = await this.wipeAllowedIds(tokenPayload);
    const scoped = allowed ? existingIds.filter((id) => allowed.has(id)) : existingIds;
    const revoked = await this.resolveRevokedKeyIds(tokenPayload);
    return this.filterIdsByRevokedKeys(scoped, revoked);
  }

  /**
   * Handle a getAllIds request from a client.
   * This is used by clients to determine which entries they need to push.
   * 
   * @param token The JWT access token
   * @returns List of all entry IDs in the store
   */
  async handleGetAllIds(token: string): Promise<string[]> {
    this.logger.debug(`Handling getAllIds request`);
    
    // Validate token
    const tokenPayload = await this.validateToken(token);
    this.logger.debug(`Token validated for user: ${tokenPayload.sub}`);
    
    // Get all entry IDs from local store
    const allIds = await this.localStore.getAllIds();
    this.logger.debug(`Returning ${allIds.length} entry IDs`);
    
    const allowed = await this.wipeAllowedIds(tokenPayload);
    const scoped = allowed ? allIds.filter((id) => allowed.has(id)) : allIds;
    return this.filterIdsForReader(scoped, tokenPayload);
  }

  /**
   * Handle a resolveDependencies request from a client.
   * Resolves the dependency chain starting from an entry ID.
   * 
   * @param token The JWT access token
   * @param startId The entry ID to start traversal from
   * @param options Optional traversal options
   * @returns List of entry IDs in dependency order
   */
  async handleResolveDependencies(
    token: string,
    startId: string,
    options?: Record<string, unknown>
  ): Promise<string[]> {
    this.logger.debug(`Handling resolveDependencies request for ${startId}`);
    
    // Validate token
    const tokenPayload = await this.validateToken(token);
    this.logger.debug(`Token validated for user: ${tokenPayload.sub}`);
    
    // A wipe-scoped token may not traverse the DAG beyond its grant directive.
    const allowed = await this.wipeAllowedIds(tokenPayload);
    if (allowed) {
      return allowed.has(startId) ? [startId] : [];
    }

    // Resolve dependencies in local store
    const resolvedIds = await this.localStore.resolveDependencies(startId, options);
    this.logger.debug(`Resolved ${resolvedIds.length} dependencies`);
    
    return this.filterIdsForReader(resolvedIds, tokenPayload);
  }

  async handlePlanDocumentMaterialization(
    token: string,
    docId: string,
    options?: MaterializationPlanOptions
  ): Promise<DocumentMaterializationPlan> {
    const tokenPayload = await this.validateToken(token);
    this.logger.debug(`Token validated for user: ${tokenPayload.sub}`);
    const scope = await this.resolveReadScope(tokenPayload);
    if (scope && !(await this.scopeChecker(scope)(docId))) {
      // Read scope (§6.12): a document outside it looks like an unknown one.
      return { docId, snapshotEntryId: null, entryIdsToApply: [] };
    }
    return this.localStore.planDocumentMaterialization(docId, options);
  }

  async handlePlanDocumentMaterializationBatch(
    token: string,
    docIds: string[],
    options?: MaterializationPlanOptions
  ): Promise<DocumentMaterializationBatchPlan> {
    const tokenPayload = await this.validateToken(token);
    this.logger.debug(`Token validated for user: ${tokenPayload.sub}`);
    const scope = await this.resolveReadScope(tokenPayload);
    if (!scope) {
      return this.localStore.planDocumentMaterializationBatch(docIds, options);
    }
    const visible = this.scopeChecker(scope);
    const shown: string[] = [];
    for (const docId of docIds) if (await visible(docId)) shown.push(docId);
    const plan = await this.localStore.planDocumentMaterializationBatch(shown, options);
    const byId = new Map(plan.plans.map((p) => [p.docId, p]));
    return {
      plans: docIds.map(
        (docId) => byId.get(docId) ?? { docId, snapshotEntryId: null, entryIdsToApply: [] },
      ),
    };
  }

  async handlePlanAttachmentReadByWalkingMetadata(
    token: string,
    lastChunkId: string,
    attachmentSize: number,
    options: AttachmentReadPlanOptions,
  ): Promise<AttachmentReadPlan> {
    const tokenPayload = await this.validateToken(token);
    this.logger.debug(`Token validated for user: ${tokenPayload.sub}`);
    if (!this.localStore.planAttachmentReadByWalkingMetadata) {
      throw new Error("Remote store does not support attachment read planning");
    }
    const scope = await this.resolveReadScope(tokenPayload);
    if (scope && (await this.filterIdsByReadScope([lastChunkId], scope)).length === 0) {
      throw new NetworkError(
        NetworkErrorType.ACCESS_DENIED,
        "Attachment is outside the principal's read scope",
      );
    }
    return this.localStore.planAttachmentReadByWalkingMetadata(lastChunkId, attachmentSize, options);
  }

  /**
   * Validate a JWT token and return the payload.
   * 
   * @param token The JWT token
   * @returns The token payload
   * @throws NetworkError if token is invalid
   */
  /**
   * @param allowDeposit Whether a deposit-only principal (§6.10) may perform
   *   this operation. Only pushing (`putEntries`), the existence check push
   *   relies on (`hasEntries`) and the capability probe pass it; every read is
   *   refused for such a principal.
   * @param allowGuestRead Whether a read guest ticket (§6.14) may perform this
   *   operation: the entry reads, filtered to its one document.
   * @param denyGuest Refuse every guest ticket token (change feeds, live).
   * @param allowFetchKey Whether a fetch key may perform this operation: what
   *   a pull needs, so also every entry read a guest may do.
   */
  private async validateToken(
    token: string,
    allowDeposit = false,
    allowGuestRead = false,
    denyGuest = false,
    allowFetchKey = allowGuestRead,
  ): Promise<ResolvedTokenPayload> {
    const payload = await this.authService.validateToken(token, { allowFetchKey });
    if (payload?.guestTicketId) {
      return this.validateGuestToken(payload, allowDeposit, allowGuestRead, denyGuest);
    }
    // An admitted guest (§6.15) is in a call: its token carries live
    // sub-channels (MindooDBServerCore). Only with chat rights does it reach
    // documents, those of its chat (see guestChatMayRead).
    if (payload?.guestAdmissionId) {
      return this.validateGuestChatToken(payload, allowDeposit, allowGuestRead, denyGuest);
    }

    if (!payload) {
      // Server-to-server replication: a trusted peer authenticates once at the
      // cluster level (`/system/peer/authenticate`) and then speaks the ordinary
      // client sync protocol with that token. It holds no tenant grant, so the
      // tenant AuthenticationService is expected to reject it.
      //
      // Per-user gates below are deliberately not applied to a peer. They
      // answer "which subset may this person see", which has no meaning for a
      // replica whose job is to mirror the tenant completely and which cannot
      // decrypt any of it. Withholding entries here would not protect anything
      // — it would just produce a silently incomplete mirror.
      const peer = await this.peerTokenResolver?.(token);
      if (peer) {
        const now = Math.floor(Date.now() / 1000);
        return {
          sub: peer.name,
          iat: now,
          exp: now,
          tenantId: this.witnessDbid ?? this.localStore.getId(),
          peer,
        };
      }
      throw new NetworkError(
        NetworkErrorType.INVALID_TOKEN,
        "Invalid or expired token"
      );
    }

    // Database-open gate (docs/accesscontrol.md, directory-restricted policy).
    // Applied here so it covers every authenticated sync operation (reads and
    // writes) in one place. The directory store is never wired with an
    // evaluator, so it always syncs.
    if (this.dbAccessModeEvaluator) {
      const dbid = this.witnessDbid ?? this.localStore.getId();
      const access = await this.dbAccessModeEvaluator({ signingKey: payload.deviceSigningKey }, dbid);
      if (access.mode === "none") {
        throw new NetworkError(
          NetworkErrorType.ACCESS_DENIED,
          access.reason
            ? `Access denied to database "${dbid}": ${access.reason}`
            : `Database "${dbid}" is not in the tenant's allowed database list`,
        );
      }
      if (access.mode === "deposit") {
        if (!allowDeposit) {
          throw new NetworkError(
            NetworkErrorType.ACCESS_DENIED,
            `Database "${dbid}" allows this user to deposit sealed documents only, not to read`,
          );
        }
        return {
          ...payload,
          deposit: {
            maxRecipients: access.maxRecipients ?? DEFAULT_DEPOSIT_MAX_RECIPIENTS,
            ...(access.docIdPrefixes?.length ? { docIdPrefixes: access.docIdPrefixes } : {}),
            ...(access.internalMail ? { internalMail: access.internalMail } : {}),
          },
        };
      }
      if (access.readOnly) {
        return { ...payload, readOnly: true };
      }
      if (access.writeDocIdPrefixes?.length || access.denyWriteDocIdPrefixes?.length) {
        return {
          ...payload,
          ...(access.writeDocIdPrefixes?.length ? { writeDocIdPrefixes: access.writeDocIdPrefixes } : {}),
          ...(access.denyWriteDocIdPrefixes?.length ? { denyWriteDocIdPrefixes: access.denyWriteDocIdPrefixes } : {}),
        };
      }
    } else if (this.dbAccessEvaluator) {
      const dbid = this.witnessDbid ?? this.localStore.getId();
      const allowed = await this.dbAccessEvaluator(
        { signingKey: payload.deviceSigningKey },
        dbid,
      );
      if (!allowed) {
        throw new NetworkError(
          NetworkErrorType.ACCESS_DENIED,
          `Database "${dbid}" is not in the tenant's allowed database list`,
        );
      }
    }
    
    return payload;
  }

  /**
   * An admitted guest's token (§6.15): only with chat rights for this database,
   * only for the operations open to guests (reads with `allowGuestRead`, pushes
   * with `allowPush`), never where guests are refused (`denyGuest`).
   */
  private async validateGuestChatToken(
    payload: NetworkAuthTokenPayload,
    allowPush: boolean,
    allowGuestRead: boolean,
    denyGuest = false,
  ): Promise<ResolvedTokenPayload> {
    const dbid = this.witnessDbid ?? this.localStore.getId();
    const denied = (reason: string) =>
      new NetworkError(NetworkErrorType.ACCESS_DENIED, `Access denied to database "${dbid}": ${reason}`);
    if (denyGuest || (!allowPush && !allowGuestRead)) throw denied("not available to guests");
    const access =
      this.guestAdmissionAccess && payload.deviceSigningKey
        ? await this.guestAdmissionAccess(payload.guestAdmissionId!, payload.deviceSigningKey)
        : null;
    if (!access || access.dbId !== dbid || !access.rights.includes("chatRead") || !access.chat) {
      throw denied("an admitted guest opens no documents here");
    }
    const guestChat = { ...access, chat: access.chat };
    return {
      ...payload,
      guestChat,
      ...(access.rights.includes("chatWrite") ? {} : { readOnly: true }),
    };
  }

  /**
   * What an admitted guest may push into its chat (§6.15): only entries it
   * signed itself, creates and changes of its own documents (`writePrefix`),
   * with `attachments` their chunks, under the chat's key series. Null when allowed.
   */
  private guestChatWriteProblem(entry: StoreEntry, payload: ResolvedTokenPayload): string | null {
    const access = payload.guestChat!;
    if (entry.createdByPublicKey !== payload.deviceSigningKey) return "a guest pushes only what it signed";
    if (
      !isGuestChatEntryShape(
        { record: { ...access, chat: access.chat, rights: access.rights, expiresAt: Number.MAX_SAFE_INTEGER } as never, createdAtTrusted: 0 },
        { ...entry, receivedAt: 1 },
        access.dbId,
      )
    ) {
      return `a guest writes only its own documents (${access.chat.writePrefix ?? "none"}) under the chat's key`;
    }
    return null;
  }

  /**
   * A guest ticket token (§6.14): only the ticket's database, in the ticket's
   * mode. Fails closed where no database gate is wired (the `directory`
   * store) or the gate does not report the ticket.
   */
  private async validateGuestToken(
    payload: NetworkAuthTokenPayload,
    allowDeposit: boolean,
    allowGuestRead: boolean,
    denyGuest: boolean,
  ): Promise<ResolvedTokenPayload> {
    const dbid = this.witnessDbid ?? this.localStore.getId();
    const denied = (reason: string) =>
      new NetworkError(NetworkErrorType.ACCESS_DENIED, `Access denied to database "${dbid}": ${reason}`);
    if (denyGuest) throw denied("not available to guest tickets");
    if (!this.dbAccessModeEvaluator) throw denied("guest tickets cannot open this database");
    const access = await this.dbAccessModeEvaluator({ signingKey: payload.deviceSigningKey }, dbid);
    const guest = access.guestTicket;
    if (access.mode === "none" || !guest || guest.ticketId !== payload.guestTicketId) {
      throw denied(access.reason ?? "not the guest ticket's database");
    }
    if (guest.mode === "deposit") {
      if (!allowDeposit) throw denied("a deposit guest ticket may only deposit sealed documents");
      return {
        ...payload,
        deposit: { maxRecipients: 1, docIdPrefixes: access.docIdPrefixes ?? [] },
        guestTicket: guest,
      };
    }
    if (!allowGuestRead) throw denied("a read guest ticket may only read its one document");
    return { ...payload, readOnly: true, guestTicket: guest };
  }

  /**
   * Encrypt entries with a user's RSA public key.
   * Transforms StoreEntry[] to NetworkEncryptedEntry[].
   */
  private async encryptEntriesForUser(
    entries: StoreEntry[],
    encryptionPublicKey: string
  ): Promise<NetworkEncryptedEntry[]> {
    const results: NetworkEncryptedEntry[] = [];
    
    // Import the public key once for all entries
    const publicKey = await this.rsaEncryption.importPublicKey(encryptionPublicKey);
    
    for (const entry of entries) {
      // Encrypt the payload with RSA
      const rsaEncryptedPayload = await this.rsaEncryption.encrypt(
        entry.encryptedData,
        publicKey
      );
      
      // Create NetworkEncryptedEntry with all metadata plus RSA-encrypted payload.
      // Spread toMetadata so signed trailing blocks (recipients, provenance,
      // attachmentRefs) and metadataSignature survive getEntries the same way
      // they survive putEntries.
      const encryptedEntry: NetworkEncryptedEntry = {
        ...this.toMetadata(entry),
        rsaEncryptedPayload,
      };
      
      results.push(encryptedEntry);
    }
    
    return results;
  }
}
