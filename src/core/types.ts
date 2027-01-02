import type { CreateFetchKeyOptions, FetchKey } from "./fetchkeys/FetchKey";
import type { AdminKeyInfo } from "./accesscontrol/adminKeys";
import type { KeyBag } from "./keys/KeyBag";
import type { InvitationLink } from "./joinrequests/types";
import type { KeyType } from "./keys/KeyContext";
import type { PublicUserId, PrivateUserId } from "./userid";
import { StoreKind } from "./appendonlystores/types";
import type { ContentAddressedStore, OpenStoreOptions, RejectedPutEntry, StoreScanCursor } from "./appendonlystores/types";
import type { DocumentHistoryPurgeOutcome } from "./appendonlystores/purgeDocumentHistory";
import type { CryptoAdapter } from "./crypto/CryptoAdapter";
import type { EntryProvenance } from "./crypto/EntrySignature";
import type { ChangeAttribution, ChangeAttributionInput } from "./changeAttribution";
import type {
  CopyDocumentOptions,
  CopyDocumentResult,
  CopyDocumentSelector,
  CopyDocumentsOptions,
  CopyDocumentsResult,
  CopyFeasibility,
} from "./copy/types";
import type {
  DocumentArchive,
  DocumentArchiveFiles,
  DocumentArchiveImportCheck,
  ExportDocumentArchiveOptions,
  ImportDocumentArchiveOptions,
  ImportDocumentArchiveResult,
} from "./archive/documentArchive";
import { MindooDocSigner } from "./crypto/MindooDocSigner";
import type {
  DefaultAccessPolicyDoc,
  LlmEndpointPolicy,
  MediaGatewayPolicy,
  EventGatewayPolicy,
  KeyDistributionPushRecipient,
  KeyDistributionRequest,
  KeyDistributionView,
  KeyVersionRef,
  AppDistributionRequest,
  AppDistributionView,
  AppDistributionReconcilePlan,
  SyncSetupPolicyRequest,
  SyncSetupPolicyView,
  SyncSetupPolicyReconcilePlan,
  DocHistoryPurgeRequest,
  DocHistoryPurgeView,
  RuleTargets,
  RuleType,
  WithFieldClause,
  AclRuleDoc,
  AccessDecision,
} from "./accesscontrol/types";
import type { DirectoryStateNode } from "./accesscontrol/DirectoryStateNode";
import type { AccessRevision } from "./accesscontrol/accessTimeline";
import type { QuarantineRecord } from "./accesscontrol/materializationGuard";
import type { SummaryConfig } from "./indexing/summary/types";
import type { DocumentSummaryStore } from "./indexing/summary/DocumentSummaryStore";
import type {
  AttachmentTextExtractor,
  FulltextConfig,
  FulltextSearchOptions,
  FulltextSearchResult,
} from "./indexing/fulltext/types";
import type { DocumentFullTextIndex } from "./indexing/fulltext/DocumentFullTextIndex";
import type { ExtractionConfig } from "./extraction/types";
import type { MindooAggregateRequest, MindooAggregateResult, MindooQuery, MindooQueryOptions, MindooQueryResult, TimeBasis } from "./query/types";
import type { MindooCompareAtRequest, MindooCompareAtResult } from "./query/compareAt";
import type { HistoryConfig, HistoryIndexStatus, HistoryIndexUpdateOptions } from "./history/types";
import type {
  HistoryCoverage,
  HistoryQueryOptions,
  MindooAgentRunsRequest,
  MindooAgentRunsResult,
  MindooChangeStat,
  MindooChangeStatsRequest,
  MindooDurationStats,
  MindooDurationsRequest,
  MindooHistoryQuery,
  MindooHistoryQueryResult,
  MindooTransition,
  MindooTransitionsRequest,
  MindooTrendRequest,
  MindooTrendResult,
} from "./history/historyQueries";
import type { EphemeralSummaryView, MindooQueryViewDefinition } from "./query/queryView";
import type { MindooQuerySubscription } from "./query/queryLive";
import type { VirtualViewUpdateOptions } from "./indexing/virtualviews/IVirtualViewDataProvider";

/**
 * Well-known key ID for access control documents (grantaccess, revokeaccess, groups).
 * All servers and clients MUST have this key in their KeyBag to verify user access.
 * This enables servers to validate users without having full tenant data access.
 * 
 * KeyBag location: type "doc", id PUBLIC_INFOS_KEY_ID.
 */
export const PUBLIC_INFOS_KEY_ID = "$publicinfos";

/**
 * Fixed directory document id for tenant display metadata (`{ label }`).
 * Encrypted under {@link PUBLIC_INFOS_KEY_ID}.
 */
export const TENANT_SETUP_DOC_ID = "tenantsetup";

/**
 * Well-known key ID for the tenant-wide default document encryption key.
 *
 * KeyBag location: type "doc", id DEFAULT_TENANT_KEY_ID.
 */
export const DEFAULT_TENANT_KEY_ID = "default";

/**
 * Key ids of guest share keys (`tenant.createGuestShareKey`): one symmetric
 * key per document shared behind a guest link (docs/accesscontrol.md §6.14).
 */
export const GUEST_SHARE_KEY_ID_PREFIX = "gshare_";

/**
 * Well-known database id for the per-user encryption-identity directory
 * (`userkey_*` documents). Protected by a builtin write invariant independent
 * of the ACL master switch: the admin may create/delete, only the owning
 * person may change.
 */
export const USER_DIRECTORY_DB_ID = "userdirectory";

/**
 * Well-known database id for the tenant directory (grants, policies, key
 * distribution). Admin-only writes; hardcoded in several call sites as
 * `"directory"` for historical reasons.
 */
export const DIRECTORY_DB_ID = "directory";

/**
 * JSON payload returned by `GET /.well-known/mindoodb-server-info`.
 */
export interface MindooDBServerInfo {
  /** Canonical server name, typically a Notes/Domino-style DN. */
  name: string;
  /** Ed25519 public key in PEM format used for signing/auth verification. */
  signingPublicKey: string;
  /** RSA-OAEP public key in PEM format used for encryption. */
  encryptionPublicKey: string;
  /** Configured JSON request body limit string accepted by the server, e.g. "5mb". */
  maxJsonRequestBodyLimit?: string;
  /** Parsed JSON request body limit in bytes when the configured limit is machine-readable. */
  maxJsonRequestBodyBytes?: number;
}

/**
 * An EncryptedPrivateKey is a private key that is encrypted with a password.
 * Used for both asymmetric keys (RSA, Ed25519, ECDH) and symmetric keys (AES-256).
 */
export interface EncryptedPrivateKey {
  ciphertext: string; // base64
  iv: string; // base64
  tag: string; // base64
  salt: string; // base64
  iterations: number;
  /**
   * Optional timestamp for key rotation support (milliseconds since Unix epoch)
   * Newer keys should be tried first when decrypting
   */
  createdAt?: number;
}

/**
 * A signing key pair containing both the public and encrypted private key.
 * The public key is needed for signature verification by other users.
 */
export interface SigningKeyPair {
  /**
   * The public signing key (Ed25519, PEM format).
   * This is used by others to verify signatures created with the private key.
   */
  publicKey: string;
  
  /**
   * The encrypted private signing key (Ed25519).
   * This is used to create signatures.
   */
  privateKey: EncryptedPrivateKey;
}

/**
 * An encryption key pair containing both the public and encrypted private key.
 * The public key can be shared with others to allow them to encrypt data specifically for the key owner.
 * Only the owner with the private key can decrypt the data.
 */
export interface EncryptionKeyPair {
  /**
   * The public encryption key (RSA-OAEP, PEM format).
   * This can be shared with others to allow them to encrypt data for the key owner.
   */
  publicKey: string;
  
  /**
   * The encrypted private encryption key (RSA-OAEP).
   * This is used to decrypt data encrypted with the corresponding public key.
   */
  privateKey: EncryptedPrivateKey;
}

// Re-export PublicUserId and PrivateUserId from userid module
export type { PublicUserId, PrivateUserId };
export type { KeyType };

// ==================== Tenant Options ====================

/**
 * Options for opening a tenant.
 */
export interface OpenTenantOptions {
  /**
   * Optional map of additional trusted signing public keys.
   * Keys in this map are checked BEFORE the MindooTenantDirectory when
   * validating public signing keys during signature verification.
   *
   * Use case: server-to-server sync where trusted server identities are
   * configured out-of-band (e.g. server-env.json) rather than registered
   * in the directory database.
   *
   * Map key: signing public key (Ed25519, PEM format)
   * Map value: true if trusted, false if explicitly revoked
   */
  additionalTrustedKeys?: ReadonlyMap<string, boolean>;
  /**
   * Optional pre-decrypted signing/encryption CryptoKeys for the current
   * user. When supplied, the tenant uses these directly instead of
   * decrypting the encrypted private keys with the user password on first
   * use. Typically derived once at login (see e.g.
   * {@link KeyBag.deriveWrappingKey}) and held as `extractable: false`
   * CryptoKeys for the lifetime of the session.
   *
   * When provided, the `currentUserPassword` argument to
   * {@link MindooTenantFactory.openTenant} may be empty - it will not be
   * used as long as the requested cached key is already present.
   */
  preDecryptedUserKeys?: PreDecryptedUserKeys;
}

/**
 * Pre-decrypted user CryptoKeys that callers can pass to
 * {@link MindooTenantFactory.openTenant} via {@link OpenTenantOptions}.
 *
 * Each key is independent. Whichever key is set is used directly; the
 * other is still decrypted on demand from the user password on first
 * use.
 */
export interface PreDecryptedUserKeys {
  /**
   * Pre-imported Ed25519 signing {@link CryptoKey} (`["sign"]` usage).
   * Skips the password-based decryption + import for the user's signing key.
   */
  signingKey?: CryptoKey;
  /**
   * Pre-imported RSA-OAEP encryption {@link CryptoKey} (`["decrypt"]` usage).
   * Skips the password-based decryption + import for the user's encryption key.
   */
  encryptionKey?: CryptoKey;
  /**
   * Pre-derived AES-GCM cache encryption {@link CryptoKey} (`["encrypt", "decrypt"]`
   * usage). Skips the password-based PBKDF2 derivation that the
   * `EncryptedLocalCacheStore` performs internally.
   */
  cacheEncryptionKey?: CryptoKey;
  /**
   * PKCS8 bytes of the identity User-Key. Live-bag hosts (Haven) decrypt this
   * once at unlock and pass it here so `createTenant` / reconcile can mint and
   * wrap `default` to the **identity** User-Key when `currentUserPassword` is
   * empty. Without this, a failed password decrypt used to generate a second
   * throwaway pair and desync `acl_keydistribution_default`.
   */
  userKeyPrivateBytes?: Uint8Array;
}

// ==================== Join Flow Types ====================

interface CreateTenantPasswords {
  /** Password for the admin user's private keys */
  adminPassword: string;
  /**
   * Password for the regular (app) user's private keys.
   *
   * When {@link existingKeyBag} **and** {@link preDecryptedAppUserKeys}
   * are both supplied, signing/encryption private keys skip password
   * decrypt. The identity User-Key still needs either `userPassword` or
   * {@link PreDecryptedUserKeys.userKeyPrivateBytes} — otherwise mint
   * cannot wrap `default` to the existing pair.
   */
  userPassword: string;
  /**
   * Optional pre-existing {@link KeyBag} to extend with the new tenant's
   * keys. When supplied, `createTenant` will mutate this bag in place
   * (adding the new tenant's `default` and `$publicinfos` doc keys) and
   * return the same instance in {@link CreateTenantResult.keyBag}. The
   * caller is then responsible for persisting the bag once.
   *
   * When omitted, `createTenant` constructs a fresh bag using the legacy
   * password-based KeyBag wrapping derivation (existing behavior).
   */
  existingKeyBag?: KeyBag;
  /**
   * Optional pre-decrypted CryptoKeys for the *app user* identity that
   * are forwarded to the underlying {@link MindooTenantFactory.openTenant}
   * call. When supplied alongside {@link existingKeyBag} the
   * password-based decryption + import of the app user's signing /
   * encryption private keys is skipped entirely.
   */
  preDecryptedAppUserKeys?: PreDecryptedUserKeys;
  /**
   * Whether the new tenant should enforce the v2 storage format from creation:
   * an admin-signed default policy is written with `requireMetadataSignatureSince`
   * set to the creation time, so every entry created at/after now (locally and
   * at the sync server) MUST carry the v2 metadata-binding signature and forged
   * legacy (v1) entries are rejected. The policy sets
   * `disableAllAccessChecksAndPolicies: true`, so this enables ONLY the
   * storage-format floor — it does not turn on ACL deny-gates.
   *
   * Defaults to `true`. Set to `false` to create a tenant with no format floor
   * (legacy behavior: v1 entries remain acceptable).
   */
  requireV2Entries?: boolean;
  /**
   * Name the founding app user's device self-grant key in their grant, so
   * they may add their own devices (docs/userkeys.md §9.4). Defaults to
   * `true`; ignored when the identity has no self-grant key.
   */
  allowDeviceSelfGrantForAppUser?: boolean;
  /**
   * Optional human-readable tenant label stored in the directory document
   * `tenantsetup` (doc under `$publicinfos`; label field-encrypted under
   * `default`). When omitted, no setup document is written at create time.
   */
  tenantLabel?: string;
}

/**
 * Options for creating a new tenant with a single convenience call.
 */
export type CreateTenantOptions =
  | ({
    /** Tenant identifier (e.g. "acme") */
    tenantId: string;
    /** Distinguished name for the admin user (e.g. "cn=admin/o=acme") */
    adminName: string;
    /** Distinguished name for the regular app user (e.g. "cn=alice/o=acme") */
    userName: string;
  } & CreateTenantPasswords)
  | ({
    /** Tenant identifier (e.g. "acme") */
    tenantId: string;
    /** Existing admin private identity */
    adminUser: PrivateUserId;
    /** Existing regular app user private identity */
    appUser: PrivateUserId;
  } & CreateTenantPasswords);

/**
 * Result of creating a new tenant via createTenant().
 *
 * When the caller provided {@link CreateTenantOptions.existingKeyBag}, the
 * returned `keyBag` is the same instance (mutated in place with the new
 * tenant's keys). Callers should not double-save in that case - persist
 * the bag once after `createTenant` returns.
 */
export interface CreateTenantResult {
  /** The opened tenant, ready to use */
  tenant: MindooTenant;
  /** The admin user's private identity (contains signing + encryption key pairs) */
  adminUser: PrivateUserId;
  /** The regular app user's private identity */
  appUser: PrivateUserId;
  /** The KeyBag containing the tenant key and tenant-scoped doc keys */
  keyBag: KeyBag;
}

/**
 * A join request is created by a new user who wants to join a tenant.
 * It contains only public information and is safe to share via any channel.
 * 
 * Can be serialized to a mdb://join-request/... URI for out-of-band exchange.
 */
export interface JoinRequest {
  /**
   * Protocol version. A `v: 1` request always carries {@link username}; a
   * `v: 2` request may omit it and leave the name to the approving admin.
   * Emitting `2` only for nameless requests keeps older readers from silently
   * registering an undefined username — they reject the unknown version
   * instead.
   *
   * The `mdb://join-request/...` transport has a third version that is not
   * visible here: `v: 3` is the compact, PEM-stripped payload written by
   * `encodeJoinRequestUri`. It carries the same information, and
   * `decodeJoinRequestUri` normalizes it back to `1` or `2` depending on
   * whether a username is present.
   */
  v: 1 | 2;
  /**
   * The username the user wants to be registered as (e.g. "cn=user2/o=acme").
   *
   * Optional from v2 on. Omitting it is the recommended path when enrolling an
   * additional device for someone who is already in the directory: the exact
   * spelling only exists on the admin's device, and a mistyped name here would
   * silently register a second person rather than a second device (§6.5). The
   * approving admin then supplies the name via
   * {@link ApproveJoinRequestOptions.username}.
   */
  username?: string;
  /** Ed25519 public signing key (PEM format) */
  signingPublicKey: string;
  /** RSA-OAEP public encryption key (PEM format) */
  encryptionPublicKey: string;
  /**
   * Human-readable label for this device's signing/encryption key
   * pair (e.g. a date or a note about the device type). Suggested by the
   * joining user; the approving admin may override it (see
   * {@link ApproveJoinRequestOptions.label}). Required when granting access.
   * Stored on the grant document's key-pair entry and editable later
   * (docs/accesscontrol.md §6.5).
   */
  label?: string;
  /**
   * Public half of the joining device's person-bound User-Key (RSA-OAEP 3072
   * PEM). The admin publishes it as a pending `userkey_*` document on approval
   * and wraps the keys they actually grant to it. Required for a new person's
   * first device.
   */
  userPublicKey?: string;
  /**
   * Public half of the person's device self-grant key (Ed25519 PEM,
   * docs/userkeys.md §9). The admin may name it in the grant with
   * {@link ApproveJoinRequestOptions.allowDeviceSelfGrant}.
   */
  deviceSelfGrantPublicKey?: string;
  /**
   * Hint for the approving admin: which document keys this device is asking
   * for. Not a grant — the admin remains the authority. `$publicinfos` is
   * always implied. Omitting `default` is how a service (for example the mail
   * bridge) asks not to receive the tenant key, so an admin UI can leave that
   * box unchecked.
   */
  requestedDocKeyIds?: string[];
}

/**
 * Admin-signed delegation on a person's grant (`grantaccess.deviceSelfGrant`,
 * docs/userkeys.md §9): the person may certify their own devices with the
 * named Ed25519 key. Revoking keeps the key and sets `revokedAt`; certificates
 * and generations signed before that trusted time stay valid.
 */
export interface DeviceSelfGrant {
  /** Ed25519 public key (PEM) of the person's device self-grant key. */
  signingPublicKey: string;
  grantedAt: number;
  revokedAt?: number;
}

/**
 * Options for {@link MindooTenantFactory.createJoinRequest}.
 */
export interface CreateJoinRequestOptions {
  format?: "object" | "uri";
  label?: string;
  /** See {@link JoinRequest.requestedDocKeyIds}. */
  requestedDocKeyIds?: string[];
}

/**
 * Options for approving a join request.
 */
export interface ApproveJoinRequestOptions {
  /** The admin's encrypted private signing key */
  adminSigningKey: EncryptedPrivateKey;
  /** The password to decrypt the admin signing key */
  adminPassword: string;
  /**
   * @deprecated Join responses are RSA-OAEP-wrapped to the requester's
   * `encryptionPublicKey` (v3). Ignored when present; kept so older callers
   * that still pass a share password continue to type-check.
   */
  sharePassword?: string;
  /** Optional server URL to include in the response so the joining user knows where to sync */
  serverUrl?: string;
  /** Optional admin username to include in the response so the joining user can display it */
  adminUsername?: string;
  /**
   * Optional document key ids to share with the joining user.
   *
   * `$publicinfos` is always included because it is required for directory
   * access. When this option is omitted, the response includes the historical
   * default set: `$publicinfos` and `default`, and `default` is also wrapped
   * to the joining user's User-Key. Passing a list that omits `default` skips
   * that wrap so a directory-only member cannot later import the tenant key.
   */
  sharedDocKeyIds?: string[];
  /**
   * Personal-database prefixes the joining identity may deposit into
   * (docs/accesscontrol.md §6.11), e.g. `["mmail_"]` for a mail gateway that
   * delivers into every person's `mmail_<grantDocId>`. Stored on its grant
   * (`depositPrefixes`), admin-signed. Omit for ordinary members.
   */
  depositPrefixes?: string[];
  /**
   * Personal-database prefixes the joining identity may read and sync in
   * everyone's databases (docs/accesscontrol.md §6.11), e.g. `["mmailout_"]`
   * for a mail gateway that sends what people put in their outbox. Stored on
   * its grant (`accessPrefixes`), admin-signed. Omit for ordinary members.
   */
  accessPrefixes?: string[];
  /**
   * Name the person's device self-grant key from the request
   * ({@link JoinRequest.deviceSelfGrantPublicKey}) in their grant, so they may
   * certify further devices themselves (docs/userkeys.md §9). Ignored when the
   * request carries no such key.
   */
  allowDeviceSelfGrant?: boolean;
  /**
   * Human-readable label for the joining device's key pair. When set,
   * it overrides any label the joining user suggested in the join request and
   * is stored on the grant document's key-pair entry (docs/accesscontrol.md
   * §6.5). Required: the join request or this field must supply a non-empty
   * label.
   */
  label?: string;
  /**
   * Username to register the joining device under, overriding whatever the
   * request suggested. Required when the request omits a username.
   *
   * Passing the exact spelling of an existing directory entry is what turns a
   * join request into an additional device for that user instead of a new
   * person, so admin UIs should offer a pick-from-directory choice here rather
   * than trusting the requester's spelling (§6.5).
   */
  username?: string;
  /**
   * Optional tenant display label to include in the join response. When omitted,
   * `approveJoinRequest` tries to decrypt it from the directory `tenantsetup`
   * doc (`label_encrypted` under the tenant `default` key).
   */
  tenantLabel?: string;
  /** If "uri", approveJoinRequest returns a mdb://join-response/... URI string instead of an object */
  format?: "object" | "uri";
}

export interface JoinResponseEncryptedDocKeyVersion {
  /** Original KeyBag creation timestamp for this key version, used for rotation ordering. */
  createdAt?: number;
  /**
   * v2: symmetric document key version encrypted with the sharePassword.
   * Absent on v3 responses.
   */
  encryptedKey?: EncryptedPrivateKey;
  /**
   * v3: raw AES key RSA-OAEP-wrapped to the join requester's
   * `encryptionPublicKey` (standard base64). Absent on v2 responses.
   */
  wrappedKey?: string;
}

/** Options of {@link MindooTenant.approveAdminRequest} (docs/accesscontrol.md §6.13). */
export interface ApproveAdminRequestOptions {
  /** The ROOT administration private key. */
  adminSigningKey: EncryptedPrivateKey;
  /** Password of {@link adminSigningKey}. */
  adminPassword: string;
  /** The admin's name; defaults to the name suggested in the request. */
  name?: string;
  /** Device label; defaults to the label suggested in the request. */
  label?: string;
  /** Witness time (ms) the admin key becomes effective, if later than the approval. */
  validFrom?: number;
  /** Witness time (ms) the admin key ends by itself. The same key can be approved again afterwards. */
  validUntil?: number;
  serverUrl?: string;
  tenantLabel?: string;
  /** "uri" returns a mdb://admin-response/... string. */
  format?: "object" | "uri";
}

export interface JoinResponseEncryptedDocKey {
  /** Logical document key id within the tenant, e.g. "$publicinfos", "default", or a named key. */
  keyId: string;
  /** Encrypted key versions, sorted newest first by createdAt when timestamps are available. */
  versions: JoinResponseEncryptedDocKeyVersion[];
}

/**
 * A join response is created by the admin after approving a join request.
 * It contains encrypted symmetric keys and tenant metadata needed to join.
 *
 * Can be serialized to a mdb://join-response/... URI for out-of-band exchange.
 *
 * v3 wraps each document key to the join requester's RSA encryption public
 * key, so only that device can unwrap the payload — no share password.
 * v2 responses (sharePassword) remain readable for backward compatibility.
 */
export interface JoinResponse {
  /** Protocol version. v2 is password-wrapped; v3 is RSA-OAEP-wrapped to the requester. */
  v: 2 | 3;
  /** Tenant identifier */
  tenantId: string;
  /** Admin's public signing key (Ed25519, PEM) — needed to open the tenant */
  adminSigningPublicKey: string;
  /** Admin's public encryption key (RSA-OAEP, PEM) — needed to open the tenant */
  adminEncryptionPublicKey: string;
  /** Optional server URL for sync */
  serverUrl?: string;
  /** Optional admin username for display purposes */
  adminUsername?: string;
  /**
   * Optional human-readable tenant label for display on the joining device.
   * Snapshotted at approve time from `tenantsetup` (or an explicit override).
   * After join, clients should prefer the live directory label (field-encrypted
   * under `default`) when synced.
   */
  tenantLabel?: string;
  /**
   * The username the joining device was actually registered as.
   *
   * The joining device adopts this so its local identity matches the directory
   * even when the admin corrected the requested name or supplied one for a
   * nameless request. Absent in responses from older admins, in which case the
   * requester keeps the name it chose itself.
   */
  username?: string;
  /** Selected tenant document keys. v3: RSA-wrapped; v2: sharePassword-encrypted. */
  encryptedDocKeys: JoinResponseEncryptedDocKey[];
}

/**
 * Options for joining a tenant with a join response.
 */
export interface JoinTenantOptions {
  /**
   * The invitation link this device joins with. A tenant with another id or
   * root admin key than the link names is refused with
   * `InvitationTenantMismatchError`, before anything is imported or opened.
   */
  invitation?: Pick<InvitationLink, "tenantId" | "adminKeyFingerprint">;
  /** The user's locally-generated private identity (keys never leave this device) */
  user: PrivateUserId;
  /**
   * The password for the user's private keys.
   *
   * Required when neither {@link existingKeyBag} nor
   * {@link preDecryptedUserKeys} is supplied. When `existingKeyBag` is
   * provided the password is *not* used to construct a new KeyBag; when
   * `preDecryptedUserKeys.signingKey` and `preDecryptedUserKeys.encryptionKey`
   * are both supplied the password is *not* used to decrypt the user's
   * private keys before opening the tenant. In those live-bag cases
   * callers may pass an empty string.
   */
  password: string;
  /**
   * The shared password used to decrypt v2 join responses.
   * Unused for v3 (RSA-wrapped) responses; callers may omit it.
   */
  sharePassword?: string;
  /**
   * Optional pre-existing {@link KeyBag} to extend with the joined tenant's
   * keys. When supplied, `joinTenant` will mutate this bag in place (adding
   * the joined tenant's shared document keys) and return
   * the same instance in {@link JoinTenantResult.keyBag}. The caller is
   * then responsible for persisting the bag once.
   *
   * When omitted, `joinTenant` constructs a fresh bag using the legacy
   * password-based KeyBag wrapping derivation (existing behavior).
   */
  existingKeyBag?: KeyBag;
  /**
   * Optional pre-decrypted user keys forwarded to the underlying
   * {@link MindooTenantFactory.openTenant} call. When the joining user's
   * signing/encryption {@link CryptoKey}s are already available
   * (e.g. because they were unlocked once at app startup via a live
   * Haven session) supplying them here avoids the password-based
   * decryption + import that `openTenant` would otherwise perform on
   * the encrypted private keys carried on the user identity.
   */
  preDecryptedUserKeys?: PreDecryptedUserKeys;
}

/**
 * Result of joining a tenant via joinTenant().
 *
 * When the caller provided {@link JoinTenantOptions.existingKeyBag}, the
 * returned `keyBag` is the same instance (mutated in place with the joined
 * tenant's keys). Callers should not double-save in that case - persist the
 * bag once after `joinTenant` returns.
 */
export interface JoinTenantResult {
  /** The opened tenant, ready to use */
  tenant: MindooTenant;
  /** The KeyBag containing the imported tenant and $publicinfos keys */
  keyBag: KeyBag;
  /**
   * The identity the tenant was opened with. Identical to the supplied user
   * unless the join response carried a different username, in which case this
   * is the renamed copy (same keys) that the caller should persist locally.
   */
  user: PrivateUserId;
}

/**
 * One tenant delivered by `POST /device/discover` after device-key proof.
 * No cleartext label or username — those arrive RSA-hybrid-wrapped to this
 * device (`wrappedJoinResponse`) and/or later via `tenantsetup` under `default`.
 */
export interface DeviceTenantDelivery {
  tenantId: string;
  adminSigningPublicKey: string;
  adminEncryptionPublicKey: string;
  /** AES `$publicinfos` RSA-OAEP-wrapped to this device's encryption public key (base64). */
  wrappedPublicInfosKey: string;
  /** All `$publicinfos` versions, oldest first. `wrappedPublicInfosKey` is the newest. */
  wrappedPublicInfosKeys?: string[];
  /**
   * Per-device join bootstrap from the grant (`userKeyPairs[].joinResponseWrapped`):
   * username + optional tenantLabel/adminUsername, RSA-hybrid-encrypted to this
   * device. Opaque to the server; the joining device unwraps it locally.
   */
  wrappedJoinResponse?: string;
  username_hash?: string;
  identity_hashes?: string[];
}

export interface DiscoverTenantsOnServerOptions {
  user: PrivateUserId;
  password: string;
  /** When set, skip password-decrypt of the signing key. */
  preDecryptedUserKeys?: PreDecryptedUserKeys;
}

export interface BootstrapTenantFromDeliveryOptions {
  /**
   * The invitation link this device joins with. A tenant with another id or
   * root admin key than the link names is refused with
   * `InvitationTenantMismatchError`, before anything is imported or opened.
   */
  invitation?: Pick<InvitationLink, "tenantId" | "adminKeyFingerprint">;
  user: PrivateUserId;
  password: string;
  existingKeyBag?: KeyBag;
  preDecryptedUserKeys?: PreDecryptedUserKeys;
  /**
   * When set, pull the directory from this server URL after open and run
   * key-distribution reconcile (imports `default`, may adopt username).
   */
  serverUrl?: string;
  /**
   * When `serverUrl` is set, pull directory + `userdirectory` and then run
   * {@link MindooTenant.reconcileKeyDistributionsForCurrentUser} (hop 2 —
   * imports `default`). Pass `false` for a service member that must not
   * receive the tenant key. Defaults to `true`.
   */
  reconcileKeyDistributions?: boolean;
}

export interface BootstrapTenantFromDeliveryResult {
  tenant: MindooTenant;
  keyBag: KeyBag;
  user: PrivateUserId;
  /** Display label after `default` import + `tenantsetup` decrypt, if available. */
  tenantLabel?: string;
  /**
   * Display name of the approving admin, snapshotted into the per-device join
   * bootstrap at approve time. Absent for grants written before this field or
   * when the admin approved without passing a name.
   */
  adminUsername?: string;
}

/**
 * Options for publishing a tenant to a server.
 */
export interface PublishToServerOptions {
  /** System admin identity (PrivateUserId) for challenge/response auth. */
  systemAdminUser?: PrivateUserId;
  /** Password to decrypt systemAdminUser's private keys. */
  systemAdminPassword?: string;
  /** Optional admin username for bootstrap handshake on the server */
  adminUsername?: string;
  /** Optional users to register on the server at the same time */
  registerUsers?: PublicUserId[];
  /**
   * Full Iroh endpoint ticket when `serverUrl` is a stored `iroh:<64-hex>`
   * locator (not dialable by itself). Required together with {@link irohStreamIO}.
   */
  irohTicket?: string;
  /**
   * Byte-stream adapter used instead of `fetch` when the target is an Iroh
   * locator. Browsers cannot CORS-fetch `iroh:` URLs.
   */
  irohStreamIO?: import("./appendonlystores/network/IrohStreamIO").IrohStreamIO;
  /**
   * The tenant's administration private key. With it (and {@link adminPassword})
   * the publish flow adds the server as a trusted witness (docs/accesscontrol.md
   * §6.4), so the receipts it stamps on pushed entries are accepted once access
   * control is enabled. Not needed when `systemAdminUser` is the tenant admin
   * (demo servers with open tenant creation).
   */
  adminSigningKey?: EncryptedPrivateKey;
  /** Password for {@link adminSigningKey}. */
  adminPassword?: string;
  /** Do not add the server as a trusted witness (e.g. a pure relay the admin does not trust). */
  skipTrustedWitness?: boolean;
}

/**
 * Extra options for {@link MindooTenant.connectToServer} when the remote is
 * an Iroh locator rather than an HTTPS origin.
 */
export interface ConnectToServerOptions {
  /** Full Iroh endpoint ticket when `serverUrl` is `iroh:<64-hex>`. */
  irohTicket?: string;
  /** Byte-stream adapter used instead of HTTP. */
  irohStreamIO?: import("./appendonlystores/network/IrohStreamIO").IrohStreamIO;
  /**
   * Authenticate as another key pair than the current user's device, e.g. an
   * admin key for the admin-only `joinrequests` database (docs/invitations.md).
   * The server resolves the principal from `signingPublicKey`.
   */
  authAs?: {
    signingPublicKey: string;
    signingKey: CryptoKey;
    encryptionKey: CryptoKey;
    /** Name sent with the challenge; the server falls back to the key. */
    username?: string;
  };
}

/**
 * A TenantFactory is a factory for creating and managing tenants.
 */
export interface MindooTenantFactory {

  /**
   * Opens an existing tenant.
   * 
   * @param tenantId The ID of the tenant
   * @param administrationPublicKey The administration public key (Ed25519, PEM format)
   * @param administrationEncryptionPublicKey The administration encryption public key (RSA-OAEP, PEM format)
   * @param currentUser The current user's private user ID (required for tenant operations)
   * @param currentUserPassword The password to decrypt the current user's private keys
   * @param keyBag The KeyBag instance for storing and loading tenant/doc keys.
   *               Must contain:
   *               - $publicinfos key under type "doc", tenant id tenantId, and id PUBLIC_INFOS_KEY_ID
   *               Optionally (required for decrypting regular database payloads):
   *               - tenant key under type "tenant" and id tenantId
   * @return The tenant
   */
  openTenant(
    tenantId: string,
    administrationPublicKey: string,
    administrationEncryptionPublicKey: string,
    currentUser: PrivateUserId,
    currentUserPassword: string,
    keyBag: KeyBag,
    options?: OpenTenantOptions,
  ): Promise<MindooTenant>;

  /**
   * Creates a new user with separate signing and encryption key pairs.
   * 
   * @param username The username of the user (format: "CN=<username>/O=<tenantId>")
   * @param password The password to encrypt both private keys (via key derivation with different salts)
   * @return The new user ID
   */
  createUserId(username: string, password: string): Promise<PrivateUserId>;

  /**
   * Removes the private information from a private user ID and returns a public user ID.
   * 
   * @param privateUserId The private user ID to convert to a public user ID
   * @return The public user ID
   */
  toPublicUserId(privateUserId: PrivateUserId): PublicUserId;

  /**
   * Re-encrypts an identity's private keys with a new password.
   *
   * @param identity The private identity to update
   * @param oldPassword The current password
   * @param newPassword The new password to protect both private keys
   * @return A new PrivateUserId with unchanged public keys and re-encrypted private keys
   */
  changeIdentityPassword(
    identity: PrivateUserId,
    oldPassword: string,
    newPassword: string,
  ): Promise<PrivateUserId>;

  /**
   * Creates a new signing key pair for the tenant.
   * Returns both the public and encrypted private key, as the public key is needed
   * for signature verification by other users.
   * 
   * @param password The password to encrypt the signing private key with
   * @return The signing key pair containing both public key (PEM format) and encrypted private key (Ed25519)
   */
  createSigningKeyPair(password: string): Promise<SigningKeyPair>;

  /**
   * Creates a new asymmetric encryption key pair (RSA-OAEP) for user-to-user encryption.
   * Returns both the public and encrypted private key.
   * 
   * Use case: User A can fetch User B's public key from the directory DB, encrypt data with it,
   * and only User B (with the private key) can decrypt it. This enables secure point-to-point
   * encryption without sharing symmetric keys.
   * 
   * @param password The password to encrypt the private key with (mandatory)
   * @return The encryption key pair containing both public key (PEM format) and encrypted private key (RSA-OAEP)
   */
  createEncryptionKeyPair(password: string): Promise<EncryptionKeyPair>;

  // ==================== Convenience Methods ====================

  /**
   * Create a new tenant with a single call. This orchestrates:
   * 1. Creating the admin user identity
   * 2. Creating the regular app user identity
   * 3. Creating a KeyBag with tenant key and $publicinfos key
   * 4. Opening the tenant
   * 5. Registering the app user in the directory
   *
   * @param options Tenant creation options
   * @return The created tenant, admin user, app user, and KeyBag
   */
  createTenant(options: CreateTenantOptions): Promise<CreateTenantResult>;

  /**
   * Create a join request from a user's private identity.
   * The join request contains only public keys and is safe to share via any channel.
   *
   * @param user The user's private identity (only public keys are extracted)
   * @param options Optional. Set format to "uri" to get a mdb://join-request/... URI string.
   * @return A JoinRequest object or a mdb://join-request/... URI string
   */
  createJoinRequest(user: PrivateUserId, options?: CreateJoinRequestOptions & { format?: "object" }): JoinRequest;
  createJoinRequest(user: PrivateUserId, options: CreateJoinRequestOptions & { format: "uri" }): string;
  createJoinRequest(user: PrivateUserId, options?: CreateJoinRequestOptions): JoinRequest | string;
  /**
   * Generate a person-bound User-Key on `user` if it does not already have one.
   * The private half is password-encrypted with salt `"userkey"` and stored on
   * the identity so paper backup includes it.
   */
  ensureUserKeyPair?(user: PrivateUserId, password: string): Promise<EncryptionKeyPair>;

  /**
   * Generate the person's device self-grant key (Ed25519) on `user` if absent
   * (docs/userkeys.md §9). Password-encrypted with salt `"deviceselfgrant"`.
   */
  ensureDeviceSelfGrantKeyPair?(user: PrivateUserId, password: string): Promise<SigningKeyPair>;

  /**
   * Join a tenant using a join response from an admin.
   * This orchestrates:
   * 1. Parsing the join response (object or mdb:// URI string)
   * 2. Creating a new KeyBag and importing the encrypted keys (RSA unwrap for
   *    v3, sharePassword for legacy v2)
   * 3. Opening the tenant with the admin public keys from the response
   *
   * @param joinResponse A JoinResponse object or a mdb://join-response/... URI string
   * @param options Options including the user's identity and password
   * @return The opened tenant and KeyBag
   */
  joinTenant(joinResponse: JoinResponse | string, options: JoinTenantOptions): Promise<JoinTenantResult>;

  /**
   * Prove possession of the device signing key against a MindooDB server and
   * receive every local tenant where that key has an active grant, each with
   * RSA-wrapped `$publicinfos`, admin public keys, and the per-device join
   * bootstrap (username / tenant label) when the grant carries it.
   */
  discoverTenantsOnServer?(
    serverUrl: string,
    options: DiscoverTenantsOnServerOptions,
  ): Promise<DeviceTenantDelivery[]>;

  /**
   * Bootstrap a local tenant from a {@link DeviceTenantDelivery}: unwrap
   * `$publicinfos`, adopt username from `wrappedJoinResponse` when present,
   * open the tenant, optionally pull the directory and reconcile key
   * distributions (`default`).
   */
  bootstrapTenantFromDelivery?(
    delivery: DeviceTenantDelivery,
    options: BootstrapTenantFromDeliveryOptions,
  ): Promise<BootstrapTenantFromDeliveryResult>;
}

/**
 * A MindooTenant contains multiple MindooDB in an organization. One MindooDB is a mandatory part
 * of every tenant and called "directory". It contains all users and their public keys that
 * have access to the tenant and are considered trusted users.
 * 
 * Note on access revocation: Due to the append-only nature of the store, revoking a user's access
 * prevents them from decrypting future document changes, but they retain access to previously
 * decrypted changes. This is a fundamental tradeoff of append-only stores.
 */
export interface MindooTenant {
  /**
   * Get the factory that was used to create this tenant.
   * 
   * @return The factory that was used to create this tenant
   */
  getFactory(): MindooTenantFactory;

  /**
   * Get the ID of the tenant (lowercase MongoDB-style ObjectId when auto-generated)
   *
   * @return The ID of the tenant
   */
  getId(): string;

  /**
   * Get the administration public key for this tenant.
   * Used for creating document signers for administrative operations and verifying
   * signatures on administrative documents (e.g., user registration, revocation).
   * 
   * @return The administration public key (Ed25519, PEM format)
   */
  getAdministrationPublicKey(): string;

  /**
   * Get the administration encryption public key for this tenant.
   * Used for encrypting sensitive data in the directory that only admins can decrypt
   * (e.g., usernames in access control documents).
   * 
   * @return The administration encryption public key (RSA-OAEP, PEM format)
   */
  getAdministrationEncryptionPublicKey(): string;

  /**
   * Encrypt a payload using the symmetric key identified by decryptionKeyId.
   * For "default", uses the tenant encryption key.
   * For named keys, uses the named symmetric key (trying newest versions first for key rotation).
   * This method handles all key management internally.
   * 
   * @param payload The payload to encrypt (binary data)
   * @param decryptionKeyId The key ID ("default" or a named key ID)
   * @return The encrypted payload (binary data, AES-256-GCM)
   */
  encryptPayload(payload: Uint8Array, decryptionKeyId: string): Promise<Uint8Array>;

  /**
   * Decrypt a payload using the symmetric key identified by decryptionKeyId.
   * For "default", uses the tenant encryption key.
   * For named keys, uses the named symmetric key (trying newest versions first for key rotation).
   * This method handles all key management internally.
   * 
   * @param encryptedPayload The encrypted payload to decrypt (binary data, AES-256-GCM)
   * @param decryptionKeyId The key ID ("default" or a named key ID)
   * @return The decrypted payload (binary data)
   */
  decryptPayload(encryptedPayload: Uint8Array, decryptionKeyId: string): Promise<Uint8Array>;

  /**
   * Get the current user ID for the tenant.
   * This provides user context for operations that need to know which user is performing them.
   * Used for signing document changes.
   * 
   * @return The current user's public user ID (always set, never null)
   */
  getCurrentUserId(): Promise<PublicUserId>;

  /**
   * Sign a payload with the current user's signing private key.
   * This is used by MindooDB operations (like changeDoc) to sign document changes.
   * The signature proves authenticity and integrity of the payload.
   * 
   * @param payload The payload to sign (binary data)
   * @return The signature (Ed25519 signature as Uint8Array)
   */
  signPayload(payload: Uint8Array): Promise<Uint8Array>;

  /**
   * Sign a payload with a specific signing key pair.
   * This is used for operations that need to sign with a different key than the current user's,
   * such as directory operations that must be signed with the administration key.
   *
   * After signing, the signature is verified against `signingKeyPair.publicKey`.
   * A mismatch (claimed admin PEM + unrelated private key) throws — this is what
   * keeps admin-only directory writes from succeeding locally when the wrong
   * identity is supplied.
   *
   * @param payload The payload to sign (binary data)
   * @param signingKeyPair The signing key pair to use (Ed25519)
   * @param password The password to decrypt the signing private key
   * @return The signature (Ed25519 signature as Uint8Array)
   * @throws when the decrypted private key does not correspond to `publicKey`
   */
  signPayloadWithKey(
    payload: Uint8Array,
    signingKeyPair: SigningKeyPair,
    password: string
  ): Promise<Uint8Array>;

  /**
   * Sign application-supplied bytes under an allowlisted domain, signing
   * `utf8(domain) || 0x00 || statement`.
   *
   * The only sanctioned way to have the identity key sign content an
   * application chose. The domain prefix keeps such bytes disjoint from the
   * store-entry and auth-challenge layouts, so a signature obtained here cannot
   * be replayed as either (see `crypto/DomainStatement.ts`).
   *
   * @param domain One of `SIGNING_DOMAINS`; anything else is rejected.
   * @param statement Canonical statement bytes.
   * @return The Ed25519 signature over the domain-prefixed bytes.
   */
  signDomainStatement(domain: string, statement: Uint8Array): Promise<Uint8Array>;

  /**
   * Make a key with which this device fetches new entries while the app is in
   * the background and the password is not at hand, see `fetchInBackground`.
   * It only reads, entries stay encrypted, and removing the device ends it.
   * Renew it whenever the app is open: it expires after 30 days by default.
   */
  createFetchKey(options?: CreateFetchKeyOptions): Promise<FetchKey>;

  /**
   * Verify a domain-separated statement signature against a named public key.
   *
   * Does not consult the directory: whether that key is *currently trusted* is
   * a separate question from whether it made this signature, and an evidence
   * verifier legitimately asks only the second one.
   */
  verifyDomainStatement(
    domain: string,
    statement: Uint8Array,
    signature: Uint8Array,
    publicKeyPem: string,
  ): Promise<boolean>;

  /**
   * Verify a signature for a payload with a public key.
   *
   * @param payload The payload to verify the signature for (binary data)
   * @param signature The signature to verify (Ed25519 signature as Uint8Array)
   * @param publicKey The public key to verify the signature with (Ed25519, PEM format)
   * @return True if the signature is valid, false otherwise
   */
  verifySignature(payload: Uint8Array, signature: Uint8Array, publicKey: string): Promise<boolean>;

  /**
   * Verify a store entry's author signature, version-aware (audit finding #5).
   *
   * Confirms the author key is trusted, then verifies the strong metadata-binding
   * `metadataSignature` when present (v2+) or falls back to the legacy `signature`
   * over the ciphertext for v1/legacy entries. Also re-verifies that
   * `SHA-256(encryptedData) === contentHash` so a relay cannot serve bytes that
   * disagree with the signed/hashed metadata.
   *
   * @param entry The entry metadata (must include signature fields)
   * @param encryptedData The entry's encrypted payload bytes
   * @return True if the entry is authentic and intact, false otherwise
   */
  verifyEntrySignature(
    entry: StoreEntryMetadata,
    encryptedData: Uint8Array,
    options?: { dbId?: string },
  ): Promise<boolean>;

  /**
   * Method to open the directory for this tenant
   *
   * @return The directory
   */
  openDirectory(): Promise<MindooTenantDirectory>;

  /**
   * Check whether an admin has requested a remote wipe of this device and, if
   * so, delete the entire local tenant (docs/accesscontrol.md §6.5). Returns
   * true if a wipe was applied. Sync the directory first so the latest directive
   * is visible. Optional: not all tenant implementations support remote wipe.
   */
  checkAndApplyRemoteWipe?(): Promise<boolean>;

  /**
   * Delete all local data for this tenant from the device (docs/accesscontrol.md
   * §6.5): every local database (directory + data), this tenant's KeyBag keys,
   * and in-memory caches. Other tenants on the device are untouched. Optional.
   *
   * @param additionalDbIds Optional extra local database ids to wipe.
   */
  wipeLocalTenant?(additionalDbIds?: string[]): Promise<void>;

  /**
   * Opens a database for this tenant.
   * Creates the database if it doesn't exist.
   *
   * @param id The ID of the database
   * @param options Optional configuration including store options and adminOnlyDb flag
   * @return The database instance
   */
  openDB(id: string, options?: OpenDBOptions): Promise<MindooDB>;

  /**
   * Closes an open database: waits for its background work, drops the
   * instance from the tenant and, for a live database, flushes its cached
   * state (document cache, summary, full-text and filing indexes) and
   * detaches it from the CacheManager, so a later {@link openDB} restores it
   * instead of rebuilding. With `ephemeral: true` it closes the instance an
   * `openDB(id, { ephemeral: true })` returned (see
   * {@link OpenStoreOptions.ephemeral}); its in-memory stores can then be
   * garbage collected and the next ephemeral open starts empty.
   *
   * The closed instance must not be used afterwards; later opens return a
   * new one. Time-travel instances are not affected (see
   * `purgeTimeTravelCache`). The directory cannot be closed.
   *
   * @returns false when no such instance was open. Optional.
   */
  closeDB?(id: string, options?: CloseDBOptions): Promise<boolean>;

  /**
   * Ids of the documents that admin-signed purge requests in the tenant
   * directory removed from database `dbId` (docs/accesscontrol.md §13), as
   * known to the local directory replica. `MindooDB.pullChangesFrom` refuses
   * incoming entries of these documents; listeners that accept pushed entries
   * from peers should do the same. Always empty for the directory itself.
   */
  getPurgedDocumentIds(dbId: string): Promise<ReadonlySet<string>>;

  /**
   * List the time-travel cutoff dates (epoch milliseconds, ascending) for
   * which persisted cache records exist for the given database — i.e. every
   * cutoff a previous `openDB` with `persistTimeTravelCache: true` left
   * behind. Useful for cache-lifecycle housekeeping: callers can enumerate
   * the persisted cutoffs and {@link purgeTimeTravelCache} the ones no
   * longer referenced, without having to track the dates themselves.
   * Optional so alternative tenant implementations may omit it.
   */
  listTimeTravelCacheDates?(dbId: string): Promise<number[]>;

  /**
   * Remove every persisted cache record of a time-travel snapshot
   * (`openDB` with `timeTravelDate` + `persistTimeTravelCache`): the
   * materialized-document cache, metadata checkpoint, summary buckets,
   * full-text records, and any virtual-view state persisted under the
   * cutoff-scoped prefix. A still-open snapshot instance for the cutoff is
   * detached from the CacheManager and evicted from the tenant's database
   * cache first, so no later flush can resurrect the purged records.
   *
   * Callers that persist time-travel caches (see
   * {@link OpenDBOptions.persistTimeTravelCache}) own the lifecycle and
   * call this when the cutoff is no longer referenced — e.g. the app
   * configuration holding the date was deleted or its date changed.
   * Optional so alternative tenant implementations may omit it.
   */
  purgeTimeTravelCache?(dbId: string, timeTravelDate: number | Date | string): Promise<void>;

  /**
   * Start a new draft of this tenant (docs/drafts.md). Databases opened
   * through the draft write into a local overlay that no sync reads; the
   * live databases stay unchanged until {@link MindooDraft.commit}. A tenant
   * can have any number of drafts at once; each keeps its own overlay and
   * caches.
   */
  createDraft?(options?: { label?: string }): Promise<MindooDraft>;

  /** The drafts this device holds for this tenant, oldest first. */
  listDrafts?(): Promise<MindooDraftInfo[]>;

  /** A draft by id, or `null` when it ended (committed or discarded) or never existed here. */
  openDraft?(draftId: string): Promise<MindooDraft | null>;

  /** The newest draft of this tenant, or a new one when there is none. */
  startDraft?(options?: { label?: string }): Promise<MindooDraft>;

  /** The newest draft of this tenant, or `null` (see {@link listDrafts}). */
  getActiveDraft?(): Promise<MindooDraft | null>;

  /**
   * Replay any pending local KeyBag mutations and refresh open live
   * databases so document visibility matches the current key set.
   *
   * Implementations must be idempotent and safe to call concurrently.
   * The optional shape allows alternative tenant implementations (e.g.
   * server-side, test doubles) to omit visibility reconciliation when it
   * is not applicable.
   */
  reconcileKeyBagChanges?(): Promise<void>;

  /**
   * Reconcile this tenant's local KeyBag against the directory head for the
   * current user (docs/accesscontrol.md §13): remove revoked key ids and import
   * the key versions pushed to the user. The RSA-OAEP decryption key is sourced
   * from the tenant's own session, so callers never supply a key. Best-effort
   * and idempotent; safe to call on every directory bring-up / pull. Optional so
   * alternative tenant implementations (server-side, test doubles) may omit it.
   *
   * @returns The key ids imported and removed.
   */
  reconcileKeyDistributionsForCurrentUser?(): Promise<{
    imported: string[];
    removed: string[];
    adoptedUsername?: string;
  }>;

  /**
   * Return whether the current KeyBag can resolve the given document
   * encryption key id. Implementations must not throw when the key is
   * missing; they should return `false` instead so callers can use the
   * result as a guard before attempting decryption.
   */
  hasDecryptionKey?(decryptionKeyId: string): Promise<boolean>;
  rememberSealedGenerations?(
    keyId: string,
    generations: Uint8Array[],
    block?: import("./userkeys/sealedTypes").EntryRecipients,
    epochs?: number[],
  ): void;
  getSealedGenerations?(keyId: string): Uint8Array[];
  /** The cached series with its epochs, newest first. */
  getSealedSeries?(keyId: string): Array<{ epoch: number; key: Uint8Array }>;
  /** True when some generation of the series is not held (joined without the history). */
  isPartialSealedSeries?(keyId: string): boolean;
  /**
   * Which keys this session can open sealed recipient wraps with (User-Key
   * generations, device key, deposit keys), as an opaque stamp. It changes
   * when one arrives, for instance the User-Key after this device was
   * approved, so a database can look again at sealed documents it could not
   * open before (`BaseMindooDB.recheckInaccessibleSealedDocuments`).
   */
  getSealedUnwrapKeyStamp?(): Promise<string>;
  /**
   * Fingerprints of the keys behind {@link getSealedUnwrapKeyStamp}, to match
   * against the `keyFingerprint` of recipient wraps without trying to unwrap.
   * `null` when they are not all known (a device still waiting for the
   * User-Key opens with its local pair, whose fingerprint is not tracked).
   */
  getSealedUnwrapFingerprints?(): Promise<ReadonlySet<string> | null>;
  /** True while a partial series was not yet completed from the key document's whole history. */
  needsDeepSealedIngest?(keyId: string): boolean;
  ingestSealedRecipients?(
    keyId: string,
    recipients: import("./userkeys/sealedTypes").EntryRecipients,
  ): Promise<void>;
  /**
   * Seal `value` to people (published User-Keys) or devices, to store it as a
   * field of a document encrypted with another key, e.g. `$publicinfos`
   * (see `SealedValue`). Includes the current user unless
   * `options.includeSelf` is false.
   */
  /** The grant (`grantaccess` id) this device acts under: `<grantDocId>` of the own personal databases. */
  getOwnGrantDocId?(): Promise<string | null>;
  /**
   * Publish this person's delegation record (docs/accesscontrol.md §6.11,
   * "Delegation"): delegates and their rights, and the deposit keys. Fields
   * left out are kept from the previous record.
   */
  /**
   * A symmetric key for a document shared with a guest through a read ticket
   * (docs/accesscontrol.md §6.14): kept in the key bag under `keyId`, returned
   * once as `contentKey` (base64url) for the link.
   */
  createGuestShareKey?(): Promise<{ keyId: string; contentKey: string }>;
  /**
   * Put a guest share key another device made into this device's KeyBag (a
   * team member updates a guest folder: the key comes from a record only the
   * team reads). `keyId` must start with `gshare_`; `contentKey` is the
   * base64url key from {@link createGuestShareKey}.
   */
  importGuestShareKey?(keyId: string, contentKey: string): Promise<void>;
  publishPersonalShares?(input: {
    depositKeys?: Record<string, import("./personalShares").PersonalShareDepositKey>;
    delegates?: import("./personalShares").PersonalShareDelegate[];
  }): Promise<import("./personalShares").PersonalSharesRecord>;
  /** This person's current delegation record, or null. */
  getOwnPersonalShares?(): Promise<import("./personalShares").PersonalSharesRecord | null>;
  /**
   * Publish the deposit keys of a team mailbox (`tmail_`, `tcal_`) the current
   * user is a member of (docs/accesscontrol.md §6.11, "Team databases"). Keys
   * left out are kept from the current record.
   */
  publishTeamShares?(
    mailboxId: string,
    depositKeys: Record<string, import("./personalShares").PersonalShareDepositKey>,
  ): Promise<import("./teamShares").TeamSharesRecord>;
  sealValue?(
    value: Uint8Array,
    recipients: import("./userkeys/sealedTypes").RecipientSpec[],
    options?: import("./userkeys/sealedTypes").RecipientOptions,
  ): Promise<import("./userkeys/sealedValues").SealedValue>;
  /** Open a `SealedValue` with this identity's keys; null when not a recipient. */
  openSealedValue?(sealed: import("./userkeys/sealedValues").SealedValue): Promise<Uint8Array | null>;
  /** Deposit keys (userkeys/depositKeys.ts): session-only private halves by fingerprint. */
  registerDepositUnwrapKey?(fingerprint: string, privateKey: CryptoKey): void;
  unregisterDepositUnwrapKey?(fingerprint: string): boolean;
  hasDepositUnwrapKey?(fingerprint: string): boolean;
  /** Drop the cached generations of a sealed key series. */
  forgetSealedSeries?(keyId: string): void;
  ingestSealedFromEntries?(
    keyId: string,
    entries: Array<{ recipients?: import("./userkeys/sealedTypes").EntryRecipients; createdAt: number; entryType?: string }>,
    options?: { complete?: boolean },
  ): Promise<void>;

  /**
   * Return a stable, opaque fingerprint of the doc keys this tenant
   * currently has access to. The fingerprint must change whenever the
   * set of available doc keys changes for the tenant, and must be safe
   * to persist (no raw key material). Used by databases to skip
   * visibility reconciliation on warm starts when the KeyBag composition
   * has not changed since the last cache flush.
   */
  getDocKeyFingerprint?(): Promise<string>;

  /**
   * Creates a MindooDocSigner instance for signing and verifying document items.
   * The signer uses the tenant's cryptographic infrastructure for key management.
   * 
   * @param signKey The signing key pair to use for document item signatures
   * @return A MindooDocSigner instance configured with this tenant and the provided signing key
   */
  createDocSignerFor(signKey: SigningKeyPair): MindooDocSigner;

  /**
   * Get the crypto adapter for this tenant.
   * The crypto adapter provides access to the Web Crypto API (SubtleCrypto).
   * 
   * @return The crypto adapter
   */
  /**
   * Keyed hash (HMAC-SHA256, lowercase hex) of `data`, keyed with a subkey
   * derived from the symmetric key `decryptionKeyId` ("default" = tenant
   * key) for the given `purpose`. Everyone holding that key computes the
   * same value; anyone without it (e.g. a sync server) cannot link the
   * result to `data`. Used for deterministic, convergent document ids that
   * must not reveal what they are about — e.g. filing sidecars, whose id
   * would otherwise correlate with the filed document.
   *
   * @throws SymmetricKeyNotFoundError when the key is not in the key bag.
   */
  computeKeyedHash?(decryptionKeyId: string, purpose: string, data: string): Promise<string>;

  getCryptoAdapter(): CryptoAdapter;

  /**
   * Worker threads for bulk passes of this tenant's databases (the summary
   * build after a sync or a cold start), see `MaterializationPool`. `null`
   * keeps everything in the calling thread (the default).
   */
  setMaterializationPool?(pool: import("./materialize/pool").MaterializationPool | null): void;

  // ==================== Convenience Methods ====================

  /**
   * Approve a join request and produce a join response.
   * This orchestrates:
   * 1. Parsing the join request (object or mdb:// URI string)
   * 2. Registering the user in the tenant directory
   * 3. Exporting selected document keys, RSA-OAEP-wrapped to the requester
   * 4. Packaging everything into a JoinResponse (v3)
   *
   * @param joinRequest A JoinRequest object or a mdb://join-request/... URI string
   * @param options Options including admin key and optional server URL
   * @return A JoinResponse object, or a mdb://join-response/... URI string if format is "uri"
   */
  approveJoinRequest(joinRequest: JoinRequest | string, options: ApproveJoinRequestOptions & { format: "uri" }): Promise<string>;
  approveJoinRequest(joinRequest: JoinRequest | string, options: ApproveJoinRequestOptions): Promise<JoinResponse>;

  /**
   * Approve a delegated-admin request (docs/accesscontrol.md §6.13). Root admin
   * key only. Writes the `acl_adminkey_<fingerprint>` document and the
   * `tenantsetup` entry, and returns an admin response that wraps the tenant
   * `default` and `$publicinfos` keys to the new admin key.
   *
   * @param request An AdminRequest object or a mdb://admin-request/... URI string.
   * @param options The ROOT admin key and password, the admin's name (overrides the suggested one) and optional label, server URL and tenant label.
   * @returns The AdminResponse, or a mdb://admin-response/... URI string when `format` is "uri".
   */
  approveAdminRequest?(
    request: import("./uri/adminUri").AdminRequest | string,
    options: ApproveAdminRequestOptions,
  ): Promise<import("./uri/adminUri").AdminResponse | string>;

  /** Devices on this person's grant that still need a User-Key wrap. */
  listPendingUserKeyDevices?(): Promise<import("./userkeys/types").PendingUserKeyDevice[]>;
  listUserKeyDevices?(): Promise<import("./userkeys/types").UserKeyDeviceRow[]>;
  approveUserKeyDevice?(fingerprint: string): Promise<void>;
  declineUserKeyDevice?(fingerprint: string): Promise<void>;
  undoDeclineUserKeyDevice?(fingerprint: string): Promise<void>;
  rotateUserKey?(): Promise<void>;
  /**
   * Public half of this person's device self-grant key as held by this device
   * (docs/userkeys.md §9), for the admin to name in the grant. `null` while
   * this device holds none.
   */
  getDeviceSelfGrantPublicKey?(): Promise<string | null>;
  /** See `BaseMindooTenant.findPublishedDeviceSelfGrantKey` (docs/userkeys.md §9.4). */
  findPublishedDeviceSelfGrantKey?(
    username: string,
  ): Promise<import("./userkeys/selfGrantKeyRecord").SelfGrantKeyRecord | null>;
  /**
   * Certify another device of this person with their device self-grant key
   * (docs/userkeys.md §9.6) and wrap the User-Key to it. Requires
   * `deviceSelfGrant` on the person's grant.
   */
  issueDeviceCertificate?(
    device: { signingPublicKey: string; encryptionPublicKey: string },
    label?: string,
  ): Promise<{ docId: string; certificate: import("./userkeys/deviceCertificate").DeviceCertificatePayload }>;
  /** Withdraw an own device certificate by device fingerprint or document id. */
  revokeOwnDeviceCertificate?(fingerprint: string): Promise<number>;
  listOwnDeviceCertificates?(): Promise<
    Array<{
      docId: string;
      fingerprint: string;
      certificate: import("./userkeys/deviceCertificate").DeviceCertificatePayload;
    }>
  >;
  /**
   * Name recovery contacts (docs/userkeys.md §12): any two of them can later
   * help this person onto a new device. Needs device self-grant. Replaces an
   * earlier setup and withdraws its rescue device.
   */
  setupRecoveryContacts?(
    contacts: string[],
    options?: import("./recovery/RecoveryContactsManager").SetupRecoveryContactsOptions,
  ): Promise<import("./recovery/RecoveryContactsManager").SetupRecoveryContactsResult>;
  /** This person's current recovery contacts, or `null`. */
  getRecoveryContactsSetup?(): Promise<import("./recovery/RecoveryContactsDocument").RecoveryContactsSetup | null>;
  /** Remove the recovery contacts and withdraw the rescue device. */
  removeRecoveryContacts?(options?: { withdrawRescueDevices?: string[] }): Promise<number>;
  /** People who named this person as a recovery contact. */
  listRecoveryContactRequests?(): Promise<import("./recovery/RecoveryContactsManager").RecoveryContactRequest[]>;
  /** This contact's share for `person` (username or setup id), as a plaintext package. */
  createRecoveryHelperPackage?(
    person: string,
    options?: { serverUrl?: string },
  ): Promise<import("./recovery/recoveryPackage").RecoveryHelperPackage>;
  /** Whether this device holds the granted self-grant key (docs/userkeys.md §9.6). */
  canIssueDeviceCertificates?(): Promise<boolean>;
  /** Signing keys of every verified rescue device in the tenant, by person. */
  listRescueDeviceSigningKeys?(): Promise<Array<{ username: string; signingPublicKey: string }>>;
  /**
   * A new paper rescue device for a printed recovery sheet (docs/userkeys.md
   * §12.8): certified like any device, its secret goes onto the sheet. Earlier
   * paper rescue devices of this person are withdrawn. Needs device self-grant.
   */
  createPaperRescueDevice?(options?: {
    label?: string;
    allowAdminApproval?: boolean;
  }): Promise<import("./recovery/PaperRescueDevice").CreatePaperRescueResult>;
  /**
   * Wrap the User-Key to own admin-approved rescue devices on the grant
   * (docs/userkeys.md §12.9). Also runs after every `reconcileUserKeys`.
   */
  approveOwnRescueDevices?(): Promise<number>;
  /** Where the rescue device of the recovery contacts / the newest paper sheet stands. */
  getRecoveryContactsStatus?(): Promise<import("./recovery/RecoveryContactsManager").RescueDeviceStatus | null>;
  getPaperRescueStatus?(): Promise<import("./recovery/RecoveryContactsManager").RescueDeviceStatus | null>;
  /**
   * How well this person's User-Key is protected against losing devices
   * (docs/recovery.md §7).
   */
  getRecoveryProtectionState?(): Promise<import("./recovery/recoveryProtection").RecoveryProtectionState>;
  /** This person's paper rescue devices (public half). */
  listPaperRescueDevices?(): Promise<import("./recovery/PaperRescueDevice").PaperRescueRecord[]>;
  /** Withdraw every paper rescue device of this person. */
  removePaperRescueDevices?(): Promise<number>;
  /**
   * Split an administrator key among this person's own devices
   * (docs/userkeys.md §13): any two of them, or one with the returned
   * emergency code, open it. Sharing again replaces the secret, which makes
   * every earlier part and code worthless.
   */
  shareAdminKey?(input: import("./recovery/SharedAdminKeyManager").ShareAdminKeyInput): Promise<import("./recovery/SharedAdminKeyManager").ShareAdminKeyResult>;
  /** This person's administrator keys in parts (the newest per administrator). */
  listSharedAdminKeys?(): Promise<import("./recovery/SharedAdminKeyManager").SharedAdminKey[]>;
  /** The devices that have a part of a shared administrator key. */
  listAdminKeyPartHolders?(docId: string): Promise<import("./recovery/SharedAdminKeyManager").AdminKeyPartHolder[]>;
  /**
   * Give one more own device a part. Only for a device the person has just
   * added knowingly (docs/userkeys.md §13.4).
   */
  giveAdminKeyPart?(docId: string, secret: string, deviceFingerprint: string): Promise<void>;
  /** Publish the part this device already has of a secret kept with `shareAdminKey({ keepSecret: true })`. */
  saveOwnAdminKeyPart?(docId: string, part: import("./recovery/adminKeyParts").AdminKeyPart): Promise<void>;
  /** This device's part, or `null`. */
  getOwnAdminKeyPart?(docId: string): Promise<import("./recovery/adminKeyParts").AdminKeyPart | null>;
  /** The secret from this device's part and another one, checked against the identity. */
  openSharedAdminKey?(docId: string, otherPart: import("./recovery/adminKeyParts").AdminKeyPart): Promise<string>;
  /** Ask the person's other devices for a part. Only the returned object can read the answer. */
  requestAdminKeyPart?(docId: string, reason: string): Promise<import("./recovery/SharedAdminKeyManager").PendingAdminKeyRequest>;
  /** Requests of the person's other devices this device can answer. */
  listAdminKeyPartRequests?(): Promise<import("./recovery/SharedAdminKeyManager").AdminKeyPartRequest[]>;
  /** Answer a request, after the person at this device decided. */
  answerAdminKeyPartRequest?(requestId: string, allow: boolean): Promise<void>;
  /** Whether another device has answered. */
  readAdminKeyPartAnswer?(request: import("./recovery/SharedAdminKeyManager").PendingAdminKeyRequest): Promise<import("./recovery/SharedAdminKeyManager").AdminKeyPartAnswer>;
  /** Delete a request and its answers. */
  withdrawAdminKeyPartRequest?(request: import("./recovery/SharedAdminKeyManager").PendingAdminKeyRequest): Promise<void>;
  reconcileUserKeys?(options?: { allowSelfCreate?: boolean }): Promise<import("./userkeys/types").UserKeyEnrollmentStatus>;
  getUserKeyEnrollmentStatus?(): Promise<import("./userkeys/types").UserKeyEnrollmentStatus>;
  noteUserDirectoryFetched?(): void;
  noteUserDirectoryFetchFailed?(error: unknown): void;
  ensureLocalUserKeyPair?(): Promise<void>;
  getUserKeyManager(): import("./userkeys/UserKeyManager").UserKeyManager;
  isDatabaseOpen?(dbId: string): boolean;
  isDatabaseReady?(dbId: string): boolean;
  scheduleUserKeyReconcile?(): void;
  reconcileUserKeysSafe?(): Promise<void>;

  /**
   * Publish (register) this tenant on a MindooDB server.
   * Sends an HTTP POST to the server's /admin/register-tenant endpoint
   * with the admin public keys and optional initial users.
   *
   * @param serverUrl The base URL of the MindooDB server (e.g. "http://localhost:3000")
   * @param options Optional API key and users to register
   */
  publishToServer(serverUrl: string, options?: PublishToServerOptions): Promise<void>;

  /**
   * Create a remote store connected to a MindooDB server, ready for sync.
   * This orchestrates:
   * 1. Creating an HttpTransport pointed at the server
   * 2. Creating a ClientNetworkContentAddressedStore with the current user's keys
   * 3. Returning the store for use with pullChangesFrom/pushChangesTo
   *
   * @param serverUrl The base URL of the MindooDB server (e.g. "http://localhost:3000")
   * @param dbId The database ID to connect to (e.g. "todos")
   * @param storeKind The store kind to connect to (e.g. StoreKind.docs or StoreKind.attachments)
   * @return A ContentAddressedStore connected to the remote server
   */
  connectToServer(
    serverUrl: string,
    dbId: string,
    storeKind?: StoreKind,
    options?: ConnectToServerOptions,
  ): Promise<ContentAddressedStore>;
}

// Re-export ContentAddressedStore and ContentAddressedStoreFactory from appendonlystores
export type {
  ContentAddressedStore,
  ContentAddressedStoreFactory,
  CreateStoreResult,
  OpenStoreOptions,
  StoreCompactionStatus,
  StoreScanCursor,
  StoreScanFilters,
  StoreScanResult,
  StoreIdBloomSummary,
  StoreHead,
  RejectedPutEntry,
  PutEntriesAck,
  AttachmentReadPlanOptions,
  AttachmentReadPlanChunk,
  AttachmentReadPlan,
  MaterializationPlanOptions,
  MaterializationPlanDiagnostics,
  DocumentMaterializationPlan,
  DocumentMaterializationBatchPlan,
} from "./appendonlystores/types";

export { StoreKind } from "./appendonlystores/types";

/**
 * The type of entry stored in the ContentAddressedStore.
 * Entry types are prefixed to indicate their domain:
 * - doc_* entries are for Automerge document operations
 * - attachment_* entries are for file attachment storage
 */
export type StoreEntryType = 
  | "doc_create"      // Document creation (first Automerge change)
  | "doc_change"      // Document modification (subsequent Automerge changes)
  | "doc_snapshot"    // Automerge snapshot for performance optimization
  | "doc_delete"      // Document deletion (tombstone entry)
  | "doc_undelete"    // Document undeletion (lifecycle entry)
  | "pending_attachment_upload" // Local recovery ledger for incomplete attachment uploads
  | "attachment_chunk"; // File attachment chunk

/**
 * A single entry in {@link StoreEntryMetadata.attachmentRefs}: a reference to one
 * attachment the document holds as of a given revision. Carries just enough for a
 * keyless server to act:
 * - {@link lastChunkId} resolves the full chunk chain via `resolveDependencies()`
 *   (liveness / GC / tiering),
 * - {@link size} enables size/average statistics without fetching chunk payloads.
 */
export interface StoreEntryAttachmentRef {
  /** Unique id of the attachment instance (UUID7), as in `AttachmentReference`. */
  attachmentId: string;
  /** Entry id of the attachment's last chunk; head of the chunk dependency chain. */
  lastChunkId: string;
  /** Total attachment size in bytes (mirrors `AttachmentReference.size`). */
  size: number;
}

/**
 * Metadata for entries stored in the ContentAddressedStore.
 * This contains all information except the actual encrypted payload,
 * making it efficient for synchronization negotiations.
 */
/** A document's signed and decrypted changes, from `MindooDB.getDocumentPayloads()`. */
export interface MindooDocumentPayloads {
  docId: string;
  /** Automerge changes in store order (`Automerge.loadIncremental` each, or `applyChanges` in slices). */
  changes: Uint8Array[];
  /** The key a lifecycle change for this document is encrypted with. */
  decryptionKeyId: string;
  /** The document's current Automerge heads; a lifecycle change builds on exactly these. */
  heads: string[];
  /** What loading it costs (`estimateDocumentLoad`), or null when a change could not be read. */
  estimate: import("./documentLoadGuard").DocumentLoadEstimate | null;
}

export interface StoreEntryMetadata {
  /**
   * The type of this entry, indicating what kind of data it contains.
   */
  entryType: StoreEntryType;

  /**
   * Unique identifier for this entry (primary key in the store).
   * - For doc_* entries: "<docId>_d_<depsFingerprint>_<automergeHash>"
   * - For attachment_chunk: "<docId>_a_<attachmentId>_<chunkObjectId>"
   * 
   * The structured ID format enables:
   * - Guaranteed uniqueness across documents
   * - Efficient prefix-based queries
   * - Debugging visibility into entry relationships
   */
  id: string;

  /**
   * SHA-256 hash of the encryptedData.
   * Used for integrity verification and storage-level deduplication.
   * Multiple entries can share the same contentHash (same bytes on disk).
   */
  contentHash: string;

  /**
   * The ID of the document this entry is associated with (UUID7 format).
   * For attachment chunks, this links the chunk to its parent document.
   */
  docId: string;

  /**
   * IDs of entries this entry depends on.
   * - For doc_* entries: Entry IDs of Automerge dependencies
   * - For attachment_chunk: Previous chunk's entry ID (enables append-only file growth)
   */
  dependencyIds: string[];

  /**
   * Optional causal coverage heads for snapshot entries.
   * For `doc_snapshot`, this lists the Automerge head hashes represented by the snapshot.
   * For other entry types this should be undefined.
   */
  snapshotHeadHashes?: string[];

  /**
   * Optional entry IDs corresponding to the snapshot heads.
   * This allows stores to plan replay using metadata only, without decrypting payloads.
   * For non-snapshot entries this should be undefined.
   */
  snapshotHeadEntryIds?: string[];

  /**
   * The timestamp when this entry was created (milliseconds since Unix epoch).
   */
  createdAt: number;

  /**
   * Monotonic store-local insertion order assigned when the entry becomes
   * visible in a specific replica.
   *
   * This is distinct from `createdAt`:
   * - `createdAt` captures author/origin time and is stable across replicas
   * - `receiptOrder` captures local receipt/persistence order and may differ
   *   between replicas
   *
   * Stores may omit this on pre-migration metadata, but `scanEntriesSince()`
   * must only return cursors built from entries that have a concrete value.
   */
  receiptOrder?: number;

  /**
   * Attachment id associated with attachment chunks or pending upload ledgers.
   * For historical safety, cleanup only acts on pending upload ledgers that
   * prove an attachment never reached a committed document revision.
   */
  attachmentId?: string;

  /**
   * Attachment ids committed by this document entry. Used by local recovery to
   * distinguish never-committed uploads from attachments required by history.
   */
  attachmentIds?: string[];

  /**
   * Full snapshot of all attachments the document references AS OF this revision
   * (`doc_create`/`doc_change`/`doc_snapshot`; `doc_undelete` restores the set).
   * Empty/absent means "no live attachments" (and `doc_delete` writes an empty
   * set, since a deleted document is no longer active).
   *
   * Unlike {@link attachmentIds} (an add-only, by-id local recovery hint, written
   * only on the first entry of a change), this is the complete set of references
   * after removals/appends are merged, written on every produced document entry.
   *
   * It is bound into {@link metadataSignature} (see `crypto/EntrySignature.ts`),
   * so a relay cannot rewrite it. This lets a sync server WITHOUT decryption keys
   * determine which `attachment_chunk` chains are still live (GC/tiering, by
   * traversing dependencies from each {@link StoreEntryAttachmentRef.lastChunkId})
   * and compute storage statistics without decrypting content.
   */
  attachmentRefs?: StoreEntryAttachmentRef[];

  /**
   * Start timestamp for `pending_attachment_upload` recovery ledgers.
   */
  uploadStartedAt?: number;

  /**
   * The public signing key of the user who created this entry (Ed25519, PEM format).
   * Used for signature verification and audit trails.
   */
  createdByPublicKey: string;

  /**
   * The ID of the symmetric key used to encrypt this entry.
   * "default" means tenant encryption key (all tenant members can decrypt).
   * Other IDs refer to named symmetric keys (only users with that key can decrypt).
   */
  decryptionKeyId: string;

  /**
   * The signature of the entry (signed with the user's signing key over the encrypted data).
   * This allows signature verification without decryption.
   *
   * NOTE: this LEGACY signature covers ONLY the encrypted payload bytes, so it
   * does not authenticate the cleartext metadata fields. New writers additionally
   * populate {@link metadataSignature} (which binds the metadata) but keep this
   * field for backward/forward interop with v1 readers.
   */
  signature: Uint8Array;

  /**
   * Ed25519 author signature over the canonical, versioned, length-prefixed
   * metadata layout defined in `crypto/EntrySignature.ts`. Unlike {@link signature}
   * it binds `entryType`, `id`, `docId`, `decryptionKeyId`, `createdAt`,
   * `dependencyIds`, `contentHash` and `createdByPublicKey`, preventing metadata
   * tampering on un-witnessed/legacy entries (audit finding #5).
   *
   * Absent on v1/legacy entries written before this field existed; verifiers
   * fall back to {@link signature} when it is missing (backward compatible).
   */
  metadataSignature?: Uint8Array;

  /**
   * Set on entries produced by copying a document into another database with
   * `mode: "history"` and re-authored signatures (see `copyDocumentTo`). Records
   * where the entry came from and who originally authored it, in a form a reader
   * can verify rather than merely trust.
   *
   * Bound into {@link metadataSignature} as a tagged trailing block (see
   * `crypto/EntrySignature.ts`), so a relay can neither attach, strip nor rewrite
   * it. Absent on every entry that is not the product of such a copy, in which
   * case the signing input is byte-identical to the original layout.
   *
   * Plain JSON by design (the signature inside is base64) so it survives the
   * on-disk, IndexedDB and network serializers without per-field binary handling.
   */
  provenance?: EntryProvenance;

  /**
   * Sealed-document recipient block (docs/userkeys.md §9.7). Present only on
   * entries that change the recipient set. Bound into `metadataSignature` as
   * tagged trailing block `0x03`.
   *
   * Plain JSON (wraps carry base64 ciphertext) so it survives the on-disk,
   * IndexedDB and network serializers without per-field binary handling. The
   * HTTP codec MUST include this field: dropping it on the wire makes the
   * server rebuild signing bytes without the recipients block and reject the
   * entry as an invalid author signature.
   */
  recipients?: import("./userkeys/sealedTypes").EntryRecipients;

  /**
   * Original size of the plaintext data before encryption (in bytes).
   * For doc_* entries: size of the Automerge binary change/snapshot
   * For attachment_chunk: size of the unencrypted chunk data
   */
  originalSize: number;

  /**
   * Size of the encrypted data (in bytes).
   * This is the size that will be transferred over the network or stored on disk.
   * Useful for download time estimation, storage space checks, and progress indicators.
   */
  encryptedSize: number;

  // --- Access control: witness receipt (see docs/accesscontrol.md §5) -------
  // These three fields form a "witness receipt": a signed attestation by a
  // trusted sync server that this entry was accepted into the tenant at a
  // specific time and satisfied the Tier 1 (identity) access policy at that
  // moment. They are absent on purely local, not-yet-synced entries and are
  // set ONCE by the first trusted witness, then never modified.

  /**
   * Time the entry was accepted into the tenant by a trusted witness
   * (milliseconds since Unix epoch, witness-local clock). Set once by the first
   * witness that accepts the entry; never modified on subsequent syncs.
   *
   * The "trusted time" of an entry — used for all access-control time-travel
   * evaluation — is `receivedAt` when present, otherwise `createdAt`.
   * See docs/accesscontrol.md §5.1 and §8.
   */
  receivedAt?: number;

  /**
   * Ed25519 public key (PEM) of the witness (sync server) that accepted and
   * stamped the entry. Receivers verify {@link receivedDateSignature} against
   * the tenant's trusted-witness list using this key. See docs/accesscontrol.md §5.1.
   */
  receivedByPublicKey?: string;

  /**
   * Ed25519 signature, produced by the witness identified by
   * {@link receivedByPublicKey}, over the canonical, versioned, length-prefixed
   * byte layout defined in docs/accesscontrol.md §5.2. The layout binds
   * `entryType`, `dbid`, `contentHash`, `id`, `docId`, `decryptionKeyId`,
   * `createdAt`, `createdByPublicKey`, `receivedAt` and `receivedByPublicKey`,
   * so the receipt cannot be transplanted onto a different entry, database, or
   * operation type. See {@link buildWitnessSigningBytes}.
   */
  receivedDateSignature?: Uint8Array;

  /**
   * The timestamping scheme that produced this receipt (the issuing
   * {@link TimestampProvider}'s `kind`), e.g. `"ed25519-witness"`. Lets a
   * receiver route the receipt to the right verifier once more than one scheme
   * exists (e.g. an RFC 3161 TSA, docs/accesscontrol.md §13).
   *
   * Absence means the default/legacy Ed25519 witness scheme — entries stamped
   * before this field existed carry no value. It is intentionally NOT bound
   * into {@link receivedDateSignature}: a tampered tag merely routes to the
   * wrong verifier, which then fails verification (a denial, not a forgery).
   */
  receiptScheme?: string;

  /**
   * Writer-era version of this store entry, set to {@link CURRENT_STORE_ENTRY_VERSION}
   * by the writer that created it. Its presence is a safe discriminator between
   * pre-witness legacy entries and witness-aware entries:
   *
   * - **Absent (legacy / pre-feature):** the entry was written before the
   *   witness era. Its trusted time is stable at {@link createdAt} when
   *   un-witnessed — it was already synced within the tenant and will never
   *   receive a {@link receivedAt}.
   * - **Present (witness-era):** the entry was written by a witness-aware
   *   client. While un-witnessed its trusted time stays provisional at the
   *   wall-clock `now` (it is "waiting to be pushed" and will eventually be
   *   witnessed), so it cannot claim a historical time slot.
   *
   * See {@link entryTrustedTime} / {@link isProvisional}. Like
   * {@link receiptScheme}, this is intentionally NOT bound into
   * {@link receivedDateSignature} (it describes the local writer, not the
   * witness attestation, and keeps existing receipts stable).
   */
  entryVersion?: number;
}

/**
 * Version stamped onto every newly created store entry's {@link StoreEntryMetadata.entryVersion}.
 * Marks the entry as written in the witness-aware era; see that field for the
 * trusted-time semantics its presence/absence selects.
 */
export const CURRENT_STORE_ENTRY_VERSION = 2;

/**
 * A complete entry stored in the ContentAddressedStore.
 * Extends StoreEntryMetadata with the actual encrypted payload.
 */
export interface StoreEntry extends StoreEntryMetadata {
  /**
   * The encrypted binary payload data.
   * - For doc_create/doc_change/doc_delete/doc_undelete: Encrypted Automerge change bytes
   * - For doc_snapshot: Encrypted Automerge snapshot bytes
   * - For attachment_chunk: Encrypted file chunk data
   * 
   * The IV and authentication tag are embedded within this data.
   */
  encryptedData: Uint8Array;
}

/**
 * Reference to an attachment stored in the attachment store.
 * This metadata is stored in the document's _attachments array.
 */
export interface AttachmentReference {
  /**
   * Unique identifier for this attachment instance (UUID7 format)
   */
  attachmentId: string;
  
  /**
   * Original filename of the attachment
   */
  fileName: string;
  
  /**
   * MIME type of the attachment (e.g., "application/pdf", "image/png")
   */
  mimeType: string;
  
  /**
   * Total size of the attachment in bytes
   */
  size: number;
  
  /**
   * Entry ID of the last chunk in the attachment store.
   * Used for dependency resolution to traverse all chunks.
   */
  lastChunkId: string;
  
  /**
   * The key ID used to encrypt attachment chunks.
   * Same as the document's decryptionKeyId ("default" or named key).
   */
  decryptionKeyId: string;
  
  /**
   * Timestamp when the attachment was added (milliseconds since Unix epoch)
   */
  createdAt: number;
  
  /**
   * Public signing key of the user who created this attachment (Ed25519, PEM format)
   */
  createdBy: string;

  // ---------------------------------------------------------------------------
  // Optional extraction result (docs/fulltext-search.md): plain text extracted
  // from the attachment content (e.g. OCR), persisted next to the attachment
  // it belongs to and synced with the document. Written exclusively through
  // MindooDoc.setAttachmentExtractedText() inside changeDoc(); removing the
  // attachment removes the text with it. The full-text index feeds persisted
  // text into the synthetic `_attachments` search field without running any
  // extractor. Excluded from the slim summary projection (only a
  // hasExtractedText flag is projected).
  // ---------------------------------------------------------------------------

  /**
   * Plain text extracted from the attachment content (capped at
   * {@link ATTACHMENT_EXTRACTED_TEXT_MAX_CHARS}).
   */
  extractedText?: string;

  /** Outcome of the last extraction attempt for this attachment. */
  extractionStatus?: AttachmentExtractionStatus;

  /**
   * Identifier of the extraction engine/config that produced the result
   * (e.g. "tesseract.js@7:deu+eng"). Lets services re-extract when the
   * engine or language set changes.
   */
  extractionEngine?: string;

  /** Timestamp of the last extraction attempt (ms since Unix epoch). */
  extractedAt?: number;
}

/**
 * Outcome of an attachment text extraction attempt (see
 * {@link MindooDoc.setAttachmentExtractedText}). "failed"/"skipped" markers
 * are persisted so other devices do not retry a broken or deliberately
 * skipped attachment over and over.
 */
export type AttachmentExtractionStatus = "done" | "failed" | "skipped";

/**
 * Upper bound on persisted extracted text per attachment. The text lives
 * inside the synced CRDT document, so a single giant scan must not bloat
 * the document and every future sync delta.
 */
export const ATTACHMENT_EXTRACTED_TEXT_MAX_CHARS = 100_000;

export interface IncompleteAttachmentUploadReclaimResult {
  scannedLedgers: number;
  reclaimedUploads: number;
  reclaimedChunks: number;
  keptCommittedUploads: number;
  keptRecentUploads: number;
}

/**
 * Configuration for attachment handling in MindooDB.
 */
export interface AttachmentConfig {
  /**
   * Size of each attachment chunk in bytes.
   * Larger chunks mean fewer entries but higher memory usage.
   * Default: 256 * 1024 (256KB)
   */
  chunkSizeBytes?: number;
}

/**
 * Configuration for the in-memory document cache.
 */
export interface DocumentCacheConfig {
  /**
   * Maximum number of fully materialized documents kept in memory at once.
   * Dirty documents remain pinned until cache state has been flushed.
   * Default: 128
   */
  maxEntries?: number;

  /**
   * Number of upcoming documents to prefetch during changefeed iteration.
   * The window's entries are fetched from the store in a few byte-budgeted
   * calls instead of two or three per document, which is what makes a
   * changefeed pass over a network-backed store affordable.
   * Clamped to half of `maxEntries`, because a window that reaches further
   * ahead than the cache evicts what it just materialized.
   * Set to 0 to disable eager iteration prefetch.
   * Default: 32
   */
  iteratePrefetchWindowDocs?: number;

  /**
   * Maximum number of documents restored from the local cache store during
   * startup.  Prevents large cache checkpoints from rehydrating every
   * document into memory immediately.
   * Default: same as `maxEntries`
   */
  restoreLimit?: number;

  /**
   * Number of cached documents fetched per batch during the eager
   * startup restore (`restoreFromCache`). Each batch issues a single
   * `LocalCacheStore.getMany` call, so this knob trades transaction
   * overhead for transient memory pressure:
   *
   * - smaller values (e.g. 32-64) reduce peak memory at the cost of
   *   more cache-store transactions; sensible on memory-constrained
   *   targets (mobile, RN) or with very large average doc bodies (e.g.
   *   attachments-as-documents),
   * - larger values (e.g. 512-1024) amortise per-transaction overhead
   *   but hold more encrypted+decrypted byte buffers in memory at the
   *   same time.
   *
   * Has no effect when `restoreToL2` is `true` (no eager fill happens).
   * Has no effect on lazy L2 reads (`tryLoadFromL2`) or on the
   * background warmer, both of which load one document at a time.
   *
   * Default: 256 (~25 MB transient peak per batch at 50 KB/doc).
   */
  restoreBatchSize?: number;

  /**
   * When enabled, verifies after cache restore that the restored document
   * index still matches the underlying local store and rebuilds metadata if a
   * stale checkpoint is detected. Intended for troubleshooting sync/cache
   * inconsistencies because it adds an extra metadata scan during startup.
   * Default: false
   */
  reconcileRestoredIndexOnInit?: boolean;

  /**
   * When `true`, the persisted document cache is treated as the L2 tier
   * of an L1/L2 cache split: startup does **not** eagerly materialize
   * any cached documents into the in-memory L1 cache. Instead, the L2
   * payloads stay on disk and individual `getDocument()` calls pull
   * them in lazily via the L2 read path (which compares the persisted
   * `changeSeq + automergeHeads` against the live index, applies
   * deltas if stale, and then promotes to L1).
   *
   * This unlocks the "L2 much larger than L1" use case (e.g. 30k docs
   * persisted, 128 in RAM) without burning startup time and memory on
   * documents the user may never read.
   *
   * When `false` (the default), startup behavior is unchanged: cached
   * documents are eagerly loaded into L1 up to `restoreLimit`. Even in
   * eager mode the restore now uses the new batched `getMany` API to
   * amortize per-key transaction overhead.
   */
  restoreToL2?: boolean;

  /**
   * Tuning for the optional background L2 warmer.
   *
   * The warmer is started explicitly via `startBackgroundWarmer()` and
   * walks the in-memory document index, ensuring every doc has an
   * up-to-date L2 cache record (using the same `tryLoadFromL2` path
   * foreground reads use). It yields to the host runtime between
   * batches so it does not starve other work.
   */
  warmer?: DocumentCacheWarmerConfig;
}

/**
 * Cooperative scheduler used by the L2 background warmer to yield
 * between batches so it does not monopolize the event loop.
 *
 * The default implementation uses `setTimeout(0)` which works in both
 * Node and browsers. Embedders can plug in custom schedulers (e.g. one
 * that yields via `requestIdleCallback` in the browser, or that
 * coalesces yields with their own task queue).
 */
export interface WarmerScheduler {
  /**
   * Yield control back to the host runtime. The warmer will resume
   * processing once the returned promise resolves.
   */
  yield(): Promise<void>;
}

/**
 * Tuning options for the background L2 warmer.
 */
export interface DocumentCacheWarmerConfig {
  /**
   * Number of documents to process between scheduler yields. Smaller
   * values yield more often (better responsiveness on the foreground
   * thread, slightly higher per-doc overhead). Larger values run faster
   * but block the event loop in larger bursts.
   * Default: 50
   */
  batchSize?: number;

  /**
   * Custom scheduler implementation. Defaults to a `setTimeout(0)`-based
   * scheduler that works in any JavaScript runtime.
   */
  scheduler?: WarmerScheduler;
}

/**
 * Lifecycle phases for a background L2 warmer pass.
 *
 * - `warming`  - the warmer is actively processing documents; `processed`
 *                will continue to grow until it reaches `total`.
 * - `done`     - the warmer reached the end of its document snapshot; the
 *                pass terminated successfully.
 * - `cancelled`- the warmer observed an abort signal mid-pass and exited
 *                early. `processed` reflects how far it got; the
 *                remaining `total - processed` documents were not warmed.
 */
export type BackgroundWarmerPhase = "warming" | "done" | "cancelled";

/**
 * Snapshot of a background L2 warmer pass, suitable for driving a
 * progress UI.
 *
 * `total` is captured once at the start of the pass (a snapshot of
 * `index.length`); concurrent doc creations during the pass do not
 * grow `total` so the bar can advance monotonically toward 100%.
 *
 * `processed` includes both docs that were warmed (an L2 record was
 * read or refreshed) and docs that were skipped because they were
 * already hot in L1 - in both cases the warmer is "done" with that doc.
 */
export interface BackgroundWarmerProgress {
  /** Number of docs the warmer has finished visiting in this pass. */
  processed: number;
  /** Total docs the warmer intends to visit in this pass. */
  total: number;
  /** Lifecycle phase. See {@link BackgroundWarmerPhase}. */
  phase: BackgroundWarmerPhase;
}

/**
 * Options accepted by {@link MindooDB.startBackgroundWarmer}.
 */
export interface StartBackgroundWarmerOptions {
  /**
   * Optional `AbortSignal` that the caller can use to cancel this
   * warmer pass without affecting any other in-flight passes.
   * Aborting via the signal has the same effect as calling
   * {@link MindooDB.stopBackgroundWarmer}.
   *
   * Note: warmer single-flight semantics mean that if a warmer is
   * already running when `startBackgroundWarmer` is called, the
   * existing in-flight promise is returned and the new `signal` is
   * NOT honored (since the existing pass owns its own internal
   * cancellation lifecycle). Callers that need precise cancellation
   * control should call {@link MindooDB.stopBackgroundWarmer} first.
   */
  signal?: AbortSignal;

  /**
   * Optional progress callback invoked by the warmer once per
   * scheduler-yield batch (i.e. roughly every
   * `DocumentCacheWarmerConfig.batchSize` documents) and once more
   * with `phase: "done"` or `phase: "cancelled"` when the pass
   * settles.
   *
   * Designed for driving a progress bar / "Warming…" UI affordance.
   * Per-doc invocation is intentionally avoided so the callback
   * doesn't add measurable overhead even on warmers that walk
   * 30,000+ documents.
   *
   * Errors thrown from this callback are caught and logged so a buggy
   * progress consumer cannot break the warmer.
   */
  onProgress?: (progress: BackgroundWarmerProgress) => void;
}

/**
 * Configuration for automatic snapshot creation.
 */
export interface SnapshotConfig {
  /**
   * Minimum number of replay entries since the latest snapshot before a new
   * snapshot is considered.
   * Default: 100
   */
  minChanges?: number;

  /**
   * Minimum time between snapshot writes for the same document.
   * Default: 10 minutes
   */
  cooldownMs?: number;
}

/**
 * Regex used to validate caller-provided MindooDoc IDs.
 *
 * The first character must be an ASCII lowercase letter; subsequent characters
 * may be ASCII lowercase letters, ASCII digits, or `_`. Lowercase-only keeps
 * caller-provided IDs safe on case-insensitive filesystems (Windows / APFS).
 */
export const CUSTOM_DOC_ID_REGEX = /^[a-z][a-z0-9_]*$/;

/**
 * Regex used to validate `CreateOptions.idPrefix`.
 *
 * A prefix is a short (1–10 chars) ASCII-alphanumeric lowercase tag starting
 * with a letter, e.g. `"cls"`. It must NOT contain `_` — MindooDB appends the
 * `_` separator itself when building the final id `<prefix>_<24-char-objectid>`.
 */
export const DOC_ID_PREFIX_REGEX = /^[a-z][a-z0-9]{0,9}$/;

/**
 * Options accepted by `MindooDB.createDocument()`.
 */
export interface CreateOptions {
  /**
   * Caller-provided document ID. When provided it must match
   * `^[a-z][a-z0-9_]*$` (see `CUSTOM_DOC_ID_REGEX`). When omitted, a fresh
   * time-sortable ID is generated (see `idPrefix` for the format).
   *
   * If a document with this ID already exists locally, `createDocument()`
   * returns the existing document (idempotent create). For independent replicas
   * to converge on the same custom ID, MindooDB seeds custom-ID documents with
   * a hard-coded initial Automerge change so they share Automerge ancestry
   * (unless the caller opts out via `assumeUniqueId`).
   *
   * Mutually exclusive with `idPrefix`.
   */
  id?: string;

  /**
   * Caller assertion that the provided `id` was generated randomly with enough
   * entropy that no other replica can create the same ID concurrently (e.g. a
   * `<prefix>_<uuid>` scheme). Only meaningful together with `id`.
   *
   * With this flag the create follows the generated-ID code path: a single
   * `doc_create` entry with `initialValues` baked in — no deterministic seed
   * change and no follow-up `doc_change`. This halves the store entries for
   * bulk imports whose documents cross-reference each other by pre-generated
   * random IDs.
   *
   * WARNING: do NOT set this for fixed/well-known IDs (settings singletons
   * etc.). If two replicas create the same ID with this flag, their
   * `doc_create` entries share no Automerge ancestry and the document forks
   * instead of converging. Defaults to `false`.
   */
  assumeUniqueId?: boolean;

  /**
   * Optional short lowercase prefix (1–10 ASCII-alphanumeric chars, starting
   * with a letter; see `DOC_ID_PREFIX_REGEX`) for a MindooDB-generated document
   * ID. The final ID is `<idPrefix>_<24-char-objectid>`, e.g.
   * `cls_507f1f77bcf86cd799439011` — time-sortable within the same prefix.
   *
   * Unlike a custom `id`, uniqueness is guaranteed by MindooDB itself, so the
   * create follows the generated-ID code path: a single `doc_create` entry
   * with `initialValues` baked in — no deterministic seed change and no
   * follow-up `doc_change`.
   *
   * Mutually exclusive with `id`.
   */
  idPrefix?: string;

  /**
   * Symmetric encryption key ID to use for this document. Defaults to `"default"`
   * (the tenant key). Replaces `createEncryptedDocument(decryptionKeyId)`.
   */
  decryptionKeyId?: string;

  /**
   * Readers of this document. Mutually exclusive with `decryptionKeyId`.
   * A fresh document key is generated and sealed to each recipient. User
   * names are canonicalized (`CN=alice/O=contoso`, case-insensitive) and
   * must include `O=` — the tenant id is not substituted for the organization.
   * Directory groups are not a recipient target: list the people who should
   * read the document so `_encryptFor` stays an explicit, queryable set.
   * The author is included unless `recipientOptions.includeSelf` is false.
   */
  recipients?: import("./userkeys/sealedTypes").RecipientSpec[];
  recipientOptions?: import("./userkeys/sealedTypes").RecipientOptions;

  /**
   * Encrypt this document with the key series of a **group document**: a sealed
   * document (created with `recipients`) in the same database whose recipient
   * list is the group. The new document uses the group's newest key generation;
   * everyone the group document is sealed to can read it, and adding or removing
   * a member on the group document (`addRecipients` / `removeRecipients`) applies
   * to every document that uses it, without touching them. Removal rotates the
   * group key, so a removed member cannot read anything written afterwards.
   *
   * The document's `decryptionKeyId` becomes `$sealed:<groupKeyDocId>`.
   * Mutually exclusive with `decryptionKeyId` and `recipients`. The caller must
   * currently be a member of the group document.
   */
  groupKeyDocId?: string;

  /**
   * Files to attach in the document's very first entry. They are encrypted
   * with the document's key and referenced from the `doc_create` entry, so a
   * writer that cannot change the document afterwards (a sealed create with
   * `includeSelf: false`, a `doc_deposit` principal, docs/accesscontrol.md
   * §6.10) can still deliver them. Not supported on the convergent custom-id
   * path (an `id` without `assumeUniqueId`) or by `createDocuments()`.
   */
  attachments?: Array<{ data: Uint8Array; fileName: string; mimeType: string }>;

  /**
   * Optional signing key pair to sign the initial document entry with. When
   * provided, `signingKeyPassword` must be provided as well. Replaces
   * `createDocumentWithSigningKey(signingKeyPair, signingKeyPassword, ...)`.
   */
  signingKeyPair?: SigningKeyPair;

  /**
   * Password used to decrypt the private key of `signingKeyPair`. Required when
   * `signingKeyPair` is provided.
   */
  signingKeyPassword?: string;

  /**
   * Optional initial field values applied within the document's very first
   * Automerge change (the `doc_create` entry).
   *
   * This matters for access control: a `doc_create` Tier 2 rule (e.g. "the
   * creator must add themselves to `myeditors`") is evaluated against the
   * document's "after" state — the state produced by the create. Seeding those
   * values here lets the create entry itself satisfy the rule, instead of
   * requiring a separate follow-up change (docs/accesscontrol.md §6.3, §9).
   *
   * Reserved/internal fields (e.g. `_attachments`) are managed by MindooDB and
   * must not be supplied here. Custom-ID documents still receive their seeded
   * ancestry change; initial values are applied on top of it.
   */
  initialValues?: Record<string, unknown>;

  /**
   * Skip the synchronous client-side write-policy precheck (Tier 1 + Tier 2)
   * that would otherwise throw {@link AccessDeniedError} when the create
   * violates the active access control rules (docs/accesscontrol.md §9).
   *
   * For trusted/bulk paths only. This does NOT weaken security: the server
   * witness (Tier 1) and quarantine-on-materialization (Tier 2) still enforce
   * the rules. Defaults to `false`.
   */
  bypassAccessControlPrecheck?: boolean;

  /**
   * Marks the produced entry as written by an AI agent on the user's behalf
   * (see `ChangeAttribution`). Stored encrypted inside the change, never in
   * plaintext entry metadata; read back via `iterateDocumentHistory()`.
   */
  attribution?: ChangeAttributionInput;
}

/**
 * Options accepted by `MindooDB.deleteDocument()`.
 */
export interface DeleteOptions {
  /**
   * Optional signing key pair to sign the delete lifecycle entry with. When
   * provided, `signingKeyPassword` must be provided as well. Replaces
   * `deleteDocumentWithSigningKey(signingKeyPair, signingKeyPassword)`.
   */
  signingKeyPair?: SigningKeyPair;

  /**
   * Password used to decrypt the private key of `signingKeyPair`. Required when
   * `signingKeyPair` is provided.
   */
  signingKeyPassword?: string;

  /**
   * Skip the synchronous client-side write-policy precheck (Tier 1 + Tier 2)
   * that would otherwise throw {@link AccessDeniedError} when the delete
   * violates the active access control rules (docs/accesscontrol.md §9).
   *
   * For trusted/bulk paths only; the server witness and
   * quarantine-on-materialization still enforce the rules. Defaults to `false`.
   */
  bypassAccessControlPrecheck?: boolean;

  /**
   * Marks the produced entry as written by an AI agent on the user's behalf
   * (see `ChangeAttribution`). Stored encrypted inside the change, never in
   * plaintext entry metadata; read back via `iterateDocumentHistory()`.
   */
  attribution?: ChangeAttributionInput;
}

/**
 * Options accepted by `MindooDB.undeleteDocument()`.
 */
export interface UndeleteOptions {
  /**
   * Optional signing key pair to sign the undelete lifecycle entry with. When
   * provided, `signingKeyPassword` must be provided as well.
   */
  signingKeyPair?: SigningKeyPair;

  /**
   * Password used to decrypt the private key of `signingKeyPair`. Required when
   * `signingKeyPair` is provided.
   */
  signingKeyPassword?: string;

  /**
   * Skip the synchronous client-side write-policy precheck (Tier 1 + Tier 2)
   * that would otherwise throw {@link AccessDeniedError} when the undelete
   * violates the active access control rules (docs/accesscontrol.md §9).
   *
   * For trusted/bulk paths only; the server witness and
   * quarantine-on-materialization still enforce the rules. Defaults to `false`.
   */
  bypassAccessControlPrecheck?: boolean;

  /**
   * Marks the produced entry as written by an AI agent on the user's behalf
   * (see `ChangeAttribution`). Stored encrypted inside the change, never in
   * plaintext entry metadata; read back via `iterateDocumentHistory()`.
   */
  attribution?: ChangeAttributionInput;
}

/**
 * Options accepted by the document-id listing methods
 * ({@link MindooDB.getAllDocumentIds}, {@link MindooDB.getDeletedDocumentIds}).
 */
/**
 * One document the current KeyBag cannot open, described from store
 * metadata only (no payload, no materialization).
 */
export interface InaccessibleDocumentInfo {
  docId: string;
  /** Origin `createdAt` from `doc_create` (or the oldest `doc_snapshot`). */
  createdAt: number;
  decryptionKeyId: string;
  /** Device signing public key of the origin entry's author (PEM). */
  createdByPublicKey: string;
}

export interface ListDocumentIdsOptions {
  /**
   * Restrict the result to documents whose id matches this prefix. Matching is
   * boundary-aware: an id matches when it equals `idPrefix` exactly or begins
   * with `<idPrefix>_`, mirroring the `<prefix>_<objectId>` id scheme produced by
   * `createDocument({ idPrefix })`. So `"cls"` matches `cls_…` documents but not
   * an unrelated `classroom_…` id. Pass a list to match any of several
   * prefixes (e.g. `["m_r3_202610", "m_r3_202611"]`). Omit (or pass an empty
   * string / empty list) for no filter.
   */
  idPrefix?: string | readonly string[];
}

/**
 * Which lifecycle states a listing returns, mirroring the split between
 * {@link MindooDB.getAllDocumentIds} (existing) and
 * {@link MindooDB.getDeletedDocumentIds} (deleted).
 */
export type DocumentLifecycleFilter = "existing" | "deleted" | "all";

/**
 * Options accepted by {@link MindooDB.listDocumentCreationDates}.
 */
export interface ListDocumentCreationDatesOptions extends ListDocumentIdsOptions {
  /** Chronological direction of the result. Default: `"asc"`. */
  order?: "asc" | "desc";

  /** Lifecycle states to include. Default: `"existing"`. */
  include?: DocumentLifecycleFilter;
}

/**
 * One document's creation date, as returned by
 * {@link MindooDB.listDocumentCreationDates}.
 */
export interface DocumentCreationDate {
  /** The document's id. */
  docId: string;

  /**
   * Author time of the document's `doc_create` entry (milliseconds since the
   * Unix epoch) — the clock of the device that created it, not local receipt
   * time, so it is stable across replicas.
   *
   * For a document whose `doc_create` entry was dropped by compaction this
   * falls back to the oldest surviving origin entry, and finally to the
   * document's last modification.
   */
  createdAt: number;

  /** Deletion state at the instant this database instance represents. */
  isDeleted: boolean;
}

/**
 * Options accepted by the changefeed iteration methods
 * ({@link MindooDB.iterateChangesSince}, {@link MindooDB.iterateChangeMetadataSince},
 * {@link MindooDB.countChangesSince}).
 */
export interface IterateChangesOptions {
  /**
   * Restrict emitted changes to documents whose id matches this prefix (same
   * boundary-aware semantics as {@link ListDocumentIdsOptions.idPrefix}).
   *
   * For {@link MindooDB.iterateChangesSince} this skips non-matching documents
   * *before* their body is loaded or decrypted, so filtering by content-type
   * prefix avoids materializing unrelated documents — and, across the app-SDK
   * bridge, avoids shipping them to the client. A list matches any of its
   * prefixes. Omit (or pass an empty string / empty list) for no filter.
   */
  idPrefix?: string | readonly string[];

  /**
   * Whether documents this iteration has to materialize are kept in the
   * persistent document cache (L2) like regular reads (default `true`).
   *
   * Pass `false` for one-pass scans such as index builds (summary buffer,
   * full-text index, full-document views): the documents are then only held
   * in the in-memory cache and are not written to L2 when they are evicted.
   * A full pass would otherwise serialize, encrypt and store every document
   * of the database once more. Regular reads are unaffected. While the
   * background warmer (`startBackgroundWarmer`) runs, documents are
   * persisted regardless, since it fills L2 anyway.
   */
  persistLoadedDocuments?: boolean;

  /**
   * @internal In-process consumers only (not serializable). Called for each
   * visible document before it is loaded; a value other than `undefined`
   * means the caller already holds what it needs for this state
   * (`changeSeq`) of the document. The document is then not loaded: the
   * result carries a placeholder document and the value as
   * {@link ProcessChangesResult.prepared}. Used by the summary buffer for
   * documents it extracted when they were written.
   */
  preparedDocument?: (docId: string, changeSeq: number) => unknown;

  /**
   * @internal The summary configuration of a summary build. With a
   * materialization pool on the tenant, documents the iteration would have
   * to load are then verified, decrypted and extracted in worker threads;
   * the result carries a placeholder document and the summary entry as
   * {@link ProcessChangesResult.prepared} (`{ fields, lastModified,
   * decryptionKeyId, changeSeq }`).
   */
  bulkSummary?: unknown;

  /**
   * @internal As {@link bulkSummary}, for a full-text build: `{ config,
   * extractors }`. The prepared value is `{ fields, attachmentText, vectors }`;
   * documents whose attachments an extractor would read are loaded as usual.
   */
  bulkFulltext?: unknown;

  /**
   * @internal In-process consumers only (not serializable). Only documents
   * this accepts are yielded (and counted), checked before any body load.
   * Used by a draft's summary, which holds the documents the draft changed.
   */
  docFilter?: (docId: string) => boolean;
}

/**
 * Options accepted by `MindooDB.changeDoc()`.
 */
export interface ChangeOptions {
  /**
   * Optional signing key pair to sign the document change entry with. When
   * provided, `signingKeyPassword` must be provided as well. Replaces
   * `changeDocWithSigningKey(doc, changeFunc, signingKeyPair, signingKeyPassword)`.
   */
  signingKeyPair?: SigningKeyPair;

  /**
   * Password used to decrypt the private key of `signingKeyPair`. Required when
   * `signingKeyPair` is provided.
   */
  signingKeyPassword?: string;

  /**
   * Skip the synchronous client-side write-policy precheck (Tier 1 + Tier 2)
   * that would otherwise throw {@link AccessDeniedError} when the change
   * violates the active access control rules (docs/accesscontrol.md §9).
   *
   * For trusted/bulk paths only; the server witness and
   * quarantine-on-materialization still enforce the rules. Defaults to `false`.
   */
  bypassAccessControlPrecheck?: boolean;

  /**
   * Marks the produced entry as written by an AI agent on the user's behalf
   * (see `ChangeAttribution`). Stored encrypted inside the change, never in
   * plaintext entry metadata; read back via `iterateDocumentHistory()`.
   */
  attribution?: ChangeAttributionInput;
}

/**
 * Options accepted by the patch methods (`applyDocumentUpdate()`,
 * `applyJsonPatch()`, `applyTextPatch()`, `applyRichTextPatch()`,
 * `applyRichTextStepsPatch()`).
 */
export interface PatchOptions {
  /** See {@link ChangeOptions.attribution}. */
  attribution?: ChangeAttributionInput;
}

/** Options accepted by `MindooDB.changeDocs()`. */
export interface BulkChangeOptions extends ChangeOptions {
  /**
   * Most changes written at once (default 200). A part is also written early
   * when its changes reach 4 MiB. Each part is written completely or not at
   * all.
   */
  batchSize?: number;
}

/** Options accepted by `MindooDB.undeleteDocuments()`. */
export interface BulkUndeleteOptions extends UndeleteOptions, Pick<BulkChangeOptions, "batchSize"> {}

/**
 * Result of `MindooDB.changeDocs()`, `applyDocumentUpdates()` and
 * `undeleteDocuments()`.
 */
export interface BulkChangeResult {
  /** Ids of the changed documents, without repetition. */
  changed: string[];
  /**
   * Ids left alone because the document is missing, deleted (for an undelete:
   * not deleted) or not readable.
   */
  skipped: string[];
}

/**
 * A MindooDoc is a document that is stored in the MindooDB.
 * It's a wrapper around the Automerge document.
 */
export interface MindooDoc {
  /**
   * Get the database that this document belongs to
   *
   * @return The database that this document belongs to
   */
  getDatabase(): MindooDB;

  /*
   * Get the ID of the document (lowercase MongoDB-style ObjectId when generated)
   *
   * @return The ID of the document
  */
  getId(): string;

  /**
   * Get the timestamp of the creation of the document
   * in milliseconds since the Unix epoch.
   *
   * @return The timestamp of the creation of the document
   */
  getCreatedAt(): number;

  /**
   * Get the timestamp of the last modification of the document
   * in milliseconds since the Unix epoch.
   *
   * @return The timestamp of the last modification of the document
   */
  getLastModified(): number;
  
  /**
   * Get the decryption key ID used for this document.
   *
   * @return The key ID ("default" or a named key ID)
   */
  getDecryptionKeyId(): string;
  
  /**
   * Check if the document has been deleted.
   * Deletion is tracked via "delete" type entries in the append-only store.
   *
   * @return True if the document has been deleted, false otherwise
   */
  isDeleted(): boolean;

  /**
   * Whether the current KeyBag can decrypt this document (docs/accesscontrol.md
   * §13). `true` for normally-loaded documents. `false` only for changefeed
   * tombstones emitted by {@link MindooDB.iterateChangesSince} for a document
   * that was readable before but whose decryption key the local KeyBag no longer
   * holds (e.g. a revoked key). Such a tombstone also reports
   * {@link isDeleted} `=== true` so legacy consumers still drop it; pair the two
   * to distinguish a genuine deletion (`isDeleted && isAccessible`) from a
   * missing-key situation (`isDeleted && !isAccessible`). Its {@link getData}
   * returns `{}` (the plaintext is purged, never materialized).
   *
   * @return True when the document's key is available, false for an
   *   inaccessible-key tombstone.
   */
  isAccessible(): boolean;

  /** The document has its own key series (created with `recipients`). */
  isSealed(): boolean;
  /**
   * The group document whose key series encrypts this document (created with
   * `groupKeyDocId`), or `undefined`. Its recipients are this document's readers.
   */
  getGroupKeyDocId(): string | undefined;
  getRecipients(): import("./userkeys/sealedTypes").ResolvedRecipient[];
  getRecipientEpoch(): number;
  /**
   * True when this document uses a per-document sealed key (`$sealed:…`) and
   * every listed user has an active `_encryptFor` entry with a DEK wrap.
   * Usernames are matched case-insensitively after canonicalization
   * (`CN=alice/O=contoso`) and must include `O=`.
   */
  isEncryptedFor(users: string | string[]): boolean;

  /**
   * Whether this document is still "awaiting witness": it has at least one
   * versioned store entry (written in the witness-aware era) that has not yet
   * been witnessed by a trusted server (no `receivedAt`) — i.e. it was created
   * or edited locally and is still waiting to be pushed and stamped with a
   * provable receipt. Built on the same `isProvisional` predicate as the
   * version-aware trusted-time rule (see `core/storeEntryTime.ts`), so it can
   * never diverge from it.
   *
   * Legacy documents (whose entries predate the witness era and carry no
   * `entryVersion`) are never awaiting witness. Once every entry of a document
   * has a `receivedAt`, the flag clears.
   *
   * @return True if any of the document's entries is versioned-but-un-witnessed.
   */
  isAwaitingWitness(): boolean;

  /**
   * Whether this document has been witnessed by a trusted server: it is
   * witness-era (has at least one versioned store entry) AND every versioned
   * entry now carries a `receivedAt`. Mutually exclusive with
   * {@link isAwaitingWitness}: a versioned document starts out awaiting witness
   * and flips to witnessed once its entries are stamped with a provable receipt.
   *
   * Legacy documents (whose entries predate the witness era and carry no
   * `entryVersion`) are never witnessed — they return `false` here and from
   * {@link isAwaitingWitness}. Built on the same `isVersioned`/`isProvisional`
   * predicates as the version-aware trusted-time rule (see
   * `core/storeEntryTime.ts`), so it can never diverge from it.
   *
   * @return True for a witness-era document whose entries are all witnessed.
   */
  isWitnessed(): boolean;

  /*
   * Get the payload of the document
   *
   * Collaborative text and atomic strings are returned as strings, counters
   * as plain numbers and timestamps as `Date` objects. Inside changeDoc()
   * the returned object can be edited at any depth: assign and delete fields
   * of nested objects, and change lists with `push`, `pop`, `shift`,
   * `unshift`, `splice`, `sort`, `reverse`, `fill` or by index. List methods
   * are stored as list inserts and deletes, so they merge with concurrent
   * edits like the equivalent `applyJsonPatch()` operations; use
   * {@link updateText} for text that should merge the same way. Assign
   * `MindooValue` typed values for atomic strings, counters and timestamps;
   * use {@link incrementCounter} to change counters. Lists cannot have holes
   * or named properties, and an object removed from the document (e.g. by
   * `splice`) can no longer be edited in the same callback.
   *
   * @return The payload of the document
   */
  getData(): MindooDocPayload;

  /**
   * Get the current Automerge heads for this document.
   *
   * These heads are a causal token that callers can pass back with granular
   * text edits so MindooDB can apply stale editor operations at their original
   * base version and then merge them with newer document changes.
   */
  getHeads(): string[];

  // ========== Attachment Write Methods ==========
  // These methods only work within the changeDoc() callback.
  // Calling them outside of changeDoc() will throw an error.

  /**
   * Add an attachment to this document.
   * This method only works within the changeDoc() callback.
   * 
   * @param fileData The binary data of the attachment
   * @param fileName The original filename
   * @param mimeType The MIME type (e.g., "application/pdf")
   * @param decryptionKeyId Optional key ID for encryption. If not provided, uses the document's key.
   * @return The attachment reference with metadata
   * @throws Error if called outside of changeDoc() callback
   */
  addAttachment(
    fileData: Uint8Array,
    fileName: string,
    mimeType: string,
    decryptionKeyId?: string
  ): Promise<AttachmentReference>;

  /**
   * Add an attachment from a streaming data source.
   * This method only works within the changeDoc() callback.
   * Memory efficient for large files - processes data chunk by chunk.
   * 
   * Accepts any AsyncIterable, including:
   * - ReadableStream (from fetch, File.stream(), Blob.stream())
   * - Node.js streams (via async iteration)
   * - Custom async generators
   * 
   * @param dataStream An async iterable yielding Uint8Array chunks
   * @param fileName The original filename
   * @param mimeType The MIME type (e.g., "application/pdf")
   * @param decryptionKeyId Optional key ID for encryption. If not provided, uses the document's key.
   * @return The attachment reference with metadata
   * @throws Error if called outside of changeDoc() callback
   */
  addAttachmentStream(
    dataStream: AsyncIterable<Uint8Array>,
    fileName: string,
    mimeType: string,
    decryptionKeyId?: string
  ): Promise<AttachmentReference>;

  /**
   * Remove an attachment from this document.
   * This method only works within the changeDoc() callback.
   * Note: This removes the reference from the document but does not delete the chunks
   * from the attachment store (append-only semantics).
   * 
   * @param attachmentId The ID of the attachment to remove
   * @throws Error if called outside of changeDoc() callback or if attachment not found
   */
  removeAttachment(attachmentId: string): Promise<void>;

  /**
   * Append data to an existing attachment.
   * This method only works within the changeDoc() callback.
   * Useful for log files and other append-only data.
   * 
   * @param attachmentId The ID of the attachment to append to
   * @param data The binary data to append
   * @throws Error if called outside of changeDoc() callback or if attachment not found
   */
  appendToAttachment(attachmentId: string, data: Uint8Array): Promise<void>;

  /**
   * Persist extracted plain text (e.g. from OCR) at the attachment it
   * belongs to. The text is stored as optional fields on the attachment's
   * `_attachments` entry, syncs with the document, and disappears together
   * with the attachment on removeAttachment(). The full-text index picks
   * persisted text up automatically (synthetic `_attachments` field) —
   * no extractor run needed.
   *
   * This method only works within the changeDoc() callback. `_`-prefixed
   * fields are managed by MindooDB; this is the sanctioned write path for
   * extraction results.
   *
   * @param attachmentId The ID of the attachment the text was extracted from
   * @param result Extraction outcome: `text` is capped at
   *   {@link ATTACHMENT_EXTRACTED_TEXT_MAX_CHARS}; pass `text: null` to
   *   clear a previous result (e.g. before re-extraction). `status`
   *   defaults to "done" when text is provided. `engine`/`extractedAt`
   *   let services detect stale results after engine upgrades.
   * @throws Error if called outside of changeDoc() callback or if attachment not found
   */
  setAttachmentExtractedText(
    attachmentId: string,
    result: {
      text: string | null;
      status?: AttachmentExtractionStatus;
      engine?: string;
      extractedAt?: number;
    }
  ): void;


  // ========== Counter Write Method ==========

  /**
   * Add `delta` (negative to decrement) to the counter at `path`. Only works
   * within the changeDoc() callback; outside of it use
   * `MindooDB.applyJsonPatch()` with `counterIncrement`.
   *
   * Concurrent increments from different replicas are summed on merge instead
   * of overwriting each other, which is what makes counters safe for shared
   * tallies (votes, views, stock levels). Create counters with
   * `MindooValue.counter()`; a missing field is initialized as a counter
   * holding `delta`. Increments are applied in call order together with the
   * callback's other edits: repeated calls add up, an assignment after an
   * increment replaces the counter, and reads later in the callback see the
   * incremented value.
   *
   * @param path Field name or path segments (e.g. `["stats", "views"]`)
   * @param delta Amount to add, a safe integer
   * @throws Error if called outside of changeDoc() callback, or (when the
   *   change is applied) if the value at `path` exists but is not a counter
   */
  incrementCounter(path: string | Array<string | number>, delta: number): void;

  /**
   * Set the text at `path` to `value`, stored as a splice of the part that
   * changed. Concurrent edits elsewhere in the text then merge character by
   * character, as with `applyJsonPatch()` `textSplice`; a plain assignment of a
   * string replaces the whole value instead. Only works within the changeDoc()
   * callback. A missing field is created.
   *
   * @param path Field name or path segments (e.g. `["meta", "title"]`)
   * @param value The new text
   * Rich text (a text with marks or block markers) is refused: use
   * `MindooDB.applyRichTextPatch()` or `applyRichTextStepsPatch()` for it.
   *
   * @throws Error if called outside of changeDoc() callback, if the value
   *   at `path` exists and is not text, or if it is rich text
   */
  updateText(path: string | Array<string | number>, value: string): void;

  /**
   * The type of the value at `path`, or `undefined` when nothing is there.
   *
   * `getData()` reads collaborative text and atomic strings both as strings,
   * counters as numbers and timestamps as `Date`; this tells them apart, so a
   * caller can pick the matching write: plain assignment, {@link updateText}
   * (`"text"`), {@link incrementCounter} (`"counter"`), or
   * `MindooDB.applyRichTextPatch()` (`"richText"`, a text with marks or block
   * markers). Inside changeDoc() the answer includes the callback's own edits
   * so far (a `MindooValue` just assigned reports its kind).
   *
   * @param path Field name or path segments (e.g. `["meta", "status"]`)
   */
  getFieldType(path: string | Array<string | number>): MindooFieldType | undefined;

  // ========== Attachment Read Methods ==========
  // These methods work both inside and outside of changeDoc().

  /**
   * Get all attachment references for this document.
   * 
   * @return Array of attachment references
   */
  getAttachments(): AttachmentReference[];

  /**
   * Get the full content of an attachment.
   * Fetches all chunks, verifies signatures, decrypts, and concatenates them.
   * 
   * @param attachmentId The ID of the attachment to retrieve
   * @return The complete binary data of the attachment
   * @throws Error if attachment not found or decryption fails
   */
  getAttachment(attachmentId: string): Promise<Uint8Array>;

  /**
   * Get a byte range from an attachment.
   * Only fetches and decrypts the chunks needed for the requested range.
   * Useful for random access to large files.
   * 
   * @param attachmentId The ID of the attachment
   * @param startByte The starting byte offset (inclusive, 0-based)
   * @param endByte The ending byte offset (exclusive)
   * @return The binary data for the requested range
   * @throws Error if attachment not found, range invalid, or decryption fails
   */
  getAttachmentRange(
    attachmentId: string,
    startByte: number,
    endByte: number
  ): Promise<Uint8Array>;

  /**
   * Stream attachment data starting from a given offset.
   * Returns an AsyncGenerator that yields decrypted chunks one at a time.
   * Memory-efficient for large files - only one chunk in memory at a time.
   * 
   * @param attachmentId The ID of the attachment to stream
   * @param startOffset Optional byte offset to start streaming from (default: 0)
   * @return AsyncGenerator yielding Uint8Array chunks
   * @throws Error if attachment not found
   * 
   * @example
   * // Stream from the beginning
   * for await (const chunk of doc.streamAttachment(attachmentId)) {
   *   await processChunk(chunk);
   *   if (shouldStop) break; // Early termination supported
   * }
   * 
   * // Seek to 1MB offset and stream
   * for await (const chunk of doc.streamAttachment(attachmentId, 1024 * 1024)) {
   *   await writeToOutput(chunk);
   * }
   */
  streamAttachment(
    attachmentId: string,
    startOffset?: number
  ): AsyncGenerator<Uint8Array, void, unknown>;
}

/** Plain JSON-compatible document payload materialized from a MindooDoc. */
export interface MindooDocPayload {
  [key: string]: unknown;
}

/**
 * Single text splice applied to the string at a text patch path.
 *
 * `index` is a character offset in the current text value, `deleteCount`
 * removes characters from that offset, and `insert` adds replacement text.
 */
export interface MindooTextEdit {
  index: number;
  deleteCount: number;
  insert?: string;
}

/**
 * Ordered text edits for one string field in a MindooDoc.
 *
 * `path` addresses the target string inside the document payload. When
 * supplied, `baseHeads` identifies the Automerge heads the caller based the
 * edit on, allowing the backend to apply order-sensitive text changes in the
 * intended causal context.
 */
export interface MindooTextPatch {
  path: Array<string | number>;
  baseHeads?: string[];
  edits: MindooTextEdit[];
}

/** Result returned after applying a text patch and materializing the document. */
export interface MindooTextPatchResult {
  doc: MindooDoc;
  heads: string[];
  data: MindooDocPayload;
}

/**
 * Plain JSON scalar values that can appear inside rich-text marks and block
 * payloads.
 */
export type MindooRichTextScalar =
  | string
  | number
  | boolean
  | null;

/**
 * Tagged representation of an Automerge `ImmutableString` inside a rich-text
 * mark or block payload.
 *
 * Automerge distinguishes mutable text from immutable string values; the
 * mindoodb bridge serializes the latter as `{ type: "immutableString", value }`
 * so cross-process callers (apps, RPC, persistence) can round-trip them
 * without depending on Automerge runtime classes. `applyRichTextPatch`
 * rehydrates this shape back into an `Automerge.ImmutableString` before
 * applying the patch, and `getRichTextSnapshot` dehydrates `ImmutableString`
 * values it observes back into this tagged form.
 */
export interface MindooRichTextImmutableString {
  type: "immutableString";
  value: string;
}

/**
 * Any value that can appear as the leaf of a rich-text mark map or block
 * payload after materialization.
 *
 * Composes scalars, tagged immutable strings, arrays, and nested objects so
 * mark/block payloads can carry arbitrary structured metadata (e.g. font
 * settings, list-item attributes, table-cell properties) while still being
 * fully JSON-serializable on the wire.
 */
export type MindooRichTextMaterializeValue =
  | MindooRichTextScalar
  | MindooRichTextImmutableString
  | MindooRichTextMaterializeValue[]
  | { [key: string]: MindooRichTextMaterializeValue };

/**
 * Run of plain text inside a rich-text field.
 *
 * `value` is the literal characters of the run. `marks` carries the inline
 * formatting that applies to the whole run (e.g. `{ bold: true, font: "Arial" }`).
 * Each entry in `marks` is forwarded to Automerge's rich-text marks and is
 * therefore expected to be JSON-friendly via {@link MindooRichTextMaterializeValue}.
 */
export interface MindooRichTextTextSpan {
  type: "text";
  value: string;
  marks?: Record<string, MindooRichTextMaterializeValue>;
}

/**
 * Structural marker inside a rich-text field (paragraph, heading, list item,
 * table cell, ...).
 *
 * `value` carries the block's attributes — typically a tag plus any extra
 * metadata the editor needs to faithfully reconstruct the structure. Block
 * spans never carry textual content themselves; the visible characters live
 * in adjacent {@link MindooRichTextTextSpan} entries.
 */
export interface MindooRichTextBlockSpan {
  type: "block";
  value: Record<string, MindooRichTextMaterializeValue>;
}

/**
 * One element of an ordered span list that describes a rich-text field.
 *
 * A rich-text field is rendered by walking the spans in order: each
 * {@link MindooRichTextTextSpan} contributes characters with their marks, and
 * each {@link MindooRichTextBlockSpan} marks a structural boundary (start of a
 * paragraph, heading, list item, table cell, ...).
 */
export type MindooRichTextSpan =
  | MindooRichTextTextSpan
  | MindooRichTextBlockSpan;

export interface MindooRichTextMarkRange {
  index: number;
  length: number;
  marks: Record<string, MindooRichTextMaterializeValue>;
}

export interface MindooRichTextSpliceStep {
  type: "splice";
  index: number;
  deleteCount: number;
  insert?: string;
  marks?: MindooRichTextMarkRange[];
}

export type MindooRichTextStep = MindooRichTextSpliceStep;

/**
 * Ordered rich-text positional operations authored against a base document.
 *
 * Unlike `MindooRichTextPatch`, this does not ask Automerge to diff a complete
 * span snapshot. The operations are already positional and are forwarded to
 * Automerge's rich-text primitives (`splice` and `mark`) at `baseHeads`.
 */
export interface MindooRichTextStepPatch {
  path: Array<string | number>;
  baseHeads?: string[];
  steps: MindooRichTextStep[];
}

/**
 * Replacement span snapshot for a rich-text field at a document path.
 *
 * `path` addresses the target rich-text field inside the document payload.
 * `spans` is the new ordered span list. `spansSequence` is an ordered list of
 * per-transaction snapshots, forwarded to Automerge's `updateSpans` one at a
 * time so each structural diff stays small. When supplied,
 * `baseHeads` identifies the document heads the caller saw before composing
 * the snapshots, allowing the patch to be authored at that causal point and
 * merged with any concurrent changes that arrived since (analogous to
 * {@link MindooTextPatch}/{@link MindooJsonPatch}). `updateSpansConfig` is
 * passed straight through to Automerge for editors that need to tune the
 * rich-text merge behavior.
 */
export interface MindooRichTextPatch {
  path: Array<string | number>;
  baseHeads?: string[];
  spans?: MindooRichTextSpan[];
  spansSequence?: MindooRichTextSpan[][];
  updateSpansConfig?: Record<string, unknown>;
}

/** Result returned after applying a rich-text patch and materializing the document. */
export interface MindooRichTextPatchResult {
  doc: MindooDoc;
  heads: string[];
  data: MindooDocPayload;
}

/**
 * Read-only snapshot of a rich-text field returned by `getRichTextSnapshot`.
 *
 * `path` echoes the requested field path. `heads` are the Automerge heads of
 * the document at read time and are the natural value to feed back into
 * `MindooRichTextPatch.baseHeads` when authoring the next edit. `spans`
 * mirrors the live Automerge spans, with any embedded `ImmutableString`
 * values dehydrated to {@link MindooRichTextImmutableString}.
 */
export interface MindooRichTextSnapshot {
  path: Array<string | number>;
  heads: string[];
  spans: MindooRichTextSpan[];
}

/**
 * Binary snapshot of the full internal Automerge document.
 *
 * `binary` is the decrypted `Automerge.save()` payload for the document at
 * read time. `heads` are the Automerge heads at the same point. A local
 * replica should record these heads and pass them back as
 * {@link MindooAutomergeChangesPatch.baseHeads} when flushing so Haven can
 * correlate the change batch with the snapshot the client started from.
 */
export interface MindooAutomergeSnapshot {
  binary: Uint8Array;
  heads: string[];
}

/**
 * Raw Automerge change batch produced by an external replica.
 *
 * Each entry in `changes` is a change byte sequence from
 * `Automerge.getChangesSince` (or equivalent) on the client's local replica.
 * Haven merges the batch into its **current** document with
 * `Automerge.applyChanges`, so concurrent edits on the server are combined
 * by Automerge's CRDT logic rather than rejected.
 *
 * `baseHeads` is optional metadata: the document heads the client had when it
 * authored `changes`. It is not a precondition for merging — the server applies
 * changes even when its heads have moved on since that point.
 */
export interface MindooAutomergeChangesPatch {
  baseHeads?: string[];
  /**
   * Heads of the client's local replica after authoring `changes`. When
   * provided, the apply response includes `changesSince` so the client can
   * reconcile its replica without downloading a full snapshot.
   */
  replicaHeads?: string[];
  changes: Uint8Array[];
}

/** Incremental catch-up bytes for a client replica after an apply merge. */
export interface MindooAutomergeChangesSince {
  /** Echo of `replicaHeads` from the request. */
  sinceHeads: string[];
  /** Changes on the merged canonical doc that the replica is missing. */
  changes: Uint8Array[];
}

/** Result returned after applying an Automerge change batch. */
export interface MindooAutomergePatchResult {
  doc: MindooDoc;
  heads: string[];
  data: MindooDocPayload;
  /**
   * Present when the request included `replicaHeads`. Apply locally with
   * `Automerge.applyChanges` instead of reloading a full snapshot.
   */
  changesSince?: MindooAutomergeChangesSince;
}

/**
 * Sets a value at `path`, creating or replacing that payload field.
 *
 * Strings become collaborative text. Use `MindooValue` (`atomic`, `counter`,
 * `timestamp`) for values that need another type; typed values may also be
 * nested inside objects and arrays.
 */
export interface MindooJsonSetPatch {
  path: Array<string | number>;
  value: unknown;
}

/** Removes the value at `path` from the payload object or list. */
export interface MindooJsonUnsetPatch {
  path: Array<string | number>;
}

/** Inserts one or more values into the list located at `path`. */
export interface MindooJsonListInsertPatch {
  path: Array<string | number>;
  index: number;
  values: unknown[];
}

/** Deletes one or more values from the list located at `path`. */
export interface MindooJsonListDeletePatch {
  path: Array<string | number>;
  index: number;
  deleteCount: number;
}

/** Splices text at `path` using Automerge text semantics. */
export interface MindooJsonTextSplicePatch {
  path: Array<string | number>;
  index: number;
  deleteCount: number;
  insert?: string;
}

/** Applies one or more Automerge marks to a text range at `path`. */
export interface MindooJsonTextMarkPatch {
  path: Array<string | number>;
  index: number;
  length: number;
  marks: Record<string, MindooRichTextMaterializeValue>;
}

/** Removes Automerge marks from a text range at `path`. */
export interface MindooJsonTextUnmarkPatch {
  path: Array<string | number>;
  index: number;
  length: number;
  names: string[];
}

/**
 * Adds `delta` (negative to decrement) to the counter at `path`.
 *
 * Unlike a `set` of a plain number, concurrent increments from different
 * replicas are summed when they merge instead of one overwriting the other.
 * A missing (or `null`) field is initialized as a counter with value `delta`;
 * because that initialization is an assignment, two replicas that both create
 * the same counter concurrently keep only one of the two creations, so create
 * shared counters up front with `MindooValue.counter()`. Incrementing a value
 * that is not a counter (e.g. a plain number) is rejected. `delta` must be a
 * safe integer.
 */
export interface MindooJsonCounterIncrementPatch {
  path: Array<string | number>;
  delta: number;
}

/**
 * What a document field holds, as reported by `MindooDoc.getFieldType()`.
 * `text` is collaborative plain text, `richText` a text with marks or block
 * markers, `atomic` a string that is replaced as a whole, `counter` a CRDT
 * counter, `timestamp` a date; `list` and `map` are arrays and objects.
 */
export type MindooFieldType =
  | "text"
  | "richText"
  | "atomic"
  | "counter"
  | "timestamp"
  | "number"
  | "boolean"
  | "null"
  | "bytes"
  | "list"
  | "map";

/**
 * Granular JSON mutation batch for a MindooDoc payload.
 *
 * Operations are applied in patch order by operation group (`set`, `unset`,
 * `listDelete`, `listInsert`, `textSplice`, `textMark`, `textUnmark`,
 * `counterIncrement`). Values in `set` and `listInsert` may contain
 * `MindooValue` typed values. `baseHeads` has the same role as in text
 * patches: it records the document heads the caller saw before constructing
 * operations whose order matters, such as list inserts.
 */
export interface MindooJsonPatch {
  baseHeads?: string[];
  set?: MindooJsonSetPatch[];
  unset?: MindooJsonUnsetPatch[];
  listInsert?: MindooJsonListInsertPatch[];
  listDelete?: MindooJsonListDeletePatch[];
  textSplice?: MindooJsonTextSplicePatch[];
  textMark?: MindooJsonTextMarkPatch[];
  textUnmark?: MindooJsonTextUnmarkPatch[];
  counterIncrement?: MindooJsonCounterIncrementPatch[];
}

/**
 * Where a text cursor should be created: a character index in the text
 * (clamped to its length), or the start/end of the text. An `"end"` cursor
 * keeps pointing past the last character when text is appended.
 */
export type MindooTextCursorPosition = number | "start" | "end";

/** Options for {@link MindooDB.getTextCursors} and {@link MindooDB.resolveTextCursors}. */
export interface MindooTextCursorOptions {
  /**
   * Read the text as it was at these Automerge heads instead of the current
   * version, e.g. the `baseHeads` an editor rendered from, or the heads of a
   * historical revision.
   */
  heads?: string[];
  /**
   * Only for {@link MindooDB.getTextCursors}: where a cursor goes when the
   * character it points at is deleted. `"after"` (default) resolves towards
   * the end of the text, `"before"` towards its start.
   */
  move?: "before" | "after";
}

/** Stable cursors created by {@link MindooDB.getTextCursors}. */
export interface MindooTextCursorsResult {
  path: Array<string | number>;
  /** Heads of the document version the positions were read against. */
  heads: string[];
  /** One opaque cursor string per requested position, in request order. */
  cursors: string[];
}

/** Current positions of cursors resolved by {@link MindooDB.resolveTextCursors}. */
export interface MindooTextCursorPositionsResult {
  path: Array<string | number>;
  /** Heads of the document version the cursors were resolved against. */
  heads: string[];
  /** One character index per requested cursor, in request order. */
  positions: number[];
}

/** Result returned after applying a JSON patch and materializing the document. */
/** The edits {@link MindooDB.applyDocumentUpdate} applies as one change. */
export interface MindooDocumentUpdate {
  set?: Record<string, unknown>;
  unset?: string[];
  json?: MindooJsonPatch;
  text?: MindooTextPatch[];
  richText?: MindooRichTextPatch[];
  richTextSteps?: MindooRichTextStepPatch[];
}

/**
 * The common `baseHeads` of an update's parts: `undefined` when none carries any,
 * `null` when they differ (then the parts need separate changes).
 */
export function commonUpdateBaseHeads(update: MindooDocumentUpdate): string[] | undefined | null {
  const all = [
    update.json?.baseHeads,
    ...(update.text ?? []).map((p) => p.baseHeads),
    ...(update.richText ?? []).map((p) => p.baseHeads),
    ...(update.richTextSteps ?? []).map((p) => p.baseHeads),
  ].filter((heads): heads is string[] => Array.isArray(heads) && heads.length > 0);
  if (all.length === 0) return undefined;
  const first = [...all[0]!].sort().join(",");
  return all.every((heads) => [...heads].sort().join(",") === first) ? all[0]! : null;
}

/** Whether {@link MindooDB.applyDocumentUpdate} can take `update` (common base heads). */
export function canApplyAsOneChange(update: MindooDocumentUpdate): boolean {
  return commonUpdateBaseHeads(update) !== null;
}

export interface MindooJsonPatchResult {
  doc: MindooDoc;
  heads: string[];
  data: MindooDocPayload;
}

export interface DirectoryUserDetails {
  [key: string]: string;
}

export interface DirectoryUserLookup {
  username: string;
  signingPublicKey: string;
  encryptionPublicKey: string;
  details: DirectoryUserDetails | null;
  /**
   * Precomputed `$publicinfos`-readable identity-hash bundle for the grant
   * (docs/accesscontrol.md §6.5): the v1+v2 hashes of every DN-hierarchy
   * username variant, computed from the cleartext name at grant time. Lets the
   * server resolve wildcard/group read rules purely in hash space, without ever
   * needing the cleartext username. Absent on legacy grants written before the
   * bundle existed (treated as version 0, exact-match only).
   */
  identityHashes?: string[];
  /**
   * Version of the variant-generation algorithm used to compute
   * {@link identityHashes}. `0`/absent means the bundle is missing (legacy
   * grant) and the reader must degrade to exact `username_hash` matching and
   * flag the grant for backfill.
   */
  identityHashesV?: number;
  /**
   * RSA-hybrid ciphertext of `{ username, tenantLabel?, adminUsername? }`
   * wrapped to this device's encryption public key. `$publicinfos`-readable
   * (the server forwards it during discovery) but not decryptable without the
   * device private key. Absent on grants written before per-device join
   * bootstrap.
   */
  joinResponseWrapped?: string;
}

/**
 * A single device's key pair on a grant document (docs/accesscontrol.md §6.5).
 *
 * Newer grants store an array of these objects (`userKeyPairs`) instead of two
 * parallel `userSigningPublicKeys` / `userEncryptionPublicKeys` arrays, so that
 * each device's signing and encryption keys stay paired and can carry an
 * optional human-readable `label` (e.g. a date or a note about the device
 * type). Readers remain backward-compatible with the older array/scalar forms.
 *
 * On disk, active and revoked devices live in two separate lists: `userKeyPairs`
 * holds the ACTIVE devices, and `revokedUserKeyPairs` holds the RETAINED revoked
 * devices (docs/accesscontrol.md §6.5). The {@link revoked}/{@link revokedAt}
 * fields below are the in-memory representation produced by the grant-key
 * extractors regardless of which list a pair came from; writers partition pairs
 * back into the two lists by their {@link revoked} flag.
 */
export interface GrantKeyPair {
  /** Ed25519 signing public key (PEM) — the device's identity. */
  signingPublicKey: string;
  /** RSA-OAEP encryption public key (PEM) paired with the signing key. */
  encryptionPublicKey: string;
  /** Optional human-readable label for this device/key pair. */
  label?: string;
  /**
   * Trusted-time (ms since Unix epoch) at which this device was added to the
   * grant (first registration or later multi-device append). Retained when the
   * device is revoked so admin UIs can still show when it was granted. Optional
   * for legacy grants written before this field existed.
   */
  addedAt?: number;
  /**
   * When true, this device's access has been revoked but the pair is RETAINED
   * on the grant document (docs/accesscontrol.md §6.5) so admin UIs can list
   * revoked devices and optionally restore them. Revoked pairs are excluded
   * from the active key arrays the server/auth read, so they cannot
   * authenticate or decrypt new data. Absent/false means active.
   */
  revoked?: boolean;
  /**
   * Trusted-time (ms since Unix epoch) at which this device was revoked. Set
   * together with {@link revoked}; cleared when the device is restored.
   */
  revokedAt?: number;
  /**
   * RSA-hybrid ciphertext of `{ username, tenantLabel?, adminUsername? }`
   * wrapped to this device's encryption public key. Lives on the `$publicinfos`
   * grant envelope so discovery can deliver the registered name without
   * `default`.
   */
  joinResponseWrapped?: string;
}

/** A {@link GrantKeyPair} enriched with its current remote-wipe status (§6.5). */
export interface GrantKeyPairInfo extends GrantKeyPair {
  /** True when this device's signing key is flagged for a remote wipe. */
  wipeRequested: boolean;
}

export interface MindooTenantDirectory {

  /**
   * Adds a new user to the tenant, or appends a device key pair when the same
   * username is already registered (§6.5 multi-device). The registration
   * operation is signed with the administration key (signing only, not encryption).
   *
   * If an active grant already includes these exact keys, this is a no-op.
   * If an active grant exists for the username with different keys, the new
   * signing+encryption pair (and optional `label`) is merged into that grant
   * via {@link addUserKeys} — the join-request / second-device path.
   * 
   * @param userId The user ID to register
   * @param administrationPrivateKey The administration private key to sign the registration operation with (signing only)
   * @param administrationPrivateKeyPassword The password to decrypt the administration private key
   * @param userDetails The user details to register (ignored when appending a device to an existing grant)
   * @param label Device label for this key pair (§6.5). Optional for existing
   *   test/register paths; required when granting access via {@link MindooTenant.approveJoinRequest}.
   * @return A promise that resolves when the user is registered
   */
  registerUser(userId: PublicUserId, administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
    userDetails?: DirectoryUserDetails,
    label?: string,
    options?: { distributeKeyIds?: string[] },
  ): Promise<void>;

  /**
   * Registers several users like {@link registerUser}, one after another,
   * decrypting the administration key only once for the whole batch instead
   * of several times per user. Each registration is checked and signed
   * exactly as a single call would; a failure stops the batch, users before
   * it stay registered.
   */
  registerUsers?(
    users: Array<{
      userId: PublicUserId;
      userDetails?: DirectoryUserDetails;
      label?: string;
      options?: { distributeKeyIds?: string[] };
    }>,
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void>;

  /**
   * Revokes a user's access by removing their keys from the grant document
   * (docs/accesscontrol.md §6.5). Revocation is an in-place edit of the grant
   * document's key arrays; there is no separate revocation document. This
   * prevents the user from decrypting future changes, but they retain access to
   * previously decrypted changes (append-only limitation).
   *
   * By default (no `options.signingKeys`) the user is fully revoked: all of
   * their signing and encryption keys are removed. To revoke a single
   * device/key, pass the specific keys to remove.
   *
   * BREAKING CHANGE: the previous signature took a positional `requestDataWipe`
   * boolean. It now takes an options object so that specific keys can be
   * targeted instead of always removing all access.
   *
   * @param username The username to revoke (format: "CN=<username>/O=<tenantId>")
   * @param options.signingKeys Specific signing keys to remove; omit/empty to fully revoke the user.
   * @param options.encryptionKeys Specific encryption keys to remove; ignored on a full revocation (all are removed).
   * @param options.requestDataWipe If true, the removed devices are flagged for a remote wipe so their locally cached data is deleted on next sync.
   * @param administrationPrivateKey The administration private key to sign the change (signing only)
   * @param administrationPrivateKeyPassword The password to decrypt the administration private key
   * @return A promise that resolves when the user is revoked
   */
  revokeUser(
    username: string,
    options: { signingKeys?: string[]; encryptionKeys?: string[]; requestDataWipe?: boolean },
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string
  ): Promise<void>;

  /**
   * Validates a public signing key by checking if it belongs to a trusted user in the tenant.
   * This is used for signature verification when loading changes from the append-only store.
   * 
   * @param publicKey The public signing key to validate (Ed25519, PEM format)
   * @param opts.forceRefresh When true, bypass the trust-cache refresh interval
   *   and synchronize the directory state before validating. Used on the server
   *   push path so a freshly revoked key cannot still be accepted for up to
   *   `DIRECTORY_SYNC_INTERVAL_MS` (audit #4, revocation lag).
   * @return True if the public key belongs to a trusted (registered and not revoked) user, false otherwise
   */
  validatePublicSigningKey(
    publicKey: string,
    opts?: { forceRefresh?: boolean },
  ): Promise<boolean>;

  /**
   * Create or update the tenant-wide default access policy
   * (docs/accesscontrol.md §6.1). Creating this document is what activates
   * access control for the tenant. Only the supplied fields are written.
   *
   * @param policy The policy fields to write (omitted fields keep their stored value / take their documented default).
   * @param administrationPrivateKey The administration private key to sign the change (signing only).
   * @param administrationPrivateKeyPassword The password to decrypt the administration private key.
   * @returns A promise that resolves when the policy has been written.
   */
  setDefaultAccessPolicy?(
    policy: Partial<Omit<DefaultAccessPolicyDoc, "form" | "type">>,
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void>;

  /**
   * Require the v2 metadata-binding entry signature from now on, for a tenant
   * created before that became the default (`requireMetadataSignatureSince`).
   *
   * New entries then must carry `metadataSignature`; history from before the
   * cutoff keeps verifying with the legacy signature. Safe to call on any
   * tenant: one that already has a cutoff is left alone, and a tenant without
   * a default policy document gets one with access checks still switched off,
   * because creating that document is otherwise what turns access control on.
   *
   * @returns The cutoff now in force, and whether this call set it.
   */
  requireV2EntrySignatures?(
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<{ since: number; changed: boolean }>;

  /**
   * Create or update a per-database access policy override (§6.2). Fields set
   * here override the tenant default for `dbid`; unset fields inherit it.
   *
   * @param dbid The database the policy override applies to.
   * @param policy The policy fields to write (omitted fields inherit the tenant default for `dbid`).
   * @param administrationPrivateKey The administration private key to sign the change (signing only).
   * @param administrationPrivateKeyPassword The password to decrypt the administration private key.
   * @returns A promise that resolves when the policy override has been written.
   */
  setDatabaseAccessPolicy?(
    dbid: string,
    policy: Partial<Omit<DefaultAccessPolicyDoc, "form" | "type">>,
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void>;

  /**
   * Create or replace an access-control rule (§6.3). A rule carrying
   * `withfields` is Tier 2 (client-enforced); otherwise it is Tier 1
   * (server-enforced).
   *
   * @param rule The rule definition.
   * @param rule.ruleId Stable rule id; surfaced in `AccessDecision.matchedRuleId` and used to replace an existing rule.
   * @param rule.type The operation the rule governs (`doc_create`, `doc_change`, …).
   * @param rule.dbid The database the rule applies to, or `"*"` for all databases (defaults to `"*"` when omitted).
   * @param rule.action Whether the rule grants (`"allow"`) or revokes (`"deny"`) access (deny overrides allow).
   * @param rule.users_hashes Precomputed user/group hashes plus pseudo-tokens (`$everyone`, `$admin`, `$author`) the rule targets.
   * @param rule.usernames Cleartext usernames to target; hashed and stored, and kept (encrypted) for admin-UI display.
   * @param rule.groups Cleartext group names to target; hashed and stored alongside `usernames`.
   * @param rule.withfields Tier 2 content clauses; their presence makes the rule client-enforced only.
   * @param rule.description Optional human-readable description for admin UIs.
   * @param administrationPrivateKey The administration private key to sign the change (signing only).
   * @param administrationPrivateKeyPassword The password to decrypt the administration private key.
   * @returns A promise that resolves when the rule has been written.
   */
  createAccessRule?(
    rule: {
      ruleId: string;
      type: RuleType;
      dbid?: string;
      action?: "allow" | "deny";
      users_hashes?: string[];
      usernames?: string[];
      groups?: string[];
      withfields?: WithFieldClause[];
      description?: string;
      /** `doc_deposit` only (docs/accesscontrol.md §6.10). */
      maxRecipients?: number;
      /** `doc_deposit` only (§6.10): allowed prefixes of deposited document ids. */
      docIdPrefixes?: string[];
    },
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void>;

  /**
   * List access-control rules in effect (§9), optionally filtered. Each rule
   * may carry decrypted `targets` (usernames/groups) for admin-UI display when
   * the rule was authored with cleartext names and the caller holds the tenant
   * default key; otherwise only the raw `users_hashes` are available.
   *
   * @param filter Optional narrowing by rule `type` and/or `dbid`.
   * @returns The matching rules, each optionally augmented with decrypted `targets`.
   */
  listRules?(
    filter?: { type?: RuleType; dbid?: string },
  ): Promise<Array<AclRuleDoc & { targets?: RuleTargets }>>;

  /**
   * Delete an access-control rule by id (§9).
   *
   * @param ruleId The id of the rule to delete.
   * @param administrationPrivateKey The administration private key to sign the change (signing only).
   * @param administrationPrivateKeyPassword The password to decrypt the administration private key.
   * @returns A promise that resolves when the rule has been deleted.
   */
  deleteRule?(
    ruleId: string,
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void>;

  /**
   * Add (or refresh) a trusted witness (§6.4).
   *
   * @param witness The witness to trust.
   * @param witness.witnessPublicKey The witness's Ed25519 signing public key (PEM).
   * @param witness.serverUrl Optional URL of the witness/sync server, for display.
   * @param administrationPrivateKey The administration private key to sign the change (signing only).
   * @param administrationPrivateKeyPassword The password to decrypt the administration private key.
   * @returns A promise that resolves when the witness has been written.
   */
  addTrustedWitness?(
    witness: { witnessPublicKey: string; serverUrl?: string },
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void>;

  /**
   * Remove a trusted witness by its public key (§6.4).
   *
   * @param witnessPublicKey The Ed25519 signing public key (PEM) of the witness to remove.
   * @param administrationPrivateKey The administration private key to sign the change (signing only).
   * @param administrationPrivateKeyPassword The password to decrypt the administration private key.
   * @returns A promise that resolves when the witness has been removed.
   */
  removeTrustedWitness?(
    witnessPublicKey: string,
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void>;

  /**
   * Add device key pairs to a user's grant (§6.5 key rollover / new device).
   *
   * BREAKING CHANGE: previously took parallel `signingKeys` / `encryptionKeys`
   * string arrays. It now takes an array of {@link GrantKeyPair} objects so the
   * signing and encryption keys stay paired and can carry an optional `label`.
   * Existing pairs are merged by signing key (a new entry with the same signing
   * key updates its encryption key/label).
   *
   * @param username The user whose grant to add device key pairs to (format: "CN=<username>/O=<tenantId>").
   * @param keyPairs The device key pairs (paired signing + encryption keys, optional `label`) to add or merge.
   * @param administrationPrivateKey The administration private key to sign the change (signing only).
   * @param administrationPrivateKeyPassword The password to decrypt the administration private key.
   * @returns A promise that resolves when the keys have been added.
   */
  addUserKeys?(
    username: string,
    keyPairs: GrantKeyPair[],
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void>;

  /**
   * Remove keys from a user's grant by signing key (and optionally encryption
   * key) (§6.5 revoke a device/key). Removing a signing key removes its entire
   * paired entry.
   *
   * @param username The user whose keys to remove (format: "CN=<username>/O=<tenantId>").
   * @param signingKeys The signing public keys whose paired entries to remove.
   * @param encryptionKeys The encryption public keys to remove (typically the pairs of `signingKeys`).
   * @param administrationPrivateKey The administration private key to sign the change (signing only).
   * @param administrationPrivateKeyPassword The password to decrypt the administration private key.
   * @returns A promise that resolves when the keys have been removed.
   */
  removeUserKeys?(
    username: string,
    signingKeys: string[],
    encryptionKeys: string[],
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void>;

  /**
   * Set or clear the human-readable label of a device's key pair, identified by
   * its signing public key (§6.5). Pass an empty/whitespace label to clear it.
   * No-op if the user has no key pair with that signing key.
   *
   * @param username The user whose device label to set (format: "CN=<username>/O=<tenantId>").
   * @param signingPublicKey The signing public key identifying the device key pair to label.
   * @param label The new label; empty/whitespace clears the existing label.
   * @param administrationPrivateKey The administration private key to sign the change (signing only).
   * @param administrationPrivateKeyPassword The password to decrypt the administration private key.
   * @returns A promise that resolves when the label has been written.
   */
  setKeyPairLabel?(
    username: string,
    signingPublicKey: string,
    label: string,
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void>;

  /**
   * List a user's currently-granted device key pairs (§6.5), each with its
   * optional label and current remote-wipe status. Returns one entry per
   * signing key; revoked keys (removed from the grant) are not included.
   * Useful for admin UIs that let an operator pick specific devices to revoke
   * or relabel.
   *
   * @param username The user whose active device key pairs to list (format: "CN=<username>/O=<tenantId>").
   * @returns The user's active device key pairs, each with its label and remote-wipe status.
   */
  getUserKeyPairs?(username: string): Promise<GrantKeyPairInfo[]>;

  /**
   * Read a user's grant overview for an admin "manage user" UI (§6.5): the
   * decrypted user-details payload, the active device key pairs, and the
   * retained revoked device key pairs (each with `revokedAt` + remote-wipe
   * status). Requires the tenant default key to decrypt details.
   *
   * @param username The user whose grant overview to read (format: "CN=<username>/O=<tenantId>").
   * @returns The decrypted `details` (or null), the `activeDevices`, and the retained `revokedDevices` (each with remote-wipe status).
   */
  getUserGrantOverview?(username: string): Promise<{
    details: DirectoryUserDetails | null;
    activeDevices: GrantKeyPairInfo[];
    revokedDevices: Array<GrantKeyPair & { wipeRequested: boolean }>;
  }>;

  /**
   * Apply a batch of admin-signed edits to a user's grant in a single change per
   * grant document (§6.5): rewrite `details`, recompute the `identity_hashes`
   * bundle, set per-device labels, revoke/restore devices (retaining revoked
   * pairs with `revoked`/`revokedAt`), and set the remote-wipe set. Backs the
   * Haven "Manage user" dialog's batched Save.
   *
   * @param username The user whose grant to update (format: "CN=<username>/O=<tenantId>").
   * @param changes The batched edits to apply.
   * @param changes.details Rewritten user-details payload (also recomputes the `identity_hashes` bundle).
   * @param changes.deviceLabels Map of signing public key → new label for the user's devices.
   * @param changes.revokeSigningKeys Signing keys whose devices to revoke (moved to the revoked list with `revokedAt`).
   * @param changes.restoreSigningKeys Signing keys whose previously-revoked devices to restore to active.
   * @param changes.wipeSigningKeys Signing keys whose devices to flag for remote wipe.
   * @param administrationPrivateKey The administration private key to sign the change (signing only).
   * @param administrationPrivateKeyPassword The password to decrypt the administration private key.
   * @returns A promise that resolves when the grant has been updated.
   */
  updateUserGrant?(
    username: string,
    changes: {
      details?: DirectoryUserDetails;
      deviceLabels?: Record<string, string>;
      revokeSigningKeys?: string[];
      restoreSigningKeys?: string[];
      wipeSigningKeys?: string[];
    },
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void>;

  /**
   * Request a remote wipe of specific devices by signing public key (§6.5).
   *
   * @param username The user who owns the devices (format: "CN=<username>/O=<tenantId>").
   * @param signingKeys The signing public keys of the devices to flag for remote wipe.
   * @param administrationPrivateKey The administration private key to sign the change (signing only).
   * @param administrationPrivateKeyPassword The password to decrypt the administration private key.
   * @returns A promise that resolves when the wipe directive has been written.
   */
  requestDeviceWipe?(
    username: string,
    signingKeys: string[],
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void>;

  /**
   * Cancel a previously-requested device wipe (§6.5).
   *
   * @param username The user who owns the devices (format: "CN=<username>/O=<tenantId>").
   * @param signingKeys The signing public keys whose pending wipe directive to clear.
   * @param administrationPrivateKey The administration private key to sign the change (signing only).
   * @param administrationPrivateKeyPassword The password to decrypt the administration private key.
   * @returns A promise that resolves when the wipe directive has been cleared.
   */
  cancelDeviceWipe?(
    username: string,
    signingKeys: string[],
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void>;

  /**
   * Whether access control is currently active for this tenant (§6.1, §7).
   *
   * @returns `true` when a default policy exists and the master kill-switch is not engaged, otherwise `false`.
   */
  isAccessControlActive?(): Promise<boolean>;

  /**
   * Predict whether the current user may perform `op` on `dbid` (§9).
   *
   * @param op The write operation to predict (`doc_create`, `doc_change`, …).
   * @param dbid The database the operation would target.
   * @param candidateDoc Optional candidate document content, for evaluating Tier 2 (`withfields`) content rules.
   * @returns The {@link AccessDecision} that would result for the current user.
   */
  canDo?(op: RuleType, dbid: string, candidateDoc?: Record<string, unknown>): Promise<AccessDecision>;

  /**
   * Audit: was `username` allowed to perform `op` on `dbid` at trusted time
   * `at`? (§9) Evaluates against the directory state as it was at `at`, so
   * historical decisions can be explained.
   *
   * @param op The write operation to evaluate (`doc_create`, `doc_change`, …).
   * @param username The user whose access to evaluate (format: "CN=<username>/O=<tenantId>").
   * @param dbid The database the operation targets.
   * @param at The trusted time (ms epoch) selecting the historical directory-state node to evaluate against.
   * @param candidateDoc Optional candidate document content, for evaluating Tier 2 (`withfields`) content rules.
   * @returns The {@link AccessDecision} that applied at `at`.
   */
  wasAllowedAt?(
    op: RuleType,
    username: string,
    dbid: string,
    at: number,
    candidateDoc?: Record<string, unknown>,
  ): Promise<AccessDecision>;

  /**
   * Evaluate the full client-side write ruleset (Tier 1 + Tier 2) for a
   * candidate write at `trustedTime` (docs/accesscontrol.md §7, §9.1).
   * `beforeDoc`/`afterDoc` are only consulted by Tier 2 (`withfields`) content
   * rules. Used by the SDK write prechecks and by materialization-time
   * enforcement.
   *
   * @param input The candidate write to evaluate.
   * @param input.op The write operation being evaluated (`doc_create`, `doc_change`, …).
   * @param input.dbid The database the write targets.
   * @param input.signingKey The author's Ed25519 signing public key (PEM); resolved to a user identity for rule matching.
   * @param input.trustedTime The entry's trusted time (ms epoch) — selects the directory-state node the rules are evaluated against (§8).
   * @param input.isAuthor Whether the signer is the original creator of the target document, for `$author` ownership rules.
   * @param input.beforeDoc The document state before the change (for `when: "before"` clauses), or `null` when unavailable/not needed.
   * @param input.afterDoc The document state with the candidate change applied (for `when: "after"` clauses), or `null` when unavailable/not needed.
   * @returns The {@link AccessDecision} (allow/deny, deciding rule id, and tier).
   */
  evaluateClientAccess?(input: {
    op: RuleType;
    dbid: string;
    signingKey: string;
    trustedTime: number;
    isAuthor: boolean;
    beforeDoc: Record<string, unknown> | null;
    afterDoc: Record<string, unknown> | null;
  }): Promise<AccessDecision>;

  /**
   * The trusted time from which on the signer's group memberships are the
   * current ones, `-Infinity` when they never were different. Lets a database
   * find the entries whose verdict depends on an earlier membership.
   */
  getGroupMembershipStableSince?(signingKey: string): Promise<number>;

  /**
   * Whether two signing keys belong to the same person (same `username_hash`
   * grant) when resolved at the given trusted times. Used to evaluate `$author`
   * at grant level rather than device-key equality.
   *
   * The creator is resolved at `creatorTrustedTime` (typically the trusted time
   * of the `doc_create` entry) so authorship survives retirement of the
   * creating device. The signer is resolved at `signerTrustedTime` so a
   * revoked device cannot act as `$author`.
   */
  isSamePerson?(input: {
    creatorSigningKey: string;
    signerSigningKey: string;
    creatorTrustedTime: number;
    signerTrustedTime: number;
  }): Promise<boolean>;

  /**
   * The `username_hash` of the grant that contained `signingKey` at trusted
   * time `T`, or `null` when the key was not an active grant member then.
   */
  resolveUsernameHashForSigningKey?(signingKey: string, trustedTime: number): Promise<string | null>;

  /**
   * The person who created something with `signingKey`, also when the device
   * was revoked since. For ownership of personal documents only.
   */
  resolveCreatorUsernameHash?(signingKey: string, trustedTime: number): Promise<string | null>;

  /**
   * The person's admin-granted device self-grant delegation
   * (docs/userkeys.md §9), read from the grant(s) with `usernameHash`, or
   * `null` when the admin never granted it.
   */
  getDeviceSelfGrantForUsernameHash?(usernameHash: string): Promise<DeviceSelfGrant | null>;

  /**
   * The person a signing key acts for at trusted time `T`: a device on their
   * grant, or a device with a valid certificate (docs/userkeys.md §9.6).
   * `null` when neither.
   */
  resolveSignerToGrant?(
    signingKey: string,
    trustedTime: number,
  ): Promise<{ grant: { usernameHash: string }; via: "grant" | "certificate" } | null>;

  /**
   * The tenant-wide trusted-time cutoff from which a new User-Key generation
   * must be signed to count (`requireUserKeyGenerationSignatureSince` in the
   * default policy, docs/userkeys.md §9.3), or `undefined` when none is set.
   */
  getRequireUserKeyGenerationSignatureSince?(): Promise<number | undefined>;

  /**
   * Whether a Tier 2 (`withfields`) content rule exists for `op` on `dbid` at
   * the current head state. Lets callers skip materializing before/after
   * documents when only Tier 1 checks apply (§9.1).
   *
   * @param op The write operation to check for content rules.
   * @param dbid The database to check (a rule with `dbid: "*"` also matches).
   * @returns `true` if at least one matching Tier 2 (`withfields`) rule exists, otherwise `false`.
   */
  hasWriteContentRules?(op: RuleType, dbid: string): Promise<boolean>;

  /**
   * Whether judging `op` in `dbid` at trusted time `T` may read document
   * contents (a Tier 2 rule existed for it then). Used by the history index
   * to judge entries without decrypting them.
   */
  writeRulesReadContentAt?(op: RuleType, dbid: string, T: number): Promise<boolean>;

  /**
   * A value that differs whenever the inputs of write verdicts may have
   * changed; `null` when this cannot be told.
   */
  getWriteVerdictStamp?(): Promise<string | null>;

  /**
   * The directory revisions write verdicts in `dbid` depend on, with the
   * trusted time each counts from (docs/history-index.md, "Access control").
   */
  getWriteVerdictRevisions?(
    dbid: string,
  ): Promise<{ revisions: AccessRevision[]; metadataSignatureSince: number | null }>;

  /**
   * A digest of what write verdicts read about a signer regardless of the
   * entry's time (names, groups, device certificates, guest access).
   */
  getSignerVerdictState?(signingKey: string): Promise<string>;

  /**
   * The effective `defaultCreateKeyId` for `dbid` at the current head state, or
   * `undefined` when unconstrained (§6.7). A create-time convenience used to
   * resolve the key a `doc_create` uses when the caller does not pass one.
   *
   * @param dbid The database whose effective default create-key to resolve (per-DB policy overrides the tenant default).
   * @returns The configured default `decryptionKeyId`, or `undefined` when no policy applies, the master switch is engaged, or no default is set (callers fall back to `"default"`).
   */
  getEffectiveDefaultCreateKeyId?(dbid: string): Promise<string | undefined>;

  /**
   * The set of trusted witness signing keys (PEM) as of trusted time `T` (§5,
   * §6.4). Used to verify witness receipts during materialization.
   *
   * @param T The trusted time (ms epoch) selecting the directory-state node to read the trusted-witness list from.
   * @returns The set of trusted witness Ed25519 signing public keys (PEM) in effect at `T`.
   */
  getTrustedWitnessKeysAt?(T: number): Promise<Set<string>>;

  /**
   * Whether `signingKey` is a tenant admin at trusted time `T`
   * (docs/accesscontrol.md §6.13): the root admin key (`administrationPublicKey`)
   * always; a delegated admin key while its admin-key document's window
   * (`validFrom ≤ T < validUntil`, witness time) covers `T`.
   *
   * @param signingKey Ed25519 signing public key (PEM).
   * @param T Trusted time (ms epoch); `Number.MAX_SAFE_INTEGER` means the directory head judged now.
   * @returns True when the key may act as an administrator at `T`.
   */
  isAdminAt?(signingKey: string, T: number): Promise<boolean>;

  /**
   * Whether the signer of a stored entry counts as a tenant admin for that
   * entry (docs/accesscontrol.md §6.13): the root always; a delegated admin key
   * when it was an admin at the entry's witness time (the receipt is
   * verified), so what it signed inside its window stays valid after a
   * deactivation and an entry stamped in a gap never counts. An entry without a
   * receipt counts only when this process signed it and the key is an admin now.
   *
   * @param entry Metadata of the entry, with its witness receipt fields.
   * @param dbid Database the entry belongs to (part of the signed receipt).
   */
  isAdminSignedEntry?(entry: StoreEntryMetadata, dbid: string): Promise<boolean>;

  /**
   * The delegated admin keys at the directory head, with window, name and
   * status at "now" (§6.13). The root admin key is not listed.
   *
   * @returns One entry per delegated admin key, oldest first.
   */
  listAdminKeys?(): Promise<AdminKeyInfo[]>;

  /**
   * The delegated admin keys as the directory knew them at trusted time `T` (§6.13).
   *
   * @param T Trusted time (ms epoch).
   * @returns One entry per delegated admin key known at `T`, status judged at `T`.
   */
  getAdminKeysAt?(T: number): Promise<AdminKeyInfo[]>;

  /**
   * Make a signing key a delegated administrator (§6.13). Root admin key only.
   * Writes `acl_adminkey_<fingerprint>` and records the admin in
   * `tenantsetup.administrators`. Re-adding a deactivated key reactivates it
   * from the witness time of this write on.
   *
   * @param admin The admin device: its public keys, the admin's name, an optional device label, an optional later start and an optional end.
   * @param administrationPrivateKey The ROOT administration private key.
   * @param administrationPrivateKeyPassword Its password.
   */
  addAdminKey?(
    admin: {
      signingPublicKey: string;
      encryptionPublicKey: string;
      name: string;
      label?: string;
      validFrom?: number;
      validUntil?: number;
    },
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void>;

  /**
   * Set or clear the window of a delegated admin key (§6.13). Root admin key
   * only. `validUntil` in the future schedules the end; a value before this
   * write's witness time is raised to it (no retroactive deactivation).
   * `validUntil: null` on an ended key reactivates it from now on.
   *
   * @param signingPublicKey The delegated admin's signing public key (PEM).
   * @param validity New `validFrom` / `validUntil` (ms, witness time); `null` clears a bound.
   * @param administrationPrivateKey The ROOT administration private key.
   * @param administrationPrivateKeyPassword Its password.
   */
  setAdminKeyValidity?(
    signingPublicKey: string,
    validity: { validFrom?: number | null; validUntil?: number | null },
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void>;

  /**
   * The canonical write-time hash for `username` (the value stored in a
   * distribution's `pushto`/`pullfrom` hash lists). Used to build `pullfrom`
   * entries when removing a user.
   *
   * @param username The user to hash (format: "CN=<username>/O=<tenantId>").
   * @returns The salted, normalized username hash.
   */
  getUsernameHash?(username: string): Promise<string>;
  getUsernameHashCandidates?(username: string): Promise<string[]>;

  /**
   * All ACTIVE (non-revoked) RSA encryption public keys (PEM) for `username` —
   * one per active device. Used to wrap a key for every device of a recipient.
   *
   * @param username The user to resolve (format: "CN=<username>/O=<tenantId>").
   * @returns The de-duplicated active encryption public keys.
   */
  getUserEncryptionPublicKeys?(username: string): Promise<string[]>;

  /**
   * Wrap every stored version of `keyId` (from the caller's KeyBag) to ALL
   * active encryption devices of `username`, producing the `pushto` device-map
   * shape used by the distribution doc and request URI. Throws if the caller
   * lacks the key or the recipient has no active encryption device.
   *
   * @param keyId The symmetric key (in the caller's KeyBag) to wrap.
   * @param username The recipient (format: "CN=<username>/O=<tenantId>").
   * @returns The recipient's wrapped device material.
   */
  wrapKeyForUserDevices?(keyId: string, username: string): Promise<KeyDistributionPushRecipient>;
  wrapKeyForUser?(
    keyId: string,
    username: string,
    publicKeyOverride?: string,
  ): Promise<KeyDistributionPushRecipient | null>;

  /**
   * Merge `username` into each listed key-distribution document, wrapping to
   * the person's published User-Key. Users without a published User-Key are
   * skipped (pending), not wrapped to device keys.
   */
  autoDistributeKeysToUser?(
    username: string,
    keyIds: string[],
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
    publicKeyOverride?: string,
  ): Promise<void>;

  /**
   * The version manifest (`{createdAt, fingerprint}`) of `keyId` from the
   * caller's KeyBag — the source of truth for a distribution's `keyVersions`.
   *
   * @param keyId The symmetric key to read versions for.
   * @returns The version manifest (empty when the key is not held).
   */
  getKeyVersionManifest?(keyId: string): Promise<KeyVersionRef[]>;

  /**
   * Admin-sign and upsert the singleton `acl_keydistribution_<keyId>` document
   * from a request (built in-dialog or decoded from a request URI).
   *
   * @param request The full desired distribution state.
   * @param administrationPrivateKey The administration private key to sign the change (signing only).
   * @param administrationPrivateKeyPassword The password to decrypt the administration private key.
   */
  publishKeyDistribution?(
    request: KeyDistributionRequest,
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void>;

  /**
   * List all key-distribution documents at the directory head, decrypting
   * display fields when the tenant default key is held.
   *
   * @returns The distribution views.
   */
  listKeyDistributions?(): Promise<KeyDistributionView[]>;

  /**
   * Delete the singleton distribution document for `keyId` (admin-signed).
   *
   * @param keyId The distributed key id.
   * @param administrationPrivateKey The administration private key to sign the change.
   * @param administrationPrivateKeyPassword The password to decrypt the administration private key.
   */
  deleteKeyDistribution?(
    keyId: string,
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void>;

  /**
   * The key ids managed by a distribution at the directory head where `username`
   * is in the `pushto` list (managed status is derived, never persisted).
   *
   * @param username The user to resolve managed keys for.
   * @returns The managed key ids.
   */
  getManagedKeyIds?(username: string): Promise<string[]>;

  /**
   * The decryption key ids revoked for `username` at the directory head (every
   * `acl_keydistribution_<keyId>` whose `pullfrom` list matches the user).
   * Protected ids are never reported. Used client-side to bulk-remove revoked
   * keys from the KeyBag, and as the basis for the server's pull/push blacklist.
   * Optional.
   *
   * @param username The user to resolve revoked keys for.
   * @returns The revoked decryption key ids.
   */
  getRevokedDecryptionKeyIdsForUser?(username: string): Promise<string[]>;

  /**
   * Signing-key variant of {@link getRevokedDecryptionKeyIdsForUser} for the
   * sync server, which authenticates principals by signing public key. Resolves
   * the key to its user, then derives the revoked ids in hash space. The tenant
   * admin and non-user (service) keys are never revoked. Optional.
   *
   * @param signingKey The principal's signing public key (Ed25519, PEM).
   * @returns The revoked decryption key ids for that principal.
   */
  getRevokedDecryptionKeyIdsForSigningKey?(signingKey: string): Promise<string[]>;

  /**
   * Admin-sign and upsert the singleton `acl_appdistribution_<appId>` document
   * from a request (built in-dialog or decoded from a request URI). The payload
   * is a Haven application registration; recipient lists support users and
   * groups (docs/accesscontrol.md §13).
   *
   * @param request The full desired distribution state.
   * @param administrationPrivateKey The administration private key to sign the change (signing only).
   * @param administrationPrivateKeyPassword The password to decrypt the administration private key.
   */
  publishAppDistribution?(
    request: AppDistributionRequest,
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void>;

  /**
   * List all app-distribution documents at the directory head, decrypting
   * display + payload fields when the tenant default key is held.
   *
   * @returns The app-distribution views.
   */
  listAppDistributions?(): Promise<AppDistributionView[]>;

  /**
   * Delete the singleton app-distribution document for `appId` (admin-signed).
   *
   * @param appId The distributed app id.
   * @param administrationPrivateKey The administration private key to sign the change.
   * @param administrationPrivateKeyPassword The password to decrypt the administration private key.
   */
  deleteAppDistribution?(
    appId: string,
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void>;

  /**
   * The per-user app-distribution reconcile plan at the directory head: `have`
   * is every app the user is entitled to (pushto user/group, pull wins), and
   * `notHave` is every other distributed app id. Drives the Haven post-sync
   * install/update/remove pass (docs/accesscontrol.md §13).
   *
   * @param username The user to resolve the plan for.
   * @returns The reconcile plan.
   */
  getAppDistributionsForCurrentUser?(username: string): Promise<AppDistributionReconcilePlan>;

  /**
   * The app ids `username` is entitled to receive via `pushto` at the directory
   * head (managed status is derived, never persisted).
   *
   * @param username The user to resolve managed apps for.
   * @returns The managed app ids.
   */
  getManagedAppIds?(username: string): Promise<string[]>;

  /**
   * Admin-sign and upsert the `acl_syncsetuppolicy_<policyId>` document from a
   * sync setup policy request. Pre-configures (and optionally permanently
   * enforces) a set of databases on the targeted users'/groups' Haven Sync page.
   *
   * @param request The sync setup policy request (built in-dialog or decoded from a request URI).
   * @param administrationPrivateKey The administration private key to sign the change (signing only).
   * @param administrationPrivateKeyPassword The password to decrypt the administration private key.
   */
  publishSyncSetupPolicy?(
    request: SyncSetupPolicyRequest,
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void>;

  /**
   * List all sync-setup-policy documents at the directory head as views
   * (decrypting display fields when the tenant default key is held).
   *
   * @returns The sync setup policy views.
   */
  listSyncSetupPolicies?(): Promise<SyncSetupPolicyView[]>;

  /**
   * Delete the sync-setup-policy document for `policyId` (admin-signed).
   *
   * @param policyId The sync setup policy id.
   * @param administrationPrivateKey The administration private key to sign the change.
   * @param administrationPrivateKeyPassword The password to decrypt the administration private key.
   */
  deleteSyncSetupPolicy?(
    policyId: string,
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void>;

  /**
   * The per-user sync-setup reconcile plan at the directory head: the union of
   * databases the user is targeted for across all policies, each carrying the
   * effective lock state (locked when a `permanent` policy targets it and the
   * user is not released via `pullfrom`). Drives the Haven post-sync Sync-page
   * seed/lock pass.
   *
   * @param username The user to resolve the plan for.
   * @returns The reconcile plan.
   */
  getSyncSetupForCurrentUser?(username: string): Promise<SyncSetupPolicyReconcilePlan>;

  /**
   * Audit / time travel (§8): the head time-travel directory-state node ("now"),
   * after bringing the directory-state chain up to date. Carries the default
   * policy, per-database policies, rules, groups, user grants, and trusted
   * witnesses as they stand now. Used to drive the Haven directory-history UI.
   *
   * @returns The head {@link DirectoryStateNode} covering the current time.
   */
  getDirectoryStateHead?(): Promise<DirectoryStateNode>;

  /**
   * Audit / time travel (§8): the directory-state node covering trusted time
   * `T` — the directory exactly as it was at that point in time. Lets the Haven
   * directory-history UI inspect and diff users/groups/policies at any past
   * point between the collected trusted times of directory changes.
   *
   * @param T The trusted time (ms epoch) to resolve the directory state at.
   * @returns The {@link DirectoryStateNode} covering trusted time `T`.
   */
  getDirectoryStateAt?(T: number): Promise<DirectoryStateNode>;

  /**
   * Get a user's public keys from the directory.
   * Used for authentication (signature verification) and encryption (transport encryption).
   * 
   * @param username The username to look up (format: "CN=<username>/O=<tenantId>")
   * @return The user's public keys, or null if user not found or has been revoked
   */
  getUserPublicKeys(username: string): Promise<{
    signingPublicKey: string;
    encryptionPublicKey: string;
    details?: DirectoryUserDetails | null;
  } | null>;
  findGrantAccessDocuments?(username: string): Promise<MindooDoc[]>;

  /**
   * Look up a user by their public signing key.
   * This is useful for reverse-resolving historical change authors to friendly labels.
   *
   * @param publicKey The public signing key to look up (Ed25519, PEM format)
   * @return The matching user record, or null if no registration is known
   */
  getUserBySigningPublicKey(publicKey: string): Promise<DirectoryUserLookup | null>;

  /**
   * Every signing key (PEM) that {@link getUserBySigningPublicKey} may answer
   * for: keys on grant documents and devices certified by a person. A superset
   * is fine (revoked keys may be included); the server builds its device
   * discovery index from it and still verifies each hit with
   * {@link getUserBySigningPublicKey}. Optional: directories without it are
   * always scanned.
   */
  listDiscoverySigningKeys?(): Promise<string[]>;

  /**
   * Resolve the signing keys relevant to authenticating a device for `username`
   * (docs/accesscontrol.md §6.5): currently-granted (`active`) keys and keys an
   * admin has targeted for remote wipe (`wipeRequested`). The two are
   * independent. Optional: directories without remote-wipe support omit it.
   *
   * @param username The user whose signing-key universe to resolve (format: "CN=<username>/O=<tenantId>").
   * @returns The `active` (currently-granted) and `wipeRequested` (remote-wipe-targeted) signing public keys,
   *   and optionally the `revoked` keys (kept on a grant as revoked pairs and not active anywhere), so a
   *   server can tell a revoked device why it is refused.
   */
  getUserSigningKeyUniverse?(
    username: string,
  ): Promise<{ active: string[]; wipeRequested: string[]; revoked?: string[] }>;

  /**
   * When an admin revoked this device, or `null` when it was never revoked or
   * is active again. Unlike {@link getUserBySigningPublicKey} this also knows
   * devices that were revoked before this process started. Optional.
   *
   * @param signingKey The device signing public key (PEM).
   */
  getDeviceRevokedAt?(signingKey: string): Promise<number | null>;

  /**
   * If `signingKey` is the target of an admin-requested remote wipe (§6.5),
   * return the id of the admin-signed grant document carrying the directive
   * (else null). Used by the sync server to serve only that document to the
   * targeted device. Optional.
   *
   * @param signingKey The device signing public key (PEM) to check for a pending wipe directive.
   * @returns The grant document id carrying the wipe directive, or `null` when the key is not wipe-targeted.
   */
  getWipeGrantDocId?(signingKey: string): Promise<string | null>;

  /**
   * Let `username` deposit into personal databases with these prefixes
   * (docs/accesscontrol.md §6.11). Admin-signed change of the person's grant;
   * an empty list removes the right.
   */
  setGrantDepositPrefixes?(
    username: string,
    prefixes: string[],
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void>;

  /**
   * Deposit and access rights in other people's personal databases (§6.11);
   * fields left out stay as they are.
   */
  /**
   * The delegation record (`pbox_`) of the person whose grant is
   * `grantDocId`: who may sync their personal databases and the deposit keys
   * depositors seal to (docs/accesscontrol.md §6.11, "Delegation"). Only
   * records that person created count. Null when there is none.
   */
  getPersonalShares?(grantDocId: string): Promise<import("./personalShares").PersonalSharesRecord | null>;
  /**
   * The deposit-key record (`tbox_`) of a team mailbox: the public halves
   * depositors seal deliveries to. Only records created by a current member of
   * the team's group count. Null when there is none.
   */
  getTeamShares?(mailboxId: string): Promise<import("./teamShares").TeamSharesRecord | null>;
  /**
   * Guest tickets (docs/accesscontrol.md §6.14): issue one for a database of
   * the current user (push `userdirectory` afterwards). Returns the ticket's
   * private key once (PKCS#8, base64url) for the link.
   */
  createGuestTicket?(input: {
    mode: import("./guestTickets").GuestTicketMode;
    dbId: string;
    docId?: string;
    displayName: string;
    /** Required for deposit and read tickets; optional for knock tickets. */
    pin?: string;
    pinKind?: import("./guestTickets").GuestTicketPinKind;
    pinHint?: string;
    expiresAt: number;
    /** Knock: not usable before this time. */
    validFrom?: number;
    /** Knock: the inviter's longest call. */
    maxCallMs?: number;
    /** Knock: `"chat"` invites an external person into one chat (§6.16, PIN required). */
    purpose?: "chat";
    maxDocs?: number;
    maxUses?: number;
    maxBytes?: number;
    /** Read and deposit: days a browser may stay signed in without the PIN (1 to 30). */
    rememberDays?: number;
    pinParams?: Partial<import("./crypto/argon2id").Argon2idParams>;
    publicKey?: string;
  }): Promise<{
    ticketId: string;
    docId: string;
    record: import("./guestTickets").GuestTicketRecord;
    publicKey: string;
    privateKeyPkcs8?: string;
  }>;
  /** Revoke a ticket the current user issued. */
  revokeGuestTicket?(ticketId: string): Promise<void>;
  /** Give a ticket a new PIN (also lifts a lock for wrong PINs). */
  setGuestTicketPin?(
    ticketId: string,
    pin: string,
    options?: {
      pinKind?: import("./guestTickets").GuestTicketPinKind;
      pinHint?: string;
      pinParams?: Partial<import("./crypto/argon2id").Argon2idParams>;
    },
  ): Promise<void>;
  /** The tickets the current user issued (or of team mailboxes they are a member of). */
  listGuestTickets?(options?: { dbId?: string }): Promise<import("./guestTickets").GuestTicketInfo[]>;
  /** A ticket by id, or null. */
  getGuestTicket?(ticketId: string): Promise<import("./guestTickets").GuestTicketInfo | null>;
  /**
   * The ticket whose key signed an entry, or null: who delivered a document
   * ("via secured link, PIN confirmed", display name, ticket id).
   */
  getGuestTicketForSigningKey?(signingKey: string): Promise<import("./guestTickets").GuestTicketInfo | null>;
  /** Let a guest who knocked with a knock ticket into a call (§6.15). Push `userdirectory` afterwards. */
  createGuestAdmission?(input: {
    ticketId: string;
    guestSigningKey: string;
    guestEncryptionKey: string;
    rights?: import("./guestAdmissions").GuestAdmissionRight[];
    readFrom?: number;
    expiresAt?: number;
  }): Promise<{ admissionId: string; docId: string; record: import("./guestAdmissions").GuestAdmissionRecord }>;
  /** Put an admitted guest out (any member who can read the call's database). Push `userdirectory` afterwards. */
  revokeGuestAdmission?(admissionId: string): Promise<void>;
  /** Move an admission's end, e.g. renew a chat invitation (§6.16). Push `userdirectory` afterwards. Returns the end that counts. */
  extendGuestAdmission?(admissionId: string, expiresAt: number): Promise<number>;
  /** Admissions for a call's database (also ended ones). */
  listGuestAdmissions?(dbId: string): Promise<import("./guestAdmissions").GuestAdmissionInfo[]>;
  /** An admission by id, or null. */
  getGuestAdmission?(admissionId: string): Promise<import("./guestAdmissions").GuestAdmissionInfo | null>;
  /** Whether a guest key may be in a call now (the server's and the media gateway's check). */
  evaluateGuestAdmission?(
    signingKey: string,
    now?: number,
  ): Promise<
    | {
        ok: true;
        admission: import("./guestAdmissions").GuestAdmissionInfo;
        access: import("./guestAdmissions").GuestAdmissionAccess;
      }
    | { ok: false; reason: string; admission?: import("./guestAdmissions").GuestAdmissionInfo }
  >;
  /** Whether an entry of `dbId` is a delivery a guest ticket wrote. */
  isGuestTicketEntry?(
    entry: { createdByPublicKey: string; entryType: string; docId: string; decryptionKeyId?: string },
    dbId: string,
  ): Promise<boolean>;

  /** The delegation records that list `delegateGrantDocId` as a delegate (what was shared with that person). */
  listPersonalSharesDelegatedTo?(delegateGrantDocId: string): Promise<import("./personalShares").PersonalSharesRecord[]>;
  setGrantPersonalDatabaseRights?(
    username: string,
    rights: { depositPrefixes?: string[]; accessPrefixes?: string[]; depositDocIdPrefixes?: Record<string, string[]>; depositDatabases?: Record<string, string[]> },
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void>;

  /**
   * Check if a user has been revoked.
   * 
   * @param username The username to check (format: "CN=<username>/O=<tenantId>")
   * @return True if the user has been revoked (all grant access documents have been revoked), false otherwise
   */
  isUserRevoked(username: string): Promise<boolean>;

  /**
   * Admin-sign and write a document-history purge request to the directory from
   * a request (built in-dialog or decoded from an `mdb://doc-history-purge/...`
   * URI). Stored at the fixed id `acl_dochistorypurge_<requestId>` (one doc per
   * request; append-only audit record). The doc shell is `$publicinfos`-readable
   * so the sync server can read the cleartext `dbId` + `docIds` routing fields
   * and execute the purge; only `reason` is encrypted with the tenant default
   * key. Clients (and the server) process the request after a directory sync and
   * purge the requested documents from their stores (docs/accesscontrol.md §13).
   *
   * This is useful for GDPR compliance (right to be forgotten) and other
   * scenarios where document data must be removed from all systems.
   *
   * @param request The full unsigned purge request (db + doc ids + optional reason).
   * @param administrationPrivateKey The administration private key to sign the request.
   * @param administrationPrivateKeyPassword The password to decrypt the administration private key.
   * @return A promise that resolves when the purge request record is created.
   */
  publishDocHistoryPurge?(
    request: DocHistoryPurgeRequest,
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void>;

  /**
   * List all purge-request documents at the directory head, decrypting `reason`
   * when the tenant default key is held.
   *
   * @returns The purge-request views.
   */
  listDocHistoryPurges?(): Promise<DocHistoryPurgeView[]>;

  /**
   * Delete a still-pending purge request document (admin-signed).
   *
   * @param requestId The purge request id.
   * @param administrationPrivateKey The administration private key to sign the change.
   * @param administrationPrivateKeyPassword The password to decrypt the administration private key.
   */
  deleteDocHistoryPurge?(
    requestId: string,
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void>;

  /**
   * Get all document history purge requests that clients (and the server) should
   * process. Returns the requests' routing info; clients/servers purge the
   * requested documents from their stores after a directory sync.
   *
   * @return Array of purge request records.
   */
  getRequestedDocHistoryPurges(): Promise<Array<{
    requestId: string;
    dbId: string;
    docIds: string[];
    reason?: string;
    requestedAt: number;
    purgeRequestDocId: string;  // ID of the purge request document in directory
  }>>;

  /**
   * Get the latest tenant-wide settings document from the directory.
   * Returns null if no settings document exists.
   * 
   * Settings are synced to all clients via the directory database.
   * 
   * @return The latest tenant settings document, or null if none exists
   */
  getTenantSettings(): Promise<MindooDoc | null>;

  /**
   * Create or update tenant-wide settings.
   * Automatically uses the cached settings document if it exists, or creates a new one.
   * 
   * Settings are signed with the administration key and synced to all clients.
   * The `form` field is automatically set to "tenantsettings" after the callback.
   * 
   * @param changeFunc Function to modify the settings document
   * @param administrationPrivateKey The administration private key to sign the settings
   * @param administrationPrivateKeyPassword The password to decrypt the administration private key
   * @return A promise that resolves when the settings are updated
   */
  changeTenantSettings(
    changeFunc: (doc: MindooDoc) => void | Promise<void>,
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string
  ): Promise<void>;

  /**
   * Get the latest database-specific settings document from the directory.
   * Returns null if no settings document exists for the given database.
   * 
   * @param dbId The database ID to get settings for
   * @return The latest DB settings document, or null if none exists
   */
  getDBSettings(dbId: string): Promise<MindooDoc | null>;

  /**
   * Returns the database IDs currently known to the directory.
   *
   * This is intended for admin tooling and overview UIs. The result always includes
   * `"directory"`. Additional DBs are discovered from `dbsettings` documents stored
   * in the directory.
   *
   * @returns The database ids known to the directory (always including `"directory"`).
   */
  listKnownDBIds(): Promise<string[]>;

  /**
   * Returns the tenant-wide database-open policy from the access-control default
   * policy document.
   *
   * In `"open"` mode (the default, and whenever access control is off) any valid
   * database id may be opened/synced. In `"directory-restricted"` mode only
   * `"directory"` (always implicitly allowed) and the returned `allowedDbIds`
   * may be opened/synced; the tenant admin is exempt.
   *
   * Optional capability: implementations that predate this policy may omit it.
   *
   * @returns The current database-open policy mode and the allowlist.
   */
  getDatabaseCreationPolicy?(): Promise<{
    mode: "open" | "directory-restricted";
    allowedDbIds: string[];
  }>;

  /**
   * Returns the tenant's language-model endpoint policy (the `llm` block of the
   * access-control default policy): which endpoints a client's AI assistant may
   * send tenant data to, and which one it should suggest. `null` when the tenant
   * sets none. Independent of `disableAllAccessChecksAndPolicies`. Client-enforced.
   *
   * Optional capability: implementations that predate this policy may omit it.
   *
   * @returns The admin-signed `llm` block at the current head, or `null`.
   */
  getLlmEndpointPolicy?(): Promise<LlmEndpointPolicy | null>;

  /**
   * Returns the tenant's media gateway for calls (the `media` block of the
   * access-control default policy): the gateway clients ask for access to a
   * call, and the media server(s) they then connect to. `null` when the tenant
   * names none. Independent of `disableAllAccessChecksAndPolicies`.
   *
   * The directory only accepts admin-signed entries, so the result is what a
   * tenant admin wrote. Entries that are not valid origins are left out, so a
   * caller can hand the result to a network allowlist as it is.
   *
   * Optional capability: implementations that predate this policy may omit it.
   *
   * @returns The admin-signed `media` block at the current head, or `null`.
   */
  getMediaGatewayPolicy?(): Promise<MediaGatewayPolicy | null>;

  /**
   * The tenant's event gateway: the `events` block of the tenant default
   * policy (`acl_defaultpolicy`, §6.9b). Admin-signed like `media`; an entry
   * that is not a valid origin is left out.
   *
   * Optional capability: implementations that predate this policy may omit it.
   *
   * @returns `{ gatewayUrl }` at the current head, or `null`.
   */
  getEventGatewayPolicy?(): Promise<EventGatewayPolicy | null>;

  /**
   * Whether the current user may use a client's AI assistant with this
   * tenant's data (`llm_use` rules over the `llm.denyUse` baseline). The tenant
   * admin is always allowed. Independent of `disableAllAccessChecksAndPolicies`.
   * Client-enforced: on `allowed: false`, send none of this tenant's data to a
   * language model.
   *
   * Optional capability: implementations that predate this policy may omit it.
   */
  canUseLlm?(): Promise<AccessDecision>;

  /**
   * Whether the current user may use the assistant's voice mode with this
   * tenant's data (`llm_voice` rules over the `llm.voice.denyUse` baseline, on
   * top of `canUseLlm`). The tenant admin is always allowed. Client-enforced.
   *
   * Optional capability: implementations that predate this policy may omit it.
   */
  canUseVoice?(): Promise<AccessDecision>;

  /**
   * The tenant-wide storage-format floor: the trusted-time cutoff (ms since
   * epoch) at/after which a store entry MUST carry the v2 metadata-binding
   * author signature, or `undefined` when no floor is configured. Read from the
   * access-control default policy (`requireMetadataSignatureSince`).
   *
   * Optional capability: implementations that predate this policy may omit it.
   */
  getRequireMetadataSignatureSince?(): Promise<number | undefined>;

  /**
   * Whether the given database id may be opened/synced under the current
   * database-open policy. Always true for `"directory"` and in `"open"` mode.
   *
   * Optional capability: implementations that predate this policy may omit it.
   *
   * @param dbId The database id to check.
   * @returns True when the database id may be opened/synced.
   */
  isDatabaseAllowed?(dbId: string): Promise<boolean>;

  /**
   * Whether the current user may open and sync `dbId` under the database read
   * gate (`doc_read`, §6.6). Evaluates the read policy for the current user
   * against the directory head. Always true for `"directory"` and for the
   * tenant admin. Independent of {@link isDatabaseAllowed} (the database-id
   * allowlist) — callers that gate opening enforce both.
   *
   * Optional capability: implementations that predate read access control may
   * omit it.
   *
   * @param dbId The database id to check read access for.
   * @returns True when the current user may open/sync the database.
   */
  canReadDatabase?(dbId: string): Promise<boolean>;
  /**
   * Whether the current user may deposit sealed documents into `dbId` without
   * read access (`doc_deposit`, docs/accesscontrol.md §6.10).
   */
  canDepositDatabase?(dbId: string): Promise<boolean>;

  /**
   * The current user's read scope in `dbId` (docs/accesscontrol.md §6.12):
   * `"own"` when the database's `docReadScope` is `"own"` and the user is
   * neither the tenant admin nor a `doc_read_all` reader; the server then
   * serves only documents the user created. Otherwise `"all"`.
   *
   * Optional capability.
   */
  getReadScope?(dbId: string): Promise<"all" | "own">;

  /**
   * Server-side variant of {@link getReadScope} for a request principal's
   * signing key. Optional capability.
   */
  evaluateReadScopeForSigningKey?(input: { dbid: string; signingKey: string }): Promise<"all" | "own">;

  /**
   * Create or update database-specific settings.
   * Automatically uses the cached settings document for the given dbId if it exists, or creates a new one.
   * 
   * The `form` field is automatically set to "dbsettings" and `dbid` is set to the provided dbId
   * after the callback to ensure they are always correct.
   * 
   * @param dbId The database ID these settings apply to
   * @param changeFunc Function to modify the settings document
   * @param administrationPrivateKey The administration private key to sign the settings
   * @param administrationPrivateKeyPassword The password to decrypt the administration private key
   * @return A promise that resolves when the settings are updated
   */
  changeDBSettings(
    dbId: string,
    changeFunc: (doc: MindooDoc) => void | Promise<void>,
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string
  ): Promise<void>;

  /**
   * Get the names of all groups from the directory.
   * 
   * @return names
   */
  getGroups(): Promise<string[]>;

  /**
   * Get the decrypted member names for a group.
   * Entries that cannot be decrypted are skipped so callers can still work with
   * the readable subset of the group.
   *
   * @param groupName The name of the group to look up (case-insensitive, converted to lowercase).
   * @returns The decrypted member names (the readable subset; undecryptable entries are skipped).
   */
  getGroupMembers(groupName: string): Promise<string[]>;

  /**
   * The mail address of a group (a distribution list delivered by the mail
   * gateway), or null. Stored on the group document encrypted with the tenant
   * `default` key, like the member names: members read it, the server does not.
   */
  getGroupMailAddress?(groupName: string): Promise<string | null>;
  /** Every group with a mail address: `[{ groupName, address }]`. */
  listGroupMailAddresses?(): Promise<Array<{ groupName: string; address: string }>>;
  /**
   * The team mailbox id of a group (`tmail_<id>` / `tcal_<id>`), or null when
   * the group is no team mailbox.
   */
  getGroupTeamMailboxId?(groupName: string): Promise<string | null>;
  /** Every group that is a team mailbox: `[{ groupName, mailboxId }]`. */
  listTeamMailboxes?(): Promise<Array<{ groupName: string; mailboxId: string }>>;
  /**
   * Make a group a team mailbox (a fixed random id, 8 to 40 lowercase letters
   * and digits) or end that (`null`; the databases stay). Admin-signed. The id
   * is plain in the group document: the server needs it to decide who may sync
   * `tmail_<id>` and `tcal_<id>` (§6.11). Keep it when renaming the group.
   */
  setGroupTeamMailboxId?(
    groupName: string,
    mailboxId: string | null,
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void>;
  /**
   * Set or remove (`null`) the mail address of a group. Admin-signed, like the
   * group's members; the group must exist.
   */
  setGroupMailAddress?(
    groupName: string,
    address: string | null,
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void>;

  /**
   * Deletes a group. Does nothing if the group does not exist.
   * 
   * @param groupName The name of the group to delete (case-insensitive, converted to lowercase)
   * @param administrationPrivateKey The administration private key to sign the group
   * @param administrationPrivateKeyPassword The password to decrypt the administration private key
   * @return A promise that resolves when the group is deleted
   */
  deleteGroup(groupName: string,
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string
  ): Promise<void>;

  /**
   * For a given username, get the username, name variants (e.g. wildcards)
   * and all groups the user is currently a member of (resolved recursively).
   * For example: if the user is cn=john.doe/ou=team1/o=example.com, the result will be:
   * 
   * cn=john.doe/ou=team1/o=example.com , *\/ou=team1/o=example.com ,
   * *\/o=example.com, group1, group2
   * 
   * @param username The username to get the names list for (case-insensitive comparison)
   * @return A promise that resolves with the usernameslist
   */
  getUserNamesList(username: string): Promise<string[]>;

  /**
   * Adds users to a group. Does nothing if the users are already in the group.
   * 
   * @param groupName The name of the group to add users to (case-insensitive, converted to lowercase)
   * @param username The usernames to add to the group
   * @param administrationPrivateKey The administration private key to sign the group
   * @param administrationPrivateKeyPassword The password to decrypt the administration private key
   * @return A promise that resolves when the users are added to the group
   */
  addUsersToGroup(groupName: string, username: string[],
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string
  ): Promise<void>;

  /**
   * Removes users from a group. Does nothing if the users are not in the group.
   * 
   * @param groupName The name of the group to remove users from (case-insensitive, converted to lowercase)
   * @param username The usernames to remove from the group
   * @param administrationPrivateKey The administration private key to sign the group
   * @param administrationPrivateKeyPassword The password to decrypt the administration private key
   * @return A promise that resolves when the users are removed from the group
   */
  removeUsersFromGroup(groupName: string, username: string[],
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string
  ): Promise<void>;
}

/**
 * Cursor for incremental processing of document changes.
 * Contains both timestamp and document ID to ensure uniqueness
 * and prevent duplicate processing when multiple documents have the same timestamp.
 */
export interface ProcessChangesCursor {
  /**
   * Monotonic changefeed sequence number assigned by BaseMindooDB.
   * This is the primary cursor field for deterministic, gap-free iteration.
   */
  changeSeq?: number;
  /**
   * Identity of the changefeed numbering `changeSeq` belongs to. A database
   * whose index was rebuilt numbers its documents anew; a cursor of the old
   * numbering is then read from the beginning instead of skipping documents.
   * Absent on cursors written before epochs existed.
   */
  feedEpoch?: string;
  /**
   * The timestamp of the last processed change (milliseconds since Unix epoch)
   * Legacy compatibility field. New code should use `changeSeq`.
   */
  lastModified: number;
  
  /**
   * The document ID of the last processed change.
   * Used to break ties when multiple documents have the same timestamp.
   * Legacy compatibility field. New code should use `changeSeq`.
   */
  docId: string;
}

/**
 * Result yielded by the iterateChangesSince generator.
 * Contains both the document and its cursor position for tracking progress.
 */
export interface ProcessChangesResult {
  /**
   * The document that was processed
   */
  doc: MindooDoc;
  
  /**
   * The cursor position of this document
   */
  cursor: ProcessChangesCursor;

  /**
   * @internal Set when {@link IterateChangesOptions.preparedDocument}
   * returned a value for this document: `doc` is then a placeholder without
   * data.
   */
  prepared?: unknown;
}

/**
 * Result yielded by the metadata-only latest-state iterator.
 * Contains the latest known index metadata without materializing the document.
 */
export interface ProcessChangeSummaryResult {
  /**
   * The document ID that changed.
   */
  docId: string;

  /**
   * Latest user-visible modification timestamp for the document.
   */
  lastModified: number;

  /**
   * Whether the latest known state is deleted.
   */
  isDeleted: boolean;

  /**
   * The cursor position of this document in the deterministic changefeed.
   */
  cursor: ProcessChangesCursor;
}

/**
 * Result yielded by the iterateDocumentHistory generator.
 */
export interface DocumentHistoryResult {
  /**
   * Persisted DAG entry id for the change that produced this materialized state.
   * Stable across restarts while the backing store entry exists.
   */
  changeEntryId: string;

  /**
   * The document state after applying this change.
   * Each document is an independent clone, safe to store in arrays.
   */
  doc: MindooDoc;
  
  /**
   * The timestamp when this change was created (milliseconds since Unix epoch).
   */
  changeCreatedAt: number;
  
  /**
   * The public signing key of the user who created this change (Ed25519, PEM format).
   */
  changeCreatedByPublicKey: string;

  /**
   * Set when the change was marked as produced by an AI agent (see
   * {@link CreateOptions.attribution}). Absent for ordinary user changes,
   * for entries written before attribution existed, and for snapshots.
   */
  attribution?: ChangeAttribution;

  /**
   * Parent DAG entry ids of this change — the edges of the signed change graph,
   * and the heads to pass to {@link MindooDB.materializeDocumentAtHeads} to get
   * the state this change was written against.
   *
   * More than one id means the change merged concurrent branches. Ids may point
   * at entries this generator never yields, because a change whose payload left
   * the Automerge heads untouched produces no new state to report.
   */
  changeDependencyIds: string[];
}

/**
 * Resumable position in a revision-grain changefeed
 * ({@link MindooDB.iterateChangeRevisionsSince}).
 *
 * The feed discovers entries in the store's local `(receiptOrder, id)` order
 * (the gap-free, append-stable order of {@link ContentAddressedStore.scanEntriesSince}),
 * so the cursor is a store scan position. It points at the witnessed stable
 * prefix: it does not advance past the earliest un-witnessed entry, so
 * un-witnessed entries (whose trusted time is provisional) are re-evaluated as a
 * head overlay on every resume. Passing the cursor back resumes discovery
 * strictly after that position.
 *
 * Note: revisions are *materialized and projected* in trusted-time order
 * (`receivedAt` for witnessed entries, the current wall clock for un-witnessed
 * local entries), which is distinct from the receiptOrder discovery order; see
 * {@link ChangeRevisionResult.trustedTime}.
 */
export interface RevisionCursor {
  /** Store receipt-order watermark of the witnessed stable prefix. */
  receiptOrder: number;
  /** Store entry id at the watermark (tie-breaker within a receiptOrder). */
  id: string;
}

/**
 * Result yielded by the revision-grain changefeed generators
 * ({@link MindooDB.iterateChangeRevisionsSince} /
 * {@link MindooDB.iterateDocRevisionsSince}).
 *
 * Unlike {@link ProcessChangesResult} (one merged head per document), this is
 * emitted once per persisted change entry: it carries the document's merged
 * state as of that revision's trusted-time frontier, so consumers can rebuild a
 * true per-revision history (e.g. the access-control time-travel chain, §8).
 */
export interface ChangeRevisionResult {
  /** Document this revision belongs to. */
  docId: string;
  /**
   * Store entry id of the change this revision corresponds to. Stable across
   * re-emissions, so consumers key revisions by it (replacing a prior emission
   * when a concurrent sibling arrives or the entry is later witnessed).
   */
  entryId: string;
  /**
   * The document's merged state including every change to `docId` whose trusted
   * time is `<= trustedTime`. An independent clone, safe to retain.
   */
  doc: MindooDoc;
  /** The store entry type of this revision (`doc_create`/`doc_change`/...). */
  entryType: StoreEntryType;
  /**
   * Trusted time of this revision: the witness `receivedAt` for witnessed
   * entries, or the current wall clock for un-witnessed local entries (which
   * therefore always sit at the provisional head of the timeline). The
   * document's merged state is bounded by this time.
   */
  trustedTime: number;
  /**
   * True when `trustedTime` came from a witness `receivedAt`; false for an
   * un-witnessed local entry whose trusted time is the (provisional) current
   * wall clock. Consumers treat un-witnessed revisions as a recomputed head
   * overlay until the entry is witnessed.
   */
  witnessed: boolean;
  /** Ed25519 public key (PEM) of the change author. */
  createdByPublicKey: string;
  /**
   * Resumable discovery cursor (the witnessed stable-prefix watermark). The same
   * watermark is stamped on every revision in a batch; consumers persist it to
   * resume the next scan. `null` when there is no witnessed stable prefix yet
   * (e.g. the only entries so far are un-witnessed local ones), meaning the next
   * resume re-scans from the beginning.
   */
  cursor: RevisionCursor | null;
}

/**
 * Options for opening a database
 */
/** What {@link MindooTenant.getActiveDraft} knows about a draft. */
export interface MindooDraftInfo {
  /** ObjectId of the draft (sortable by creation time). */
  id: string;
  createdAt: number;
  label?: string;
  /** Databases opened in the draft so far. */
  databases: string[];
}

/** A changed document of a draft (see {@link MindooDraft.listChanges}). */
export interface MindooDraftDocChange {
  docId: string;
  /**
   * `created`: not in the live database; `deleted`: deleted in the draft;
   * `changed`: otherwise.
   */
  kind: "created" | "changed" | "deleted";
  /** Number of draft entries of the document. */
  entries: number;
  /** Bytes of those entries (encrypted). */
  bytes: number;
  /** When the draft first and last changed it. */
  firstChangedAt: number;
  lastChangedAt: number;
}

/** The changes of a draft in one database. */
export interface MindooDraftDatabaseChanges {
  dbId: string;
  docs: MindooDraftDocChange[];
  created: number;
  changed: number;
  deleted: number;
  /** Draft entries of the database, attachments included. */
  entries: number;
  bytes: number;
}

/** One field that differs between the live document and the draft (see {@link MindooDraft.diff}). */
export interface MindooDraftFieldDiff {
  /** Top-level field name. */
  field: string;
  kind: "added" | "removed" | "changed";
  before?: unknown;
  after?: unknown;
}

export interface MindooDraftDocDiff {
  dbId: string;
  docId: string;
  kind: "created" | "changed" | "deleted" | "unchanged";
  fields: MindooDraftFieldDiff[];
}

export interface MindooDraftCommitResult {
  /** Per database: the documents and entries written to the live database. */
  databases: Array<{ dbId: string; docIds: string[]; entries: number }>;
  /** Whether the draft is gone (everything committed). */
  finished: boolean;
}

/**
 * A draft of a tenant (docs/drafts.md): changes made through
 * {@link openDB} stay on this device, in an overlay over the live
 * databases, until they are committed or discarded. Changes arriving by
 * sync are visible in the draft at once.
 */
export interface MindooDraft {
  readonly id: string;
  getInfo(): MindooDraftInfo;
  /**
   * The database as the draft sees it: the live entries plus the draft's.
   * Writes go into the draft. Not available for the directory, the user
   * directory and admin-only databases.
   */
  openDB(dbId: string): Promise<MindooDB>;
  /** What the draft changed, per database (all databases of the draft, or `dbId`). */
  listChanges(dbId?: string): Promise<MindooDraftDatabaseChanges[]>;
  /** Top-level field differences of one document: live state against the draft. */
  diff(dbId: string, docId: string): Promise<MindooDraftDocDiff>;
  /**
   * Write the draft's entries into the live databases (all, one database,
   * or some documents of one) and remove them from the draft. A sync then
   * sends them like any local change. When nothing is left, the draft ends.
   */
  commit(options?: { dbId?: string; docIds?: readonly string[] }): Promise<MindooDraftCommitResult>;
  /** Drop the draft's changes (all, one database, or some documents of one). Nothing reaches the live databases. */
  discard(options?: { dbId?: string; docIds?: readonly string[] }): Promise<void>;
}

/** Options for {@link MindooTenant.closeDB}. */
export interface CloseDBOptions {
  /** Close the ephemeral instance of the database, not the live one. */
  ephemeral?: boolean;
  /**
   * Close the time-travel instance opened with this cutoff (and
   * {@link timeBasis}), not the live one. Its persisted cache, if any,
   * stays; drop it with {@link MindooTenant.purgeTimeTravelCache}.
   */
  timeTravelDate?: number | Date | string;
  /** With {@link timeTravelDate}: the instance's clock (default `"author"`). */
  timeBasis?: TimeBasis;
  /** @internal Close the instance of this draft (see {@link MindooDraft}). */
  draftId?: string;
}

export interface OpenDBOptions extends OpenStoreOptions {
  /**
   * @internal Open the database in this draft (use {@link MindooDraft.openDB}).
   */
  draftId?: string;

  /**
   * If true, only entries signed by the administration key will be loaded.
   * All other entries will be silently ignored.
   * This is used for the directory database to prevent recursion and ensure security.
   */
  adminOnlyDb?: boolean;

  /**
   * Optional read-only historical cutoff for opening the database.
   *
   * When set, entries with createdAt >= timeTravelDate are ignored. The
   * normalized value maps to store-level creationDateUntil semantics.
   */
  timeTravelDate?: number | Date | string;

  /**
   * Which clock decides whether an entry lies before {@link timeTravelDate}
   * (see {@link TimeBasis}). Default `"author"` (`createdAt`, unchanged
   * behavior). `"trusted"` uses the witness time (`receivedAt`, legacy
   * entries `createdAt`) and counts entries that are not yet witnessed as
   * "now", so a cutoff in the past stays stable when offline devices
   * deliver old entries late. Each clock gets its own instance.
   * `persistTimeTravelCache` is only available with `"author"`.
   */
  timeBasis?: TimeBasis;

  /**
   * Opt-in persistence for time-travel opens (requires `timeTravelDate`).
   *
   * By default a time-travel instance keeps all derived state (materialized
   * document cache, summary buffer) in memory only, so ad-hoc historical
   * opens never leave data behind. When `true`, the tenant's CacheManager is
   * attached with a cutoff-scoped cache prefix
   * (`<tenantId>/<cacheIdentity>/tt/<timeTravelDate>`), so a later open with
   * the same cutoff restores instead of re-materializing. Callers that
   * enable this own the cache lifecycle and must call
   * {@link MindooTenant.purgeTimeTravelCache} when the cutoff is no longer
   * needed (e.g. the referencing app configuration was deleted or its date
   * changed).
   */
  persistTimeTravelCache?: boolean;
  
  /**
   * Whether the database may activate its automatic index catch-up passes
   * (summary buffer and full-text index). Defaults to `true`.
   *
   * Both passes read every document, which is cheap against a local store
   * but is one network round trip per document against a
   * `ClientNetworkContentAddressedStore`. Hosts that open a database
   * directly against a remote server should pass `false` and let the
   * indexes be built where the data is local (a replica), or trigger them
   * explicitly. Explicit `getSummaryStore()` / `getFullTextIndex()` use
   * and manual `update()` calls are unaffected.
   */
  autoIndexing?: boolean;

  /**
   * Configuration for attachment handling (chunk size, etc.)
   * If not provided, defaults are used.
   */
  attachmentConfig?: AttachmentConfig;

  /**
   * Configuration for the in-memory materialized document cache.
   */
  documentCacheConfig?: DocumentCacheConfig;

  /**
   * Configuration for automatic snapshot creation.
   */
  snapshotConfig?: SnapshotConfig;

  /**
   * Optional performance callback for profiling hot paths.
   */
  performanceCallback?: PerformanceCallback;
}

/**
 * Optional performance callback interface for tracking operation timing.
 * Used for profiling and performance analysis.
 */
export interface PerformanceCallback {
  /**
   * Called when a document is loaded, with timing breakdown.
   */
  onDocumentLoad?: (metrics: {
    docId: string;
    cacheHit: boolean;
    metadataEntriesScanned: number;
    replayEntriesLoaded: number;
    snapshotUsed: boolean;
    cacheCheckTime: number;
    storeQueryTime: number;
    entryLoadTime: number;
    signatureVerificationTime: number;
    decryptionTime: number;
    automergeTime: number;
    totalTime: number;
  }) => void;

  /**
   * Called when the index is updated.
   */
  onIndexUpdate?: (metrics: {
    docId: string;
    operation: 'insert' | 'update' | 'remove';
    time: number;
  }) => void;

  /**
   * Called during sync operations.
   */
  onSyncOperation?: (metrics: {
    operation:
      | 'findNewEntries'
      | 'processDocument'
      | 'updateIndex'
      | 'iterateChangesSince'
      | 'iterateChangeMetadataSince'
      | 'planDocumentMaterialization'
      | 'planDocumentMaterializationBatch'
      | 'bloomRebuild';
    time: number;
    details?: Record<string, any>;
  }) => void;

  /**
   * Called for bounded history/time-travel workflows.
   */
  onHistoryOperation?: (metrics: {
    operation:
      | 'getDocumentAtTimestamp'
      | 'getDocumentHistoryPage'
      | 'analyzeDocumentDagAtTimestamp'
      | 'materializeDocumentBranchAtEntry'
      | 'materializeDocumentBranchAtTimestamp'
      | 'materializeDocumentAtHeads'
      | 'describeDocumentDagEntry'
      | 'analyzeDocumentConflicts'
      | 'getDocumentConflictReport'
      | 'getDocumentConflictBaseValues';
    docId: string;
    time: number;
    scannedEntries: number;
    returnedEntries?: number;
    bounded?: boolean;
  }) => void;
}

/**
 * Cursor for paged history metadata access.
 */
export interface DocumentHistoryPageCursor {
  offset: number;
}

/**
 * One history entry in a bounded history page.
 */
export interface DocumentHistoryPageEntry {
  entryId: string;
  entryType: StoreEntryType;
  changeCreatedAt: number;
  changeCreatedByPublicKey: string;
  dependencyIds: string[];
  isDeleted: boolean;
  /**
   * Agent attribution of this change. Only filled when the page was requested
   * with `includeAttribution: true`; see {@link DocumentHistoryResult.attribution}.
   */
  attribution?: ChangeAttribution;
}

/**
 * Options for bounded history metadata access.
 */
export interface DocumentHistoryPageOptions {
  cursor?: DocumentHistoryPageCursor | null;
  limit?: number;
  /**
   * Also read each returned entry's agent attribution. The page is otherwise
   * metadata-only; this loads, verifies and decrypts the returned entries
   * (bounded by `limit`). Defaults to `false`.
   */
  includeAttribution?: boolean;
}

/**
 * Page result for bounded history metadata access.
 */
export interface DocumentHistoryPageResult {
  entries: DocumentHistoryPageEntry[];
  nextCursor: DocumentHistoryPageCursor | null;
  hasMore: boolean;
}

/**
 * Timestamp input for DAG analysis APIs.
 */
export type DocumentDagAnalysisTimestamp = number | "now";

/**
 * Lightweight summary of one decoded Automerge operation.
 */
export interface DocumentDagChangeOperationSummary {
  action: string;
  key?: string | null;
  obj?: string | null;
  insert?: boolean;
  valuePreview?: string | null;
}

/**
 * Decoded change details for a single DAG entry.
 */
export interface DocumentDagDecodedChangeSummary {
  actorId: string | null;
  hash: string | null;
  seq: number | null;
  message: string | null;
  /** Agent attribution decoded from `message`, if it carries one. */
  attribution?: ChangeAttribution;
  dependencyHashes: string[];
  opCount: number;
  actionCounts: Record<string, number>;
  touchedKeys: string[];
  touchedPaths: string[];
  operations: DocumentDagChangeOperationSummary[];
}

/**
 * One node in the document DAG explorer.
 */
export interface DocumentDagEntrySummary {
  entryId: string;
  entryType: StoreEntryType;
  createdAt: number;
  createdByPublicKey: string;
  automergeActorId: string | null;
  dependencyIds: string[];
  childEntryIds: string[];
  snapshotHeadEntryIds: string[];
  snapshotHeadHashes: string[];
  automergeHash: string | null;
  isActiveHead: boolean;
  isDeleted: boolean;
  isUndelete: boolean;
  liveStateAfter: "alive" | "deleted";
  branchHeadEntryIds: string[];
  graphLaneIds: string[];
  primaryGraphLaneId: string | null;
  isMergePoint: boolean;
  isForkPoint: boolean;
}

/**
 * Summary of the ancestor closure for one active head.
 */
export interface DocumentDagBranchSummary {
  headEntryId: string;
  headCreatedAt: number;
  headCreatedByPublicKey: string;
  ancestorEntryIds: string[];
  compatibleSnapshotEntryId: string | null;
  compatibleSnapshotCreatedAt: number | null;
  isDeleted: boolean;
}

/**
 * Metadata-only DAG analysis result for one document at a point in time.
 */
export interface DocumentDagAnalysisResult {
  docId: string;
  timestamp: number;
  activeHeadEntryIds: string[];
  graphLaneIds: string[];
  entries: DocumentDagEntrySummary[];
  branches: DocumentDagBranchSummary[];
}

/**
 * Lazy, per-entry details for hover/tooling in DAG explorers.
 */
export interface DocumentDagEntryDetails {
  docId: string;
  entryId: string;
  entryType: StoreEntryType;
  createdAt: number;
  createdByPublicKey: string;
  dependencyIds: string[];
  snapshotHeadEntryIds: string[];
  snapshotHeadHashes: string[];
  automergeHash: string | null;
  decodedChange: DocumentDagDecodedChangeSummary | null;
}

/**
 * Conflict analysis mode controls how much history the analyzer traverses.
 */
export type DocumentConflictAnalysisMode = "quick" | "full";

/**
 * Conflict detail level controls whether conflicting values are summarized.
 */
export type DocumentConflictDetailLevel = "paths-only" | "values";

/**
 * JSON-safe path segment returned by conflict analysis.
 */
export type DocumentConflictPathSegment = string | number;

/**
 * JSON-safe value summary for one conflicting value.
 *
 * `value` is included only when it can be represented safely without exposing
 * CRDT-specific objects. `preview` is always intended for compact UI display.
 */
export interface DocumentConflictValueSummary {
  conflictId: string;
  preview: string | null;
  value?: unknown;
  isWinner: boolean;
}

/**
 * One conflicted document path detected during analysis.
 */
export interface DocumentConflictPath {
  path: DocumentConflictPathSegment[];
  pathString: string;
  values?: DocumentConflictValueSummary[];
}

/**
 * Describes where in the document DAG a conflict observation was made.
 */
export interface DocumentConflictLocation {
  kind: "entry-after" | "active-heads" | "merge-deps";
  entryId?: string;
  createdAt?: number;
  receiptOrder?: number;
  createdByPublicKey?: string;
  headEntryIds: string[];
  automergeHeads: string[];
}

/**
 * Conflict observation or resolution event for one document.
 */
export interface DocumentConflictSummary {
  docId: string;
  location: DocumentConflictLocation;
  paths: DocumentConflictPath[];
}

/**
 * Durable cursor for incremental conflict scans.
 *
 * `changeSeqAsOf` is used for cheap document-level pre-filtering through the
 * document index. `storeReceiptOrderAsOf` is used for per-event filtering so
 * late-arriving sync entries are surfaced even if their author timestamp is old.
 */
export interface ConflictScanCheckpoint {
  changeSeqAsOf: number;
  storeReceiptOrderAsOf?: number;
  takenAt: number;
}

/**
 * Options accepted by conflict analysis APIs.
 */
export interface DocumentConflictAnalysisOptions {
  mode?: DocumentConflictAnalysisMode;
  detail?: DocumentConflictDetailLevel;
  pageSize?: number;
  yieldEveryMs?: number;
  maxConflictsPerDoc?: number;
  since?: ConflictScanCheckpoint;
  includeUnresolvedFromBefore?: boolean;
  signal?: AbortSignal;
}

/**
 * Options accepted by the convenience report API.
 */
export interface DocumentConflictReportOptions extends Omit<DocumentConflictAnalysisOptions, "mode" | "maxConflictsPerDoc"> {
}

/**
 * Streaming event emitted by `analyzeDocumentConflicts()`.
 */
export type DocumentConflictAnalysisEvent =
  | {
      type: "progress";
      scannedDocs: number;
      totalDocs: number;
      docId?: string;
      scannedEntries?: number;
      message: string;
    }
  | {
      type: "docStart";
      docId: string;
    }
  | {
      type: "conflictDetected";
      conflict: DocumentConflictSummary;
      quick: boolean;
    }
  | {
      type: "conflictResolved";
      docId: string;
      entryId: string;
      createdAt: number;
      receiptOrder?: number;
      createdByPublicKey: string;
      path: DocumentConflictPath;
      automergeHash: string | null;
    }
  | {
      type: "docDone";
      docId: string;
      hadConflicts: boolean;
      conflictsFound: number;
      entriesScanned: number;
    }
  | {
      type: "error";
      docId?: string;
      entryId?: string;
      error: unknown;
    }
  | {
      type: "scanCheckpoint";
      checkpoint: ConflictScanCheckpoint;
    };

/**
 * Full conflict report for one document.
 */
export interface DocumentConflictReport {
  docId: string;
  hadConflicts: boolean;
  conflictsFound: number;
  conflicts: DocumentConflictSummary[];
  resolutions: Array<Extract<DocumentConflictAnalysisEvent, { type: "conflictResolved" }>>;
  entriesScanned: number;
  errors: Array<Extract<DocumentConflictAnalysisEvent, { type: "error" }>>;
  scanCheckpoint: ConflictScanCheckpoint | null;
}

/**
 * Request to look up the value at a conflicted path as it stood at the merge
 * base of the contributing branches (the "old" value before the conflict).
 */
export interface DocumentConflictBaseValueQuery {
  /** Conflict location as returned by `getDocumentConflictReport`. */
  location: DocumentConflictLocation;
  /** Structured path segments (matches `DocumentConflictPath.path`). */
  path: DocumentConflictPathSegment[];
  /** Stable string key (matches `DocumentConflictPath.pathString`). */
  pathString: string;
}

/**
 * Result for one base-value lookup.
 *
 * - `available`: a previous value existed at the merge base; `preview` and
 *   `value` are populated.
 * - `no-prior-value`: a merge base was found but the path did not exist there
 *   (e.g. both branches independently created the field).
 * - `no-base`: no shared ancestor could be determined for the contributing
 *   heads (e.g. the conflict has only one head, or the parent set is empty).
 * - `missing-entry`: the conflict's `entryId` is not (or no longer) in the
 *   local store; the base value cannot be resolved.
 */
export interface DocumentConflictBaseValue {
  pathString: string;
  baseEntryId: string | null;
  status: "available" | "no-prior-value" | "no-base" | "missing-entry";
  preview: string | null;
  value?: unknown;
}

/**
 * Result of reconstructing one branch-local document state for a selected DAG head.
 */
/** What {@link MindooDB.restoreDocumentToEntry} changed. */
export interface DocumentRestoreResult {
  docId: string;
  /** The DAG entry whose state was restored. */
  restoredFromEntryId: string;
  /** True when the document was deleted and had to be undeleted first. */
  undeleted: boolean;
  /** Top-level fields set back to their earlier value. */
  changedFields: string[];
  /** Top-level fields the earlier state did not have, now removed. */
  removedFields: string[];
  /** Attachments put back (missing, or changed since). */
  restoredAttachmentIds: string[];
  /** Attachments added after that state, now removed. */
  removedAttachmentIds: string[];
}

export interface DocumentDagBranchMaterializationResult {
  docId: string;
  headEntryId: string;
  headCreatedAt: number;
  headCreatedByPublicKey: string;
  snapshotEntryId: string | null;
  entryIdsApplied: string[];
  branchEntryIds: string[];
  doc: MindooDoc;
  /**
   * All heads this state was replayed from, set by
   * {@link MindooDB.materializeDocumentAtHeads}. Single-head materialization
   * leaves it undefined; `headEntryId` is then the only head.
   */
  headEntryIds?: string[];
}

/**
 * Progress information emitted during pull/push sync operations.
 */
export interface SyncProgress {
  /** Current lifecycle stage of the sync operation. */
  phase: 'preparing' | 'planning' | 'transferring' | 'processing' | 'complete';
  /** Human-readable status description suitable for display in a UI. */
  message: string;
  /** Cumulative number of entries successfully written to the target store so far. */
  transferredEntries: number;
  /**
   * Cumulative encrypted payload size (in bytes) of the entries successfully
   * written to the target store so far — the on-the-wire / on-disk volume of
   * the transfer, summed from each entry's {@link StoreEntryMetadata.encryptedSize}.
   * Rejected entries are excluded so this tracks `transferredEntries`. Absent
   * on progress events emitted before any transfer batch completes.
   */
  transferredBytes?: number;
  /** Cumulative number of source entries whose metadata has been examined. */
  scannedEntries: number;
  /**
   * Total entry count on the SOURCE store, when known (from the source's bloom
   * summary). Fixed for the whole sync run, so `scannedEntries / totalSourceEntries`
   * is a stable completion ratio suitable for a determinate progress bar.
   */
  totalSourceEntries?: number;
  /** 1-based index of the current metadata scan page (set during cursor-based scanning). */
  currentPage?: number;
  /** 1-based index of the current transfer batch within the active scan page or legacy transfer. */
  currentTransferBatch?: number;
  /** Total number of transfer batches planned for the current set of missing IDs. */
  totalTransferBatches?: number;
  /** Number of entry IDs fetched per `getEntries` call in this transfer run. */
  transferBatchSize?: number;
}

/**
 * Sync mode controls how much data is transferred between stores.
 *
 * - `"full"` (default) transfers every entry the target is missing.
 * - `"dense"` uses the batch materialization planner to transfer only the
 *   entries needed to reconstruct the latest state of each document (best
 *   snapshot + uncovered changes + lifecycle bookkeeping).  Historical
 *   entries superseded by a snapshot are skipped, and attachment chunks are
 *   deferred.
 */
export type SyncMode = "full" | "dense";

/**
 * Options for pull/push sync operations.
 */
export interface SyncOptions {
  onProgress?: (progress: SyncProgress) => void;
  pageSize?: number;
  transferBatchSize?: number;
  signal?: AbortSignal;
  storeKind?: StoreKind;
  /**
   * Optional network auth override for this sync call.
   *
   * Useful for bootstrap scenarios where a specific user identity (for example
   * an admin identity) must be used for the challenge/response handshake.
   */
  networkAuthOverride?: {
    user: PrivateUserId;
    password: string;
  };
  /**
   * Transfer strategy.  Defaults to `"full"`.
   *
   * Use `"dense"` for bandwidth-constrained scenarios (initial mobile setup,
   * metered connections) where only the current document state is needed.
   */
  mode?: SyncMode;
  /**
   * Ignore any persisted sync scan cursor and re-scan the source store from
   * the beginning (sync-v5, phase 1). Escape hatch for repair scenarios; the
   * persisted cursor is refreshed from the full scan's result.
   */
  forceFullScan?: boolean;
  /**
   * Number of transfer batches allowed to run in parallel (sync-v5, phase 4).
   *
   * Each batch is one `getEntries` + `putEntries` round trip; running a small
   * window of them concurrently overlaps network latency and server-side
   * encryption. Progress events and abort semantics are preserved; witness
   * receipts are applied per batch (order-independent). Defaults to 3;
   * set to 1 to restore strictly sequential transfers.
   */
  maxConcurrentBatches?: number;
}

/**
 * Result returned by pull/push sync operations.
 */
export interface SyncResult {
  transferredEntries: number;
  /**
   * Total encrypted payload size (in bytes) of all entries written to the
   * target during this sync — the on-the-wire / on-disk volume moved, summed
   * from each entry's {@link StoreEntryMetadata.encryptedSize} (rejected
   * entries excluded). Useful for surfacing "amount of data transferred" in a
   * sync-details UI. `0` when nothing was transferred.
   */
  transferredBytes: number;
  scannedEntries: number;
  cancelled: boolean;
  /**
   * Entries the remote refused to ingest during a push (signature-class
   * validation failures, sync-v5 per-entry rejection). The push itself
   * completes — rejected entries are skipped and reported here so callers
   * can surface a warning. Empty/absent when nothing was rejected (and on
   * pulls, where the target is the local store).
   */
  rejectedEntries?: RejectedPutEntry[];
}

/** One changed document in a {@link DbChangeEvent} (lightweight metadata only). */
export interface DbChange {
  docId: string;
  isDeleted: boolean;
  lastModified: number;
}

/**
 * Coalesced change notification emitted to {@link DbChangeListener}s.
 *
 * The event is a "there is news up to `cursor`" signal, not a replay
 * mechanism: listeners registered late simply miss earlier events, and
 * consumers that need completeness read `iterateChangesSince` from their
 * own persisted cursor (which stays correct regardless of missed events).
 */
export interface DbChangeEvent {
  changes: DbChange[];
  cursor: ProcessChangesCursor | null;
  /**
   * Where the change batch came from:
   * - `"local"` — one or more writes committed on this replica (the user
   *   edited a document); emitted on the coalesced local-write turn.
   * - `"ingest"` — documents received while applying a sync batch (pull /
   *   push ingest, access flips, witness updates); emitted once per batch.
   *
   * Consumers that trigger network sync on change (e.g. auto-push) must
   * only react to `"local"` to avoid a push↔pull loop.
   */
  origin: "local" | "ingest";
}

export type DbChangeListener = (event: DbChangeEvent) => void;

export interface MindooDB {

  /**
   * Get the tenant that this database belongs to
   *
   * @return The tenant
   */
  getTenant(): MindooTenant;

  /**
   * Check if this database is in admin-only mode.
   * In admin-only mode, only entries signed by the administration key are loaded.
   * 
   * @return True if admin-only mode is enabled
   */
  isAdminOnlyDb(): boolean;

  /**
   * True when this database was opened with a timeTravelDate cutoff.
   */
  isTimeTravelMode(): boolean;

  /** The draft this instance belongs to (see {@link MindooDraft.openDB}), or `null` for the live database. */
  getDraftId?(): string | null;

  /**
   * True when mutating APIs are disabled for this database instance.
   */
  isReadOnly(): boolean;

  /**
   * Normalized time travel cutoff in epoch milliseconds, or null for live mode.
   */
  getTimeTravelDate(): number | null;

  /**
   * Clock of the time-travel cutoff (see {@link OpenDBOptions.timeBasis});
   * `"author"` for live instances.
   */
  getTimeBasis?(): TimeBasis;

  /**
   * Get the content-addressed store that is used to store document changes for this database.
   *
   * @return The content-addressed store for documents
   */
  getStore(): ContentAddressedStore;

  /**
   * Get the content-addressed store that is used to store attachment chunks for this database.
   *
   * @return The content-addressed store for attachments
   */
  getAttachmentStore(): ContentAddressedStore;

  /**
   * Physically and irreversibly remove a document's history from this
   * database on this device (docs/accesscontrol.md §13): every docs-store
   * entry, and every attachment chunk no other document still references
   * (an in-place copy's history can point at the source's chunks; shared
   * content blobs stay while another entry uses them). Also drops all
   * derived state: cached documents, summary values, full-text tokens,
   * open time-travel snapshots and their persisted caches. The index entry
   * becomes a deleted tombstone so views remove the document.
   *
   * This is the local half of an admin-signed purge request; it does not
   * stop other replicas from sending the entries again (see
   * {@link MindooTenant.getPurgedDocumentIds}). Not allowed in time-travel
   * mode.
   *
   * @param docId The document to purge
   * @return Counts of removed and retained entries
   */
  purgeDocumentHistory(docId: string): Promise<DocumentHistoryPurgeOutcome>;

  /**
   * Request the hard delete of deleted documents in a personal database
   * (`mmail_…`, `mmailout_…`; docs/accesscontrol.md §6.11, "Purge"): writes a
   * `purgereq_…` document; push it like any change. Throws for other databases
   * and for documents that are not deleted. Returns the request's id.
   */
  requestPurgeOfDeletedDocuments(docIds: string[]): Promise<string>;

  /**
   * The document ids this personal database's purge requests name; with
   * `onlyAccepted`, only requests the server has accepted. Empty elsewhere.
   */
  getPurgeRequestedDocIds(options?: { onlyAccepted?: boolean }): Promise<Set<string>>;

  /**
   * Remove locally the documents of accepted purge requests (runs after every
   * docs pull of a personal database). Returns how many were removed.
   */
  applyPurgeRequests(): Promise<number>;

  /**
   * Entries this device refused to materialize, grouped per document and
   * persisted in the metadata checkpoint (docs/accesscontrol.md §10).
   *
   * These entries are present in the append-only store but excluded from
   * materialized state and queries, so a document can be missing a change with
   * nothing in the document itself to show it. This is where an audit view finds
   * out why. Pair it with the outbound half — the `qtn_` records a refused push
   * leaves in `userdirectory` — through `inboundQuarantineView` /
   * `outboundQuarantineView`.
   *
   * Optional so a host can run against an SDK build that predates it.
   */
  getQuarantineLog?(): readonly QuarantineRecord[];

  reclaimIncompleteAttachmentUploads?(
    options?: { minAgeMs?: number }
  ): Promise<IncompleteAttachmentUploadReclaimResult>;

  /**
   * Create a new document.
   *
   * Without options the document gets a fresh UUID7 id and is encrypted with the
   * tenant's default symmetric key. The behavior of `createEncryptedDocument()` and
   * `createDocumentWithSigningKey()` is fully expressible through `CreateOptions`.
   *
   * Caller-provided `id` enables two important use cases:
   * - app developers can directly load known documents without first creating a view
   * - app migrations from systems like Notes/Domino or MongoDB can preserve their
   *   original document IDs
   *
   * For documents created with the same caller-provided `id` on independent replicas,
   * MindooDB uses a hard-coded initial Automerge change so the replicas share Automerge
   * ancestry and merge correctly when synced. If a document with the given `id` already
   * exists locally, the existing document is returned (idempotent create).
   *
   * @param options Optional creation options.
   * @return The new (or, if `options.id` already exists locally, existing) document.
   */
  createDocument(options?: CreateOptions): Promise<MindooDoc>;

  /**
   * Bulk-create documents in a single append-only store write.
   *
   * Semantically equivalent to calling `createDocument()` once per input, but
   * all produced store entries are persisted through one `putEntries()` batch
   * (a single readwrite transaction on IndexedDB-backed stores), which is
   * dramatically faster for large imports.
   *
   * Unlike the single-create path, a custom `id` MAY be combined with
   * `initialValues`: the values are applied as a follow-up `doc_change` entry
   * on top of the deterministic seed change, and both entries land in the same
   * batch. Existing custom-id documents keep the idempotent create semantics
   * (the existing document is returned and `initialValues` are applied as a
   * regular change).
   *
   * Fail-fast: invalid inputs are rejected up front, and a denied
   * access-control precheck rejects the whole call before any fresh document
   * is written.
   *
   * @param inputs One `CreateOptions` per document to create.
   * @return The created (or, for existing custom ids, existing) documents in
   *   input order.
   */
  createDocuments(inputs: CreateOptions[]): Promise<MindooDoc[]>;

  /**
   * Create a new document with optional encryption using a named symmetric key.
   *
   * @deprecated Use `createDocument({ decryptionKeyId })` instead.
   *
   * @param decryptionKeyId Optional key ID for encryption. If not provided, uses "default" (tenant key).
   *                        If provided, document will be encrypted with the named symmetric key.
   *                        All changes to this document will use the same key ID.
   * @return The new document
   */
  createEncryptedDocument(decryptionKeyId?: string): Promise<MindooDoc>;

  /**
   * Create a new document using a specific signing key.
   * This is like createDocument but allows signing with a different key than the current user's.
   * Used for directory operations that must be signed with the administration key.
   *
   * @deprecated Use `createDocument({ signingKeyPair, signingKeyPassword, decryptionKeyId })` instead.
   *
   * @param signingKeyPair The signing key pair to use for signing the initial entry
   * @param signingKeyPassword The password to decrypt the signing private key
   * @param decryptionKeyId Optional key ID for encryption. If not provided, uses "default" (tenant key).
   * @return The new document
   */
  createDocumentWithSigningKey(
    signingKeyPair: SigningKeyPair,
    signingKeyPassword: string,
    decryptionKeyId?: string
  ): Promise<MindooDoc>;

  /**
   * Get a document by its ID
   *
   * @param docId The ID of the document
   * @return The document
   */
  getDocument(docId: string): Promise<MindooDoc>;

  /**
   * Get a document at a specific point in time by applying changes up to the given timestamp.
   * This enables historical analysis and time travel functionality.
   *
   * @param docId The ID of the document
   * @param timestamp The timestamp to reconstruct the document at (milliseconds since Unix epoch)
   * @return The document at the specified timestamp, or null if the document didn't exist at that time.
   *         If the document was deleted at or before the timestamp, returns a document with isDeleted() === true.
   */
  getDocumentAtTimestamp(docId: string, timestamp: number): Promise<MindooDoc | null>;

  /**
   * Iterate through the history of a document from its origin to the latest version.
   * Traverses changes in chronological order (oldest to newest), applying each change and yielding the document state.
   * 
   * Each yielded document is an independent clone, safe to store in arrays or modify.
   * 
   * Documents are yielded in chronological order from oldest to newest (origin to latest version).
   * 
   * Example usage:
   * ```typescript
   * for await (const { doc, changeCreatedAt, changeCreatedByPublicKey } of db.iterateDocumentHistory(docId)) {
   *   const data = doc.getData();
   *   console.log(`Document at ${new Date(changeCreatedAt)}:`, data);
   *   // Store doc in array - each is independent
   *   history.push(doc);
   * }
   * ```
   *
   * @param docId The ID of the document to traverse
   * @return An async generator that yields DocumentHistoryResult objects containing the document state and change metadata, in chronological order from oldest to newest
   */
  iterateDocumentHistory(docId: string): AsyncGenerator<DocumentHistoryResult, void, unknown>;

  /**
   * Iterate the database's changes at **revision grain** in trusted-time order.
   *
   * Unlike {@link iterateChangesSince} (which yields one merged head per
   * document), this yields once per persisted change entry across all
   * documents, ordered by `(trustedTime, id)` where `trustedTime` is the
   * access-control trusted time (`receivedAt ?? createdAt`). Each result carries
   * the document's merged state as of that revision's trusted-time frontier, so
   * intermediate states of in-place-edited documents are preserved.
   *
   * This powers the access-control time-travel directory-state chain
   * (docs/accesscontrol.md §8), which must observe every policy/grant revision
   * — not just the final merged document.
   *
   * @param cursor Resume position; `null` to start from the beginning.
   */
  iterateChangeRevisionsSince(
    cursor: RevisionCursor | null
  ): AsyncGenerator<ChangeRevisionResult, void, unknown>;

  /**
   * Like {@link iterateChangeRevisionsSince} but restricted to a single
   * document, with the `docId` filter pushed down to the store scan so
   * unrelated entries are never loaded or decrypted. Useful for a
   * trusted-time-ordered per-document history view.
   *
   * @param docId The document whose revisions to iterate.
   * @param cursor Resume position; `null` to start from the beginning.
   */
  iterateDocRevisionsSince(
    docId: string,
    cursor: RevisionCursor | null
  ): AsyncGenerator<ChangeRevisionResult, void, unknown>;

  /**
   * Return bounded history metadata for a document without materializing every
   * historical document state.
   *
   * This is intended for scalable history UIs where the caller wants a paged
   * timeline first, and only materializes specific snapshots on demand.
   */
  getDocumentHistoryPage(
    docId: string,
    options?: DocumentHistoryPageOptions
  ): Promise<DocumentHistoryPageResult>;

  /**
   * Analyze the document DAG visible at a point in time without materializing
   * every branch-local Automerge state.
   *
   * The result contains the active replay heads, per-entry metadata, and
   * derived branch summaries keyed by active head.
   */
  analyzeDocumentDagAtTimestamp(
    docId: string,
    timestamp: DocumentDagAnalysisTimestamp
  ): Promise<DocumentDagAnalysisResult>;

  /**
   * Reconstruct the branch-local document state for the selected head entry.
   *
   * This follows the selected head's ancestor closure only, ignoring unrelated
   * concurrent branches unless the selected head explicitly depends on them.
   */
  materializeDocumentBranchAtEntry(
    docId: string,
    headEntryId: string
  ): Promise<DocumentDagBranchMaterializationResult | null>;

  /**
   * Restore a document to the state it had at a DAG entry, as
   * {@link materializeDocumentBranchAtEntry} shows it — for example to undo
   * vandalism. Nothing is erased: the restore is one new signed change on top
   * of the current heads (plus an undelete first when the document is
   * deleted now), so the replaced state stays in the history and the restore
   * itself can be undone the same way.
   *
   * Fields that differ are set to their earlier values, fields the earlier
   * state lacks are removed, and the attachment set is put back as it was:
   * attachments added since are removed, and earlier attachment states are
   * re-pointed at their stored chunks (no re-upload, ids unchanged). Fields
   * starting with `_` are managed by MindooDB and left alone. The change goes
   * through the same access checks as {@link changeDoc}.
   *
   * @throws when no state exists at that entry, when the document is deleted
   *   in that state, or when an attachment chunk it needs was purged.
   */
  restoreDocumentToEntry(
    docId: string,
    entryId: string,
    options?: ChangeOptions
  ): Promise<DocumentRestoreResult>;

  /**
   * Reconstruct the branch-local document state for a selected head within a
   * time-bounded DAG slice.
   */
  materializeDocumentBranchAtTimestamp(
    docId: string,
    timestamp: DocumentDagAnalysisTimestamp,
    headEntryId: string
  ): Promise<DocumentDagBranchMaterializationResult | null>;

  /**
   * Reconstruct the document state at a set of concurrent heads: the Automerge
   * multi-head document formed by replaying the union of those heads' ancestor
   * closures, with no descendant applied.
   *
   * Passing an entry's `dependencyIds` therefore yields the state the writer saw
   * right before that entry — one "before" image even when the entry merges
   * several parents. Unknown heads are ignored; when no head resolves (or the
   * list is empty) the result is `null`, meaning the document did not exist yet.
   */
  materializeDocumentAtHeads(
    docId: string,
    headEntryIds: string[]
  ): Promise<DocumentDagBranchMaterializationResult | null>;

  /**
   * Decode and summarize one DAG entry for hover/tooling use cases.
   */
  describeDocumentDagEntry(
    docId: string,
    entryId: string
  ): Promise<DocumentDagEntryDetails | null>;

  /**
   * Stream conflict analysis events for one or more documents.
   *
   * The API intentionally returns MindooDB DTOs only. It does not expose
   * Automerge documents, patches, or operation objects so the storage backend
   * can evolve without changing callers.
   */
  analyzeDocumentConflicts(
    docIds: string[],
    options?: DocumentConflictAnalysisOptions
  ): AsyncGenerator<DocumentConflictAnalysisEvent, void, unknown>;

  /**
   * Build a full conflict report for one document by consuming the streaming
   * analyzer internally.
   */
  getDocumentConflictReport(
    docId: string,
    options?: DocumentConflictReportOptions
  ): Promise<DocumentConflictReport>;

  /**
   * Resolve the value each conflicted path had at its merge base (the most
   * recent common ancestor of the branches that contributed to the conflict).
   *
   * Each query independently maps to a base value so the caller can request
   * lookups lazily — for example, only for the paths it currently displays.
   * Queries that share a merge base are coalesced internally so the
   * underlying document state is materialized at most once per base entry.
   */
  getDocumentConflictBaseValues(
    docId: string,
    queries: DocumentConflictBaseValueQuery[]
  ): Promise<DocumentConflictBaseValue[]>;

  /**
   * Return an incremental conflict-scan checkpoint for the current local view.
   *
   * Callers can persist this value after presenting scan results and pass it
   * back as `DocumentConflictAnalysisOptions.since` on the next run.
   */
  getConflictScanCheckpoint(): Promise<ConflictScanCheckpoint>;

  /**
   * Get all non-deleted document IDs in this database.
   *
   * @param options Optional filtering, e.g. `{ idPrefix }` to return only ids
   *   matching a content-type prefix (see {@link ListDocumentIdsOptions}).
   * @return A list of document IDs
   */
  getAllDocumentIds(options?: ListDocumentIdsOptions): Promise<string[]>;

  /**
   * Get all deleted document IDs in this database.
   *
   * Deleted documents remain available through history/time-travel APIs until
   * their history is purged.
   *
   * @param options Optional filtering, e.g. `{ idPrefix }` to return only ids
   *   matching a content-type prefix (see {@link ListDocumentIdsOptions}).
   * @return A list of deleted document IDs
   */
  getDeletedDocumentIds(options?: ListDocumentIdsOptions): Promise<string[]>;

  /**
   * How many documents this database holds locally that the current KeyBag
   * cannot open.
   *
   * Such documents are returned by no listing method and appear in no view, by
   * design — but that makes an under-provisioned device indistinguishable from
   * an empty database. This count is the difference: a UI can say "3 documents,
   * 7 hidden" instead of showing an empty list to a device whose user key is
   * still waiting for approval.
   *
   * Reflects what has arrived on this device, not what the tenant holds, and
   * includes deleted documents: the deletion state of a document we cannot
   * decrypt is not reliably knowable, its presence is.
   *
   * Synchronous and free — the tally is maintained while syncing and
   * reconciling, and persisted with the metadata checkpoint.
   */
  getInaccessibleDocumentCount?(): number;

  /**
   * Documents present in the local store that the current KeyBag cannot open.
   *
   * Unlike {@link getAllDocumentIds}, this returns ids that listings hide.
   * Each row is built from unsigned store metadata (`doc_create`, falling
   * back to `doc_snapshot`) — no payload is decrypted and no document is
   * materialized. Use it to tell an empty database apart from one whose
   * documents are sealed to someone else, and to show who authored them.
   *
   * Reflects what has arrived on this device, not what the tenant holds.
   */
  listInaccessibleDocuments?(
    options?: ListDocumentIdsOptions,
  ): Promise<InaccessibleDocumentInfo[]>;

  /**
   * List documents with their creation date, ordered chronologically.
   *
   * Creation dates are not part of the changefeed index, which tracks last
   * modification, so they come from a single metadata-only scan filtered to
   * the `doc_create` entries — one record per document. No payload is fetched
   * and no document is materialized, which is what makes this affordable
   * against a network-backed store: the filter travels with the scan request
   * and the server applies it.
   *
   * Existence and deletion are evaluated for the instant this database
   * instance represents. On a time-travel instance
   * ({@link OpenDBOptions.timeTravelDate}) a document deleted after the cutoff
   * still counts as existing, and one deleted before it counts as deleted
   * unless an undelete precedes the cutoff. Documents the caller holds no
   * decryption key for are never listed.
   *
   * @param options Ordering, lifecycle filter and `idPrefix` narrowing.
   * @return The matching documents, ordered by creation date.
   */
  listDocumentCreationDates(
    options?: ListDocumentCreationDatesOptions
  ): Promise<DocumentCreationDate[]>;

  /**
   * Get all document IDs that existed at a specific timestamp.
   * 
   * This method efficiently queries the content-addressed store to find
   * documents that existed at the given point in time. A document is considered
   * to exist at a timestamp if:
   * - It has a doc_create entry with createdAt <= timestamp
   * - Either it has no doc_delete entry, or its doc_delete entry has createdAt > timestamp
   * 
   * @param timestamp The timestamp to query (milliseconds since Unix epoch)
   * @return A promise that resolves to a list of document IDs that existed at the specified timestamp
   */
  getAllDocumentIdsAtTimestamp(timestamp: number): Promise<string[]>;

  /**
   * Delete a document by its ID.
   *
   * When `options.signingKeyPair` is provided, the delete lifecycle entry is
   * signed with that key instead of the current user's key.
   *
   * @param docId The ID of the document
   * @param options Optional signing options for the delete entry
   * @return A promise that resolves when the document is deleted
   */
  deleteDocument(docId: string, options?: DeleteOptions): Promise<void>;

  /**
   * The signed and decrypted Automerge changes of a document, without loading
   * it, for documents too large to load in this process
   * (`DocumentTooLargeError`): load them in an Automerge instance that may fail
   * on its own, e.g. in a worker. Snapshots are left out. Throws while the
   * tenant enforces access control; `null` for an unknown document.
   */
  getDocumentPayloads?(docId: string): Promise<MindooDocumentPayloads | null>;

  /**
   * Deletes a document this process cannot load, from a lifecycle change built
   * on top of its current heads that touches only `_lastModified` and
   * `_attachments` (checked). See {@link getDocumentPayloads}.
   */
  deleteDocumentWithChange?(
    docId: string,
    lifecycleChange: Uint8Array,
    options?: { documentUsernameHash?: string | null; attribution?: ChangeAttributionInput },
  ): Promise<void>;

  /**
   * Bulk-delete documents in a single append-only store write.
   *
   * Semantically equivalent to calling `deleteDocument()` once per id, but all
   * `doc_delete` lifecycle entries are persisted through one `putEntries()`
   * batch (a single readwrite transaction on IndexedDB-backed stores).
   *
   * Documents that are missing or already deleted are skipped (idempotent bulk
   * semantics). Any other failure, including a denied access-control precheck,
   * rejects the whole call before anything is written.
   *
   * @param docIds IDs of the documents to delete.
   * @param options Optional signing options applied to every delete entry.
   */
  deleteDocuments(docIds: string[], options?: DeleteOptions): Promise<void>;

  /**
   * Delete a document using a specific signing key.
   * This is like deleteDocument but allows signing with a different key than the current user's.
   * Used for directory operations that must be signed with the administration key.
   *
   * @deprecated Use `deleteDocument(docId, { signingKeyPair, signingKeyPassword })` instead.
   * 
   * @param docId The ID of the document
   * @param signingKeyPair The signing key pair to use for signing the deletion
   * @param signingKeyPassword The password to decrypt the signing private key
   * @return A promise that resolves when the document is deleted
   */
  deleteDocumentWithSigningKey(
    docId: string,
    signingKeyPair: SigningKeyPair,
    signingKeyPassword: string
  ): Promise<void>;

  /**
   * Undelete a document by its ID.
   *
   * Deleted documents remain in the append-only store. Undeleting writes a new
   * lifecycle entry that marks the latest document state as alive again without
   * clearing or replacing the existing document body.
   *
   * @param docId The ID of the document
   * @param options Optional signing options for the undelete entry
   * @return A promise that resolves when the document is undeleted
   */
  undeleteDocument(docId: string, options?: UndeleteOptions): Promise<void>;

  /**
   * Undelete many documents with few store writes.
   *
   * Every document gets the same entry as with its own `undeleteDocument()`,
   * after the same checks. The entries are written in parts and reported like
   * those of {@link changeDocs}. Documents that are missing, purged, not
   * deleted or not readable are skipped and listed.
   *
   * @param docIds IDs of the documents to bring back.
   */
  undeleteDocuments(docIds: string[], options?: BulkUndeleteOptions): Promise<BulkChangeResult>;

  /**
   * Change a document. This internally produces a binary Automerge change
   * to the underlying Automerge document, signs it with the current user's signing key,
   * optionally encrypts it with the appropriate encryption key, and appends it to the attached AppendOnlyStore.
   * 
   * Note: Signing and encryption use different keys:
   * - Signing uses the current user's signing key (Ed25519) - proves authorship and integrity
   *   The signature is created via tenant.signPayload()
   * - Encryption uses the tenant encryption key or a named symmetric key (AES-256) - protects content
   *   Encryption/decryption is handled via tenant.encryptPayload() and tenant.decryptPayload()
   * 
   * The encryption key ID is determined from the first entry's decryptionKeyId (stored in StoreEntryMetadata).
   * If the document was created with a named key, all subsequent changes use that same key.
   * 
   * @param doc The document to change
   * @param changeFunc The function to change the document (can be async to perform operations like signing)
   * @param options Optional signing options for the change entry
   * @return A promise that resolves when the document is changed
   */
  changeDoc(
    doc: MindooDoc,
    changeFunc: (doc: MindooDoc) => void | Promise<void>,
    options?: ChangeOptions
  ): Promise<void>;

  /**
   * Change many documents with few writes.
   *
   * Every document gets the same entry, signature, attribution and history as
   * with its own `changeDoc()`. The changes are written in parts (see
   * {@link BulkChangeOptions.batchSize}), each with one `putEntries()` call,
   * one cache write and one change event.
   *
   * - All checks of a part run before anything of it is written; a denied
   *   document or a throwing callback rejects the whole part.
   * - If the first part fails, its error is thrown as it is and nothing is
   *   changed. If a later one fails, a `BulkChangeError` names the documents
   *   that are already changed.
   * - Missing, deleted and unreadable documents are skipped and reported.
   * - A document changed elsewhere in the meantime keeps both changes.
   *
   * Callbacks of different documents may overlap when they are asynchronous.
   * An id that occurs twice is changed twice, in the given order.
   *
   * @param docIds IDs of the documents to change.
   * @param changeFunc Changes one document, like the callback of `changeDoc()`;
   *   `index` is the position in `docIds`.
   */
  changeDocs(
    docIds: string[],
    changeFunc: (doc: MindooDoc, index: number) => void | Promise<void>,
    options?: BulkChangeOptions
  ): Promise<BulkChangeResult>;

  /**
   * Predict whether a `createDocument` with these options would be allowed by
   * the active access control write policy, without writing anything
   * (docs/accesscontrol.md §9). Lets a UI disable a Save action and surface the
   * reason up front. When access control is not enforced, returns an
   * `allowed: true` decision. The actual `createDocument` throws
   * {@link AccessDeniedError} for the same denial.
   *
   * @param options The same options that would be passed to `createDocument`.
   *   Only `initialValues`, `decryptionKeyId`, and the signing key are used.
   */
  canCreate(options?: CreateOptions): Promise<AccessDecision>;

  /**
   * Predict whether applying `candidateAfter` as `doc`'s next state via
   * `changeDoc` would be allowed by the active write policy, without writing.
   *
   * @param doc The document that would be changed.
   * @param candidateAfter The intended full "after" document state.
   * @param signingKeyPair Optional custom signing key (matches `changeDoc`).
   */
  canChange(
    doc: MindooDoc,
    candidateAfter: Record<string, unknown>,
    signingKeyPair?: SigningKeyPair
  ): Promise<AccessDecision>;

  /**
   * Add readers to a sealed document. Cheap: one RSA wrap per new user, no
   * rotation. The new readers can decrypt the whole history. Names are
   * canonicalized (`CN=alice/O=contoso`) and matched case-insensitively;
   * they must include `O=`.
   *
   * With `history: "none"` the key rotates first and the new readers only get
   * the new generation: nothing written before they were added is readable for
   * them (for a group document: no older group documents). See {@link revealHistory}.
   */
  addRecipients(
    doc: MindooDoc,
    recipients: import("./userkeys/sealedTypes").RecipientSpec[],
    options?: import("./userkeys/sealedTypes").RecipientChangeOptions,
  ): Promise<import("./userkeys/sealedTypes").RecipientChangeResult>;
  /**
   * Give readers that were added with `history: "none"` the older key
   * generations, so they can read the whole history after all. No rotation.
   * The caller must hold the whole series.
   */
  revealHistory?(
    doc: MindooDoc,
    recipients: import("./userkeys/sealedTypes").RecipientSpec[],
    options?: import("./userkeys/sealedTypes").RecipientChangeOptions,
  ): Promise<import("./userkeys/sealedTypes").RecipientChangeResult>;
  /**
   * Whether a sealed document's key blocks went apart through concurrent
   * recipient changes (two members changed the list while offline), and how:
   * `forked` when two blocks share the newest epoch, `missing` for current
   * readers without a wrap in the newest block (added in a branch that lost),
   * `stale` for removed readers who still have one. Null when nothing is to
   * repair or this replica cannot tell (it does not hold the document key).
   * The caller decides when to call {@link repairRecipients}; any reader may.
   */
  recipientsNeedRepair?(doc: MindooDoc): Promise<import("./userkeys/sealedTypes").RecipientRepairNeed | null>;
  /**
   * Seals the document key once more for exactly the current readers, with a
   * new generation, after concurrent recipient changes
   * ({@link recipientsNeedRepair}). Keys of the concurrent branches go into
   * the new block, so readers added later read what was written in either
   * branch. Removed readers cannot read anything written afterwards.
   */
  repairRecipients?(
    doc: MindooDoc,
    options?: import("./userkeys/sealedTypes").RecipientChangeOptions,
  ): Promise<import("./userkeys/sealedTypes").RecipientChangeResult>;
  /**
   * Drop readers from a sealed document. Rotates the document key: removed
   * readers keep what they already have, and cannot read later changes.
   * Names are canonicalized and matched case-insensitively.
   */
  removeRecipients(
    doc: MindooDoc,
    recipients: import("./userkeys/sealedTypes").RecipientSpec[],
    options?: import("./userkeys/sealedTypes").RecipientChangeOptions,
  ): Promise<import("./userkeys/sealedTypes").RecipientChangeResult>;
  /**
   * Replace the recipient list. Diffs against the current set: additions wrap,
   * removals rotate. The author stays on the list unless `includeSelf: false`.
   */
  setRecipients(
    doc: MindooDoc,
    recipients: import("./userkeys/sealedTypes").RecipientSpec[],
    options?: import("./userkeys/sealedTypes").RecipientChangeOptions,
  ): Promise<import("./userkeys/sealedTypes").RecipientChangeResult>;
  canChangeRecipients(
    doc: MindooDoc,
    next: import("./userkeys/sealedTypes").RecipientSpec[],
  ): Promise<AccessDecision>;

  /**
   * Create a deposit key for a group document of this database
   * (docs/userkeys.md §6.8): a key pair whose public half depositors seal
   * deliveries to (`recipients: [{ devicePem }]`), and whose private half is
   * stored in a document that uses the group's key series, so only the group's
   * members open the deliveries. The caller must be a member. Rotating means
   * creating a new one; older ones stay readable for the members.
   */
  createDepositKey?(groupDocId: string): Promise<import("./userkeys/depositKeys").DepositKeyInfo>;
  /**
   * The deposit keys of this database this replica can read, newest first;
   * only those of `groupDocId` when given.
   */
  listDepositKeys?(groupDocId?: string): Promise<import("./userkeys/depositKeys").DepositKeyInfo[]>;
  /**
   * For someone else's personal database: remove this replica's copy when the
   * tenant directory says this user may no longer read it (the delegation was
   * taken away). Runs by itself when a pull is refused. Returns the number of
   * documents removed.
   */
  dropReplicaIfAccessRevoked?(): Promise<number>;

  /**
   * Predict whether deleting `doc` via `deleteDocument` would be allowed by the
   * active write policy, without writing.
   *
   * @param doc The document that would be deleted.
   * @param signingKeyPair Optional custom signing key (matches `deleteDocument`).
   */
  canDelete(
    doc: MindooDoc,
    signingKeyPair?: SigningKeyPair
  ): Promise<AccessDecision>;

  /**
   * Predict whether undeleting `doc` via `undeleteDocument` would be allowed by
   * the active write policy, without writing.
   *
   * @param doc The document that would be undeleted.
   * @param signingKeyPair Optional custom signing key (matches `undeleteDocument`).
   */
  canUndelete(
    doc: MindooDoc,
    signingKeyPair?: SigningKeyPair
  ): Promise<AccessDecision>;

  /**
   * Apply granular text edits at a document path.
   *
   * If `baseHeads` is provided, edits are applied at that historical Automerge
   * version using `changeAt`, then merged into the current document. This lets
   * apps flush buffered text operations based on a stale local copy without
   * overwriting concurrent edits that arrived meanwhile.
   */
  applyTextPatch(doc: MindooDoc, patch: MindooTextPatch, options?: PatchOptions): Promise<MindooTextPatchResult>;

  /**
   * Apply granular JSON edits at document paths.
   *
   * If `baseHeads` is provided, edits are applied at that historical Automerge
   * version using `changeAt`, then merged into the current document. This lets
   * apps flush buffered object/list operations based on a stale local copy
   * without replacing concurrent changes that arrived meanwhile.
   */
  applyJsonPatch(doc: MindooDoc, patch: MindooJsonPatch, options?: PatchOptions): Promise<MindooJsonPatchResult>;

  /**
   * Apply a rich-text span snapshot at a document path.
   *
   * The patch describes the desired final state of the rich-text field as an
   * ordered list of {@link MindooRichTextSpan}s (text runs with marks plus
   * block markers). The implementation forwards the snapshot to Automerge's
   * `updateSpans`, which structurally diffs it against the current spans and
   * produces a minimal change — so two replicas writing different snapshots
   * concurrently still merge into a consistent document instead of clobbering
   * each other. If `baseHeads` is provided, the rich-text update is authored
   * at that historical Automerge version using `changeAt`, then merged into
   * the current document; this lets editors flush a snapshot taken from a
   * stale local copy without overwriting concurrent edits that arrived
   * meanwhile. The target path is autovivified to an empty string when it
   * does not yet exist; applying a rich-text patch on top of a non-string
   * value at the same path is rejected.
   */
  applyRichTextPatch(doc: MindooDoc, patch: MindooRichTextPatch, options?: PatchOptions): Promise<MindooRichTextPatchResult>;

  /**
   * Apply ordered positional rich-text operations at a document path.
   *
   * If `baseHeads` is provided, the operations are authored at that historical
   * Automerge version using `changeAt`, then merged into the current document.
   */
  applyRichTextStepsPatch(doc: MindooDoc, patch: MindooRichTextStepPatch, options?: PatchOptions): Promise<MindooRichTextPatchResult>;

  /**
   * Apply several kinds of edits to one document as ONE Automerge change (one
   * history entry): top-level `set`/`unset`, then `json`, `text`, `richText` and
   * `richTextSteps` patches, in that order, all or nothing.
   *
   * Every part that carries `baseHeads` must carry the same ones (see
   * {@link canApplyAsOneChange}); the change is then authored at those heads and
   * merged into the current document, like the single-kind methods do. Parts
   * without `baseHeads` (and `set`/`unset`) apply within the same change, after
   * the parts before them — e.g. a rich text for an element the `json` part
   * creates.
   */
  applyDocumentUpdate(doc: MindooDoc, update: MindooDocumentUpdate, options?: PatchOptions): Promise<MindooJsonPatchResult>;

  /**
   * {@link applyDocumentUpdate} for many documents with few writes, written in
   * parts and reported like {@link changeDocs}.
   */
  applyDocumentUpdates(
    updates: Array<{ docId: string; update: MindooDocumentUpdate }>,
    options?: PatchOptions & Pick<BulkChangeOptions, "batchSize">
  ): Promise<BulkChangeResult>;

  /**
   * Read the current Automerge rich-text spans from a document path.
   *
   * Returns the live ordered span list together with the document heads at
   * read time. Embedded `Automerge.ImmutableString` values are dehydrated to
   * {@link MindooRichTextImmutableString} so the snapshot is fully
   * JSON-serializable. The returned `heads` are the natural value to feed
   * back into `MindooRichTextPatch.baseHeads` when authoring the next edit.
   */
  getRichTextSnapshot(doc: MindooDoc, path: Array<string | number>): Promise<MindooRichTextSnapshot>;

  /**
   * The type of the value at `path` of `doc`, or `undefined` when nothing is
   * there; same as {@link MindooDoc.getFieldType}.
   */
  getFieldType(doc: MindooDoc, path: string | Array<string | number>): Promise<MindooFieldType | undefined>;

  /**
   * Create stable cursors for character positions in the text at `path`.
   *
   * A cursor is an opaque string that identifies a character rather than an
   * index, so it keeps pointing at the same spot while other users insert or
   * delete text before it. It names the character at its index; text inserted
   * exactly at that index lands before the character. To anchor a range,
   * create cursors for its first and its last character and add 1 to the
   * resolved end, so text typed right after the range does not extend it. Persist cursors in the document (e.g. as
   * `MindooValue.atomic()` values) to anchor comments, highlights, bookmarks or
   * annotations, and turn them back into indexes with
   * {@link resolveTextCursors}. When the character a cursor points at is
   * deleted, it resolves to the position where that character used to be.
   *
   * The field must be Automerge text (a string written with `set`, a text
   * splice, or rich text); atomic strings have no cursors.
   *
   * @param doc The document
   * @param path Path of the text field
   * @param positions Character indexes (clamped to the text length), or
   *   `"start"` / `"end"`
   * @param options Optional `heads` to address the text as it was at that version
   */
  getTextCursors(
    doc: MindooDoc,
    path: Array<string | number>,
    positions: MindooTextCursorPosition[],
    options?: MindooTextCursorOptions,
  ): Promise<MindooTextCursorsResult>;

  /**
   * Resolve cursors from {@link getTextCursors} to character indexes in the
   * text at `path`, for the current document or, with `options.heads`, for a
   * historical version.
   *
   * @throws Error if a cursor does not belong to this text field
   */
  resolveTextCursors(
    doc: MindooDoc,
    path: Array<string | number>,
    cursors: string[],
    options?: MindooTextCursorOptions,
  ): Promise<MindooTextCursorPositionsResult>;

  /**
   * Export the full internal Automerge document as a binary snapshot.
   *
   * Returns the decrypted `Automerge.save()` payload together with the current
   * document heads so external editors can host a local replica and later flush
   * raw Automerge change bytes back via {@link applyAutomergeChanges}.
   */
  exportAutomergeSnapshot(doc: MindooDoc): Promise<MindooAutomergeSnapshot>;

  /**
   * Merge raw Automerge change bytes into the current document and persist them.
   *
   * Each change in `patch.changes` is merged into the server's current document
   * with `Automerge.applyChanges`, so edits authored against an older snapshot
   * still combine with concurrent server-side changes. Optional `baseHeads`
   * records the client's starting heads for logging only; it does not gate the
   * merge. When `replicaHeads` is supplied, the response includes
   * `changesSince` — the incremental bytes needed to bring the client's local
   * replica up to the merged canonical heads without a full snapshot download.
   * The resulting delta is encrypted and stored as one or more `doc_change`
   * entries.
   */
  applyAutomergeChanges(
    doc: MindooDoc,
    patch: MindooAutomergeChangesPatch,
  ): Promise<MindooAutomergePatchResult>;

  /**
   * Change a document using a specific signing key.
   * This is like changeDoc but allows signing with a different key than the current user's.
   * Used for directory operations that must be signed with the administration key.
   *
   * @deprecated Use `changeDoc(doc, changeFunc, { signingKeyPair, signingKeyPassword })` instead.
   * 
   * @param doc The document to change
   * @param changeFunc The function to change the document (can be async)
   * @param signingKeyPair The signing key pair to use for signing the change
   * @param signingKeyPassword The password to decrypt the signing private key
   * @return A promise that resolves when the document is changed
   */
  changeDocWithSigningKey(
    doc: MindooDoc,
    changeFunc: (doc: MindooDoc) => void | Promise<void>,
    signingKeyPair: SigningKeyPair,
    signingKeyPassword: string
  ): Promise<void>;

  /**
   * Iterate over documents that changed since a given cursor using an async generator.
   * 
   * Documents are returned in modification order (oldest first).
   * Documents are yielded one at a time, allowing early termination via `break` after each document.
   * 
   * Example usage:
   * ```typescript
   * for await (const { doc, cursor } of db.iterateChangesSince(null)) {
   *   const data = doc.getData();
   *   if (data.type === "target") {
   *     // Process document
   *     break; // Stop iteration early if needed - works after each document
   *   }
   * }
   * ```
   *
   * @param cursor The cursor to start processing changes from. Use `null` to start from the beginning.
   * @param options Optional filtering, e.g. `{ idPrefix }` to skip non-matching
   *   documents before their body is loaded/decrypted (see {@link IterateChangesOptions}).
   * @return An async generator that yields ProcessChangesResult objects containing the document and its cursor. Each document is yielded immediately after loading, enabling early termination.
   */
  iterateChangesSince(
    cursor: ProcessChangesCursor | null,
    options?: IterateChangesOptions
  ): AsyncGenerator<ProcessChangesResult, void, unknown>;

  /**
   * Iterate over latest-state change metadata since a given cursor without
   * loading, verifying, or decrypting the full document body.
   *
   * This is intended for external indexes, sync checkpoints, and overview UIs
   * that only need document IDs, deletion flags, and cursors.
   *
   * @param cursor The cursor to start processing changes from. Use `null` to start from the beginning.
   * @param options Optional filtering, e.g. `{ idPrefix }` to emit only changes
   *   for documents matching a content-type prefix (see {@link IterateChangesOptions}).
   * @return An async generator that yields metadata-only change summaries.
   */
  iterateChangeMetadataSince(
    cursor: ProcessChangesCursor | null,
    options?: IterateChangesOptions
  ): AsyncGenerator<ProcessChangeSummaryResult, void, unknown>;

  /**
   * Return the latest available changefeed cursor without iterating the full
   * change index. Returns `null` when the database has no indexed changes yet.
   */
  getLatestChangeCursor?(): ProcessChangesCursor | null;

  /**
   * Count the number of changefeed entries after the given cursor without
   * iterating them (O(log n) binary search on the internal change index).
   *
   * Useful for progress reporting before/while consuming
   * {@link iterateChangesSince} — e.g. "processed X of Y documents".
   *
   * @param cursor The cursor to count from. Use `null` to count all entries.
   * @param options Optional filtering, e.g. `{ idPrefix }` to count only changes
   *   for documents matching a content-type prefix (see {@link IterateChangesOptions}).
   *   Note: a prefix-filtered count walks the changefeed tail instead of the
   *   O(log n) binary-search fast path.
   */
  countChangesSince?(
    cursor: ProcessChangesCursor | null,
    options?: IterateChangesOptions
  ): number;

  /**
   * Get (lazily creating) the document summary buffer for this database —
   * the changefeed-maintained field-value index backing ad-hoc queries and
   * summary-based views (see docs/adhoc-queries.md).
   *
   * @param config Optional summary configuration. On a later call with a
   *   different configuration, a resumable backfill re-extracts all
   *   documents (documents themselves are never rewritten).
   */
  getSummaryStore?(config?: SummaryConfig): DocumentSummaryStore;

  /**
   * The filing store `store` of this database: folders plus documents filed
   * into them via sidecar documents, without changing the filed documents
   * (see docs/folders.md). Join it into views with
   * `VirtualViewBuilder.withFilingStore` and use `folders()` / `inFolder()`
   * in column and filter expressions.
   */
  filing?(store: string, options?: import("./filing/MindooFilingStore").FilingStoreOptions): import("./filing/MindooFilingStore").MindooFilingStore;

  /**
   * Read the summary configuration from the synced setup document
   * (`dbsetup`, field `summarySetup`). Returns `null` when no setup
   * document or no configuration exists. See docs/adhoc-queries.md.
   */
  getSummarySetup?(): Promise<SummaryConfig | null>;

  /**
   * Write the summary configuration into the synced setup document
   * (created idempotently when missing). `null` removes the configuration
   * (fallback to the default auto-include config). Summary stores without
   * an explicit code-provided configuration follow this document via the
   * changefeed and re-extract through a resumable backfill.
   */
  setSummarySetup?(config: SummaryConfig | null): Promise<void>;

  /**
   * Enable/disable summary auto-follow (default: enabled). When enabled,
   * the summary buffer catches up in the background after every coalesced
   * change event (one run per sync batch / event-loop turn), so queries
   * don't stall after receiving many documents.
   */
  setSummaryAutoUpdateEnabled?(enabled: boolean): void;

  /**
   * Get (lazily creating) the full-text index for this database — a
   * changefeed-maintained, encrypted-at-rest search index over extracted
   * document text (see docs/fulltext-search.md). Indexing is OPT-IN:
   * without `enabled: true` (setup document or explicit `config`) the
   * index stays empty.
   *
   * @param config Optional full-text configuration. On a later call with
   *   a different configuration, the engine is recreated and a resumable
   *   backfill re-indexes all documents.
   */
  getFullTextIndex?(config?: FulltextConfig): DocumentFullTextIndex;

  /**
   * Read the full-text configuration from the synced setup document
   * (`dbsetup`, field `fulltextSetup`). Returns `null` when no setup
   * document or no configuration exists. See docs/fulltext-search.md.
   */
  getFulltextSetup?(): Promise<FulltextConfig | null>;

  /**
   * Write the full-text configuration into the synced setup document
   * (created idempotently when missing). `null` removes the configuration
   * (indexing falls back to disabled). Indexes without an explicit
   * code-provided configuration follow this document via the changefeed
   * and re-index through a resumable backfill.
   */
  setFulltextSetup?(config: FulltextConfig | null): Promise<void>;

  /**
   * Register an attachment text extractor for full-text indexing.
   * Host environments call this when opening the database; extraction
   * only happens for databases whose `fulltextSetup` has
   * `attachments: true`.
   *
   * @returns An unregister function.
   */
  registerAttachmentTextExtractor?(extractor: AttachmentTextExtractor): () => void;

  /**
   * Read the attachment extraction configuration from the synced setup
   * document (`dbsetup`, field `extractionSetup`). Configures host-side
   * extraction services (e.g. OCR) that persist results at the attachment
   * entry via {@link MindooDoc.setAttachmentExtractedText}. Returns `null`
   * when no setup document or no configuration exists.
   */
  getExtractionSetup?(): Promise<ExtractionConfig | null>;

  /**
   * Write the attachment extraction configuration into the synced setup
   * document (created idempotently when missing). `null` removes the
   * configuration (extraction services stay idle). Idempotent: writing an
   * unchanged configuration produces no new document revision.
   */
  setExtractionSetup?(config: ExtractionConfig | null): Promise<void>;

  /**
   * Full-text search over the document full-text index (see
   * docs/fulltext-search.md). Brings the index up to date first, then
   * returns matching documents best-score-first. Results are
   * device-specific under E2EE: documents whose decryption keys are
   * missing locally are not indexed and cannot match.
   *
   * @throws Error when full-text indexing is not enabled for this database.
   */
  searchText?(query: string, options?: FulltextSearchOptions): Promise<FulltextSearchResult>;

  /**
   * Enable/disable full-text auto-follow (default: enabled). Mirrors
   * {@link setSummaryAutoUpdateEnabled} for the full-text index; only
   * databases with an ACTIVE full-text index pay any cost.
   */
  setFulltextAutoUpdateEnabled?(enabled: boolean): void;

  /**
   * Run an ad-hoc query against the document summary buffer (see
   * docs/adhoc-queries.md). The filter is a MindooDB expression-language
   * expression; documents are never materialized unless
   * `options.allowFullScan` is set.
   */
  query?(query: MindooQuery, options?: MindooQueryOptions): Promise<MindooQueryResult>;

  /**
   * Facets and totals per group of the matching documents (like
   * `GROUP BY`), answered from the summary buffer: see
   * {@link MindooAggregateRequest}.
   */
  aggregate?(request: MindooAggregateRequest, options?: MindooQueryOptions): Promise<MindooAggregateResult>;

  /**
   * Build an ephemeral, summary-backed VirtualView (categories, sorting,
   * totals as usual — fed from the summary buffer, no document
   * materialization). Not cached; call `dispose()` when done.
   */
  queryView?(
    definition: MindooQueryViewDefinition,
    options?: VirtualViewUpdateOptions
  ): Promise<EphemeralSummaryView>;

  /**
   * Compare the matching documents at two points in time: added, removed
   * and changed documents (in the compared fields) plus optional totals at
   * both points (see docs/timetravel.md). Answered from two summary
   * queries over time-travel instances (`to` omitted: the live state).
   */
  compareAt?(request: MindooCompareAtRequest, options?: MindooQueryOptions): Promise<MindooCompareAtResult>;

  /**
   * The history index configuration of the synced `dbsetup` document
   * (field `historySetup`, see docs/history-index.md), or `null`.
   */
  getHistorySetup?(): Promise<HistoryConfig | null>;

  /**
   * Write the history index configuration (opt-in, synced; every device
   * builds its own index from what it can decrypt). `null` removes it.
   */
  setHistorySetup?(config: HistoryConfig | null): Promise<void>;

  /** Progress and coverage of the history index. */
  getHistoryIndexStatus?(): Promise<HistoryIndexStatus>;

  /** Listen to the progress of history index runs (background ones included). */
  onHistoryIndexProgress?(listener: (status: HistoryIndexStatus) => void): () => void;

  /** Bring the history index up to date now (abortable, with progress). */
  updateHistoryIndex?(options?: HistoryIndexUpdateOptions): Promise<HistoryIndexStatus>;

  /** Field values over time (spans), from the history index. */
  queryHistory?(request: MindooHistoryQuery, options?: HistoryQueryOptions): Promise<MindooHistoryQueryResult>;

  /** A measure per time bucket (and group): counts and totals at each bucket end, from the history index. */
  trend?(request: MindooTrendRequest, options?: HistoryQueryOptions): Promise<MindooTrendResult>;

  /** How long a field kept each value, from the history index. */
  durations?(request: MindooDurationsRequest, options?: HistoryQueryOptions): Promise<{ values: MindooDurationStats[]; coverage: HistoryCoverage }>;

  /** Value changes of a field (from → to), from the history index. */
  transitions?(request: MindooTransitionsRequest, options?: HistoryQueryOptions): Promise<{ transitions: MindooTransition[]; coverage: HistoryCoverage }>;

  /** The AI-agent runs (every agent change, any field), newest first, from the history index's run index. */
  agentRuns?(request?: MindooAgentRunsRequest, options?: HistoryQueryOptions): Promise<MindooAgentRunsResult>;

  /** How often values changed per author, document or field, from the history index. */
  changeStats?(request: MindooChangeStatsRequest, options?: HistoryQueryOptions): Promise<{ stats: MindooChangeStat[]; coverage: HistoryCoverage }>;

  /**
   * Register a listener notified after documents change (local writes,
   * sync ingest, access flips, witness updates). Events are coalesced —
   * one event per sync batch / local commit — and carry only lightweight
   * metadata; consumers needing full replay semantics should read
   * {@link iterateChangesSince} from their own cursor instead.
   *
   * @returns An unsubscribe function.
   */
  addChangeListener?(listener: DbChangeListener): () => void;

  /**
   * Live query: delivers the initial result asynchronously, re-evaluates
   * after coalesced change events, and calls `onResult` only when the
   * result actually changed.
   */
  queryLive?(
    query: MindooQuery,
    onResult: (result: MindooQueryResult) => void,
    options?: MindooQueryOptions & { onError?: (error: unknown) => void }
  ): MindooQuerySubscription;

  /**
   * Sync changes from the append-only store by finding new changes and processing them.
   * This method can be called multiple times to incrementally sync new changes.
   * On first call (when processedChangeHashes is empty), it will process all changes.
   *
   * The method uses a stored list of processed change hashes to determine which changes
   * are new. It calls AppendOnlyStore.findNewChanges() to find unprocessed changes,
   * then processes them to update the cached database documents and index.
   * After processing, the new change hashes are appended to the stored list.
   *
   * Sync deliberately does NOT trigger the L2 background warmer. Callers
   * that want to warm the L2 cache after a sync (e.g. the Haven sync
   * page once a sync settles) should call {@link startBackgroundWarmer}
   * explicitly. This keeps casual `syncStoreChanges()` calls cheap and
   * leaves warmer scheduling to the caller, which knows whether the
   * cost of a full L2 walk is worth paying for the current workload.
   *
   * @return A promise that resolves when the sync is complete.
   */
  syncStoreChanges(): Promise<void>;

  /**
   * Would the builtin `directory` / `userdirectory` invariant forbid this
   * entry? For callers that accept entries from somewhere other than a server
   * — a peer sync — and therefore have to apply the admin/owner rules
   * themselves before storing anything.
   *
   * Applies the server's write rule, not the lenient load-path filter: an
   * owner that cannot be resolved is a refusal. `batch` is the rest of the
   * delivery, so a new document's `doc_create` in the same batch names its
   * owner. Everything admitted also passes the load path. Returns false for
   * databases without a builtin invariant, so it can be asked unconditionally.
   */
  violatesBuiltinWriteInvariant(
    entry: BuiltinIngestEntry,
    batch?: readonly BuiltinIngestEntry[],
  ): Promise<boolean>;

  /**
   * Reconcile local document visibility with the current tenant KeyBag.
   *
   * Reveals documents whose decryption keys are now available, hides
   * documents whose keys have been removed, and purges any plaintext
   * caches for inaccessible documents. The method only touches in-memory
   * and L2 caches owned by this database instance - it does not write
   * synthetic store entries and is safe to call repeatedly.
   *
   * Optional so alternative database implementations (e.g. read-only
   * views, time-travel snapshots) can omit it.
   */
  reconcileKeyVisibility?(keyIds?: ReadonlySet<string>): Promise<void>;

  /**
   * Start the L2 background warmer.
   *
   * Walks the in-memory document index and ensures every document has
   * an up-to-date L2 cache record (using the same internal load-from-L2
   * code path foreground reads use). Runs in batches with cooperative
   * yields so foreground operations are not starved.
   *
   * Intended to be called explicitly by long-lived sessions that just
   * finished a sync (e.g. the Haven sync page after pulling/pushing
   * completes) so subsequent reads - especially virtual view rebuilds
   * - hit the fast L2 path. Casual database opens should NOT call this;
   * pay the warmer cost only when the workload is about to benefit
   * from a fully warm L2.
   *
   * Single-flight: a second call while the warmer is already running
   * returns the same in-flight promise rather than starting a second
   * pass. The returned promise resolves when the warmer has finished
   * (either by visiting every document or by being cancelled via
   * {@link stopBackgroundWarmer} or via the optional `signal`).
   *
   * @param options See {@link StartBackgroundWarmerOptions}: optional
   *   `signal` for per-call cancellation and `onProgress` for driving
   *   a progress UI.
   */
  startBackgroundWarmer?(options?: StartBackgroundWarmerOptions): Promise<void>;

  /**
   * Cancel the running background warmer (if any). Returns a promise
   * that resolves once the in-flight warmer pass has observed the
   * cancellation and returned (so callers can `await` clean shutdown).
   * Safe to call when no warmer is running - resolves immediately in
   * that case.
   *
   * Useful before initiating destructive operations (key rotation, data
   * wipe, etc.) so the warmer cannot race against the mutation, and at
   * the end of tests to ensure no background work outlives the test.
   */
  stopBackgroundWarmer?(): Promise<void>;

  /**
   * Returns `true` while the L2 background warmer is actively
   * processing documents. Useful for "Warming…" UI indicators and
   * tests that need to coordinate with warmer progress.
   */
  isWarmerRunning?(): boolean;

  /**
   * Snapshot of the current (or most recent) background warmer pass's
   * progress, or `null` if no warmer has ever run on this database
   * instance. Designed for UIs that mount AFTER the warmer has already
   * started (e.g. the user navigates back to the Sync page mid-warm)
   * and need to "catch up" on state without missing onProgress events.
   *
   * After a warmer settles, the returned snapshot persists with its
   * final `phase` (`"done"` or `"cancelled"`) so the UI can decide
   * whether to keep showing a "Optimized" message or fade away. The
   * snapshot is replaced on the next {@link startBackgroundWarmer}
   * call.
   */
  getBackgroundWarmerProgress?(): BackgroundWarmerProgress | null;

  /**
   * Copy one document into another database, either flattened to a single
   * revision or with its full revision history.
   *
   * Unlike {@link pullChangesFrom} / {@link pushChangesTo}, which replicate one
   * database between peers, this moves content ACROSS databases — and, with
   * `signingKeyPair` unset and the right options, across tenants too.
   *
   * The default is a flattened copy under a freshly generated document id,
   * authored by the current user. `mode: "history"` carries the whole revision
   * graph instead; adding `targetDocId: "same"` and `authorship: "preserve"`
   * (only legal within one tenant, under the same encryption key, into a
   * different database) keeps the original signers' signatures valid, which is
   * what makes {@link copyDocumentsTo} usable as a sharding tool.
   *
   * See `docs/document-copy.md` for the full strategy matrix and caveats.
   *
   * @param docId The document to copy.
   * @param target The database to copy into.
   * @param options See {@link CopyDocumentOptions}.
   * @return What was copied, including the resulting target document id.
   */
  copyDocumentTo(
    docId: string,
    target: MindooDB,
    options?: CopyDocumentOptions,
  ): Promise<CopyDocumentResult>;

  /**
   * Report what {@link copyDocumentTo} would do with these options, without
   * writing anything: the strategy it would use, whether the original authors'
   * signatures would survive, whether it would merge into an existing document,
   * and — via `reasons` — why not, when the answer is no.
   *
   * @param docId The document that would be copied.
   * @param target The database it would be copied into.
   * @param options The same options that would be passed to {@link copyDocumentTo}.
   */
  canCopyDocumentTo(
    docId: string,
    target: MindooDB,
    options?: CopyDocumentOptions,
  ): Promise<CopyFeasibility>;

  /**
   * Copy many documents into another database in one pass.
   *
   * With `mode: "history"`, `targetDocId: "same"` and `authorship: "preserve"`
   * this splits a database into shards with document ids, full history and
   * original signers intact, without decrypting or re-signing anything.
   * Repeated runs transfer only the delta, so a shard can proceed while users
   * keep working; see the migration playbook in `docs/document-copy.md`.
   *
   * A failure on one document does not abort the run — failures are collected
   * in {@link CopyDocumentsResult.failed}.
   *
   * @param selector Which documents to copy: explicit ids, id prefixes, or both.
   * @param target The database to copy into.
   * @param options See {@link CopyDocumentsOptions}.
   */
  copyDocumentsTo(
    selector: CopyDocumentSelector,
    target: MindooDB,
    options?: CopyDocumentsOptions,
  ): Promise<CopyDocumentsResult>;

  /**
   * Export documents with their whole revision history, attachment chunks and
   * authors into a plain document archive (`.mdbdocs` once zipped). Payloads
   * are decrypted, so protect the result before it leaves the device. See
   * `archive/documentArchive.ts` for the layout.
   *
   * @param docIds The documents to export.
   * @return The archive as a map of relative paths to file contents.
   */
  exportDocumentArchive(
    docIds: string[],
    options?: ExportDocumentArchiveOptions,
  ): Promise<DocumentArchiveFiles>;

  /**
   * Parse a document archive and verify its file hashes and the exporter's
   * manifest signature. Throws `DocumentArchiveFormatError` when it is not
   * intact.
   */
  readDocumentArchive(files: DocumentArchiveFiles): Promise<DocumentArchive>;

  /** Which of the archive's documents already exist in this database. */
  checkDocumentArchiveImport(archive: DocumentArchive): Promise<DocumentArchiveImportCheck>;

  /**
   * Import a document archive. Refuses with `DocumentArchiveConflictError`
   * when any of its documents exists here already. Entry ids and dependencies
   * are kept; entries are re-encrypted, signed by the current user and carry a
   * provenance record naming their original author.
   */
  importDocumentArchive(
    archive: DocumentArchive,
    options?: ImportDocumentArchiveOptions,
  ): Promise<ImportDocumentArchiveResult>;

  /**
   * Pull changes from a remote content-addressed store or another MindooDB instance.
   *
   * @param remote The remote store or MindooDB instance to pull changes from
   * @param options Optional sync options for progress tracking, paging, and cancellation
   * @return A promise that resolves with the sync result
   */
  pullChangesFrom(remote: ContentAddressedStore | MindooDB, options?: SyncOptions): Promise<SyncResult>;

  /**
   * Push changes to a remote content-addressed store or another MindooDB instance.
   *
   * @param remote The remote store or MindooDB instance to push changes to
   * @param options Optional sync options for progress tracking, paging, and cancellation
   * @return A promise that resolves with the sync result
   */
  pushChangesTo(remote: ContentAddressedStore | MindooDB, options?: SyncOptions): Promise<SyncResult>;
}

/**
 * The parts of an incoming entry the builtin `directory` / `userdirectory`
 * ingest check reads. A full {@link StoreEntry} fits; `encryptedData` and
 * `decryptionKeyId` are only needed to read the owner out of a userkey
 * document's `doc_create`.
 */
export interface BuiltinIngestEntry {
  entryType?: string;
  createdByPublicKey: string;
  docId?: string;
  encryptedData?: Uint8Array;
  decryptionKeyId?: string;
  /**
   * Witness receipt and the metadata it signs. An entry of a delegated admin
   * (docs/accesscontrol.md §6.13) only passes with a valid receipt of a trusted
   * witness; a full {@link StoreEntry} carries all of these.
   */
  id?: string;
  contentHash?: string;
  createdAt?: number;
  receivedAt?: number;
  receivedByPublicKey?: string;
  receivedDateSignature?: Uint8Array;
  receiptScheme?: string;
}
