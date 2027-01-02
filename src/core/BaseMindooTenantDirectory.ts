import { JOIN_REQUESTS_DB_ID } from "./joinrequests/types";
import {
  DEFAULT_TENANT_KEY_ID,
  type DeviceSelfGrant,
  type DirectoryUserDetails,
  type DirectoryUserLookup,
  type GrantKeyPair,
  type GrantKeyPairInfo,
  EncryptedPrivateKey,
  MindooDB,
  MindooDoc,
  MindooTenant,
  MindooTenantDirectory,
  ProcessChangesCursor,
  PublicUserId,
  SigningKeyPair,
  PUBLIC_INFOS_KEY_ID,
  DIRECTORY_DB_ID,
  USER_DIRECTORY_DB_ID,
} from "./types";
import { DocumentDeletedError, DocumentNotFoundError } from "./errors";
import { entryTrustedTime, isProvisional } from "./storeEntryTime";
import {
  PERSONAL_SHARES_DOC_ID_PREFIX,
  SEND_ON_BEHALF_DOC_ID_PREFIXES,
  DELEGATE_PROTECTED_DOC_ID_PREFIXES,
  delegatedRight,
  newestPersonalShares,
  parsePersonalShares,
  type PersonalSharesRecord,
} from "./personalShares";
import { TEAM_SHARES_DOC_ID_PREFIX, newestTeamShares, parseTeamShares, type TeamSharesRecord } from "./teamShares";
import {
  DEFAULT_GUEST_TICKET_LIMITS,
  GUEST_TICKET_DOC_ID_PREFIX,
  GUEST_TICKET_FORM,
  GUEST_TICKET_ID_REGEX,
  guestTicketDepositPrefix,
  guestTicketRecordProblem,
  hashGuestTicketPin,
  isSharedGuestTicketDatabase,
  isGuestTicketEntryShape,
  normalizeGuestTicketKey,
  parseGuestTicket,
  type GuestTicketAccess,
  type GuestTicketInfo,
  type GuestTicketMode,
  type GuestTicketPinKind,
  type GuestTicketRecord,
} from "./guestTickets";
import {
  DEFAULT_KNOCK_TICKET_MAX_USES,
} from "./guestTickets";
import {
  GUEST_ADMISSION_DOC_ID_PREFIX,
  GUEST_ADMISSION_FORM,
  GUEST_ADMISSION_ID_REGEX,
  GUEST_ADMISSION_REVOCATION_DOC_ID_PREFIX,
  GUEST_ADMISSION_REVOCATION_FORM,
  GUEST_ADMISSION_EXTENSION_DOC_ID_PREFIX,
  GUEST_ADMISSION_EXTENSION_FORM,
  guestAdmissionEnd,
  parseGuestAdmissionExtension,
  guestAdmissionMaxLifetime,
  guestAdmissionRecordProblem,
  isGuestChatEntryShape,
  parseGuestAdmission,
  parseGuestAdmissionRevocation,
  type GuestAdmissionAccess,
  type GuestAdmissionInfo,
  type GuestAdmissionRecord,
  type GuestAdmissionRight,
} from "./guestAdmissions";
import type { Argon2idParams } from "./crypto/argon2id";
import { Automerge } from "./automerge-adapter";
import type { StoreEntryMetadata } from "./types";
import { normalizePublicKeyPem } from "./userkeys/fingerprint";
import {
  DEVICE_CERT_DOC_ID_PREFIX,
  asDeviceCertificate,
  verifyDeviceCertificate,
  type DeviceCertificatePayload,
} from "./userkeys/deviceCertificate";
import { BaseMindooTenant } from "./BaseMindooTenant";
import { semanticNow } from "./utils/timeSource";
import { SingleFlight } from "./utils/singleFlight";
import { Logger, MindooLogger, getDefaultLogLevel } from "./logging";
import {
  extractSigningPublicKeys,
  extractEncryptionPublicKeys,
  extractWipeRequestedSigningKeys,
  extractKeyPairs,
  extractActiveKeyPairs,
  extractRevokedKeyPairs,
  extractDeviceSelfGrant,
  newestDeviceSelfGrant,
  applyKeyPairFields,
  mergeKeyPairs,
} from "./accesscontrol/grantKeys";
import {
  aclTrustedWitnessDocId,
  DEFAULT_DEPOSIT_MAX_RECIPIENTS,
  DEFAULT_INTERNAL_MAIL_LIMITS,
  validateDocIdPrefixes,
  type InternalMailLimits,
} from "./accesscontrol/types";
import {
  BUILTIN_PERSONAL_DEPOSIT_DOC_ID_PREFIXES,
  PERSONAL_DATABASE_PREFIX_REGEX,
  personalDatabaseOwner,
  INTERNAL_MAIL_DEPOSIT_PREFIXES,
  TEAM_MAILBOX_ID_REGEX,
  isTeamDatabasePrefix,
  recordFromCreateChangeBytes,
} from "./builtinDbInvariants";
import { KeyBagReconciler } from "./accesscontrol/keyBagReconciler";
import {
  DirectoryStateNode,
  grantForSigningKey,
  grantAtOrBefore,
  type UserGrantSnapshot,
  isAdminInNode,
  isSamePerson,
  signingKeysEqual,
} from "./accesscontrol/DirectoryStateNode";
import { DirectoryTimeTravelIndex, ProjectRevisionFn } from "./accesscontrol/DirectoryTimeTravelIndex";
import { projectDirectoryRevision } from "./accesscontrol/directoryProjection";
import { accessDigest, type AccessRevision } from "./accesscontrol/accessTimeline";
import {
  ACCESS_CONTROL_FORM,
  ACL_DEFAULT_POLICY_DOC_ID,
  AclRuleDoc,
  DefaultAccessPolicyDoc,
  DeviceWrappedVersions,
  KeyDistributionPushRecipient,
  KeyDistributionRequest,
  KeyDistributionView,
  KeyVersionRef,
  ACL_KEY_DISTRIBUTION_PREFIX,
  KEY_DISTRIBUTION_TYPE,
  PROTECTED_DISTRIBUTION_KEY_IDS,
  PSEUDO_TOKEN_ADMIN,
  PSEUDO_TOKEN_AUTHOR,
  PSEUDO_TOKEN_EVERYONE,
  RuleTargets,
  RuleType,
  WithFieldClause,
  LlmEndpointPolicy,
  LlmVoicePolicy,
  MediaGatewayPolicy,
  EventGatewayPolicy,
  aclRuleDocId,
  aclDbPolicyDocId,
  aclKeyDistributionDocId,
  effectivePolicy,
  ruleMatchesDbid,
  validateAccessPolicy,
  isValidMediaGatewayUrl,
  isValidEventGatewayUrl,
  isValidEventSiteUrl,
  isValidMediaServerUrl,
  validateAclRule,
  validateKeyDistribution,
  ACL_APP_DISTRIBUTION_PREFIX,
  APP_DISTRIBUTION_TYPE,
  AppDistributionRequest,
  AppDistributionView,
  AppDistributionReconcilePlan,
  aclAppDistributionDocId,
  validateAppDistribution,
  ACL_SYNC_SETUP_POLICY_PREFIX,
  SYNC_SETUP_POLICY_TYPE,
  SyncSetupPolicyMode,
  SyncSetupPolicyRequest,
  SyncSetupPolicyView,
  SyncSetupPolicyReconcilePlan,
  aclSyncSetupPolicyDocId,
  validateSyncSetupPolicy,
  ACL_DOC_HISTORY_PURGE_PREFIX,
  DOC_HISTORY_PURGE_TYPE,
  DocHistoryPurgeRequest,
  DocHistoryPurgeView,
  aclDocHistoryPurgeDocId,
  validateDocHistoryPurge,
} from "./accesscontrol/types";
import { IdentitySet, evaluateAccess, evaluateLlmUse, evaluateLlmVoice } from "./accesscontrol/evaluate";
import { AccessDecision, normalizeAclGroupName } from "./accesscontrol/types";
import { RSAEncryption } from "./crypto/RSAEncryption";
import { decryptEncryptedField, encryptEncryptedField } from "./crypto/encryptedFields";
import { ensureTenantSetupAdministrator } from "./tenantSetup";
import {
  ADMIN_KEY_TYPE,
  type AdminKeyInfo,
  type AdminKeySnapshot,
  aclAdminKeyDocIdForKey,
  adminDecisionTime,
  adminKeyStatusAt,
  isAdminKeySnapshotValidAt,
} from "./accesscontrol/adminKeys";

const DIRECTORY_SYNC_INTERVAL_MS = 5 * 60 * 1000;
const MAX_UNKNOWN_KEYS_TRACKED = 1000;
const MAX_USERNAME_HASHES_CACHED = 5000;

/** The rule types that decide about document entries (reads and database creation do not). */
const WRITE_VERDICT_OPS: ReadonlySet<RuleType> = new Set<RuleType>(["doc_create", "doc_change", "doc_delete", "doc_undelete"]);

/** De-duplicated union of two string lists, preserving first-seen order. */
function unionStrings(existing: string[], added: string[]): string[] {
  return Array.from(new Set([...existing, ...added]));
}

/** Makes the list `data[key]` equal to `next` by changing only the part that differs. */
function bringList(data: Record<string, unknown>, key: string, next: string[]): void {
  const list = data[key];
  if (!Array.isArray(list)) {
    data[key] = next;
    return;
  }
  let start = 0;
  while (start < list.length && start < next.length && list[start] === next[start]) start++;
  let end = 0;
  const shorter = Math.min(list.length, next.length) - start;
  while (end < shorter && list[list.length - 1 - end] === next[next.length - 1 - end]) end++;
  const removed = list.length - end - start;
  const added = next.slice(start, next.length - end);
  if (removed > 0 || added.length > 0) list.splice(start, removed, ...added);
}

/** The same for a map of flat maps. An entry that differs is written as a whole. */
function bringMap(data: Record<string, unknown>, key: string, next: Record<string, Record<string, string>>): void {
  const map = data[key] as Record<string, Record<string, string>> | null | undefined;
  if (!map || typeof map !== "object" || Array.isArray(map)) {
    data[key] = next;
    return;
  }
  for (const name of Object.keys(map)) {
    if (!(name in next)) delete map[name];
  }
  for (const [name, value] of Object.entries(next)) {
    const old = map[name];
    const same =
      !!old &&
      Object.keys(old).length === Object.keys(value).length &&
      Object.entries(value).every(([field, entry]) => old[field] === entry);
    if (!same) map[name] = value;
  }
}

/** The groups of one directory state (§8). */
type GroupsByName = DirectoryStateNode["groupsByName"];

/** One group document's contribution to its (normalized) group name. */
interface GroupDocEntry {
  normalizedName: string;
  membersHashes: string[];
  membersEncrypted: string[];
  /** Team mailbox id (`team_mailbox_id`), when the group is a team mailbox. */
  teamMailboxId?: string;
  deleted: boolean;
  seenOrder: number;
}

/** One device certificate as read from `userdirectory` (docs/userkeys.md §9.6). */
interface DeviceCertRecord {
  cert: DeviceCertificatePayload;
  docId: string;
  createMeta: StoreEntryMetadata;
  deleteMetas: StoreEntryMetadata[];
}

/**
 * Grant documents by `username_hash`, maintained by the unified cache pass.
 * Keeps ids only, never documents, so its size is independent of the
 * document cache.
 */
class GrantDocumentIndex {
  private readonly idsByHash = new Map<string, Set<string>>();
  /** id -> hash and position in modification order (grows on every re-seen change). */
  private readonly entries = new Map<string, { hash: string; order: number }>();
  private nextOrder = 0;

  /** Latest state of a document: its `username_hash` if it is a grant, else undefined. */
  record(docId: string, usernameHash: unknown): void {
    const previous = this.entries.get(docId);
    if (previous) {
      this.entries.delete(docId);
      const ids = this.idsByHash.get(previous.hash);
      ids?.delete(docId);
      if (ids && ids.size === 0) this.idsByHash.delete(previous.hash);
    }
    if (typeof usernameHash !== "string") return;
    this.entries.set(docId, { hash: usernameHash, order: this.nextOrder++ });
    let ids = this.idsByHash.get(usernameHash);
    if (!ids) {
      ids = new Set();
      this.idsByHash.set(usernameHash, ids);
    }
    ids.add(docId);
  }

  /** Ids of the grants carrying any of `hashes`, oldest change first. */
  docIdsFor(hashes: Iterable<string>): string[] {
    const ids: string[] = [];
    for (const hash of hashes) {
      for (const id of this.idsByHash.get(hash) ?? []) ids.push(id);
    }
    return ids.sort((a, b) => this.entries.get(a)!.order - this.entries.get(b)!.order);
  }
}

export class BaseMindooTenantDirectory implements MindooTenantDirectory, KeyBagReconciler {
  private tenant: BaseMindooTenant;
  private directoryDB: MindooDB | null = null;
  
  // Cache for trusted public keys: key -> isActive (true = granted, false = revoked)
  // This cache is updated incrementally as changes are processed
  // Note: No recursion guard needed because directory DB is admin-only,
  // so loading entries doesn't trigger validatePublicSigningKey recursively
  private trustedKeysCache: Map<string, boolean> = new Map();
  // Mapping from grant document ID to the signing public keys it currently
  // grants. Revocation is expressed by removing keys from a grant document
  // (docs/accesscontrol.md §6.5), so the set of trusted keys is recomputed as
  // the union of all grant documents' current key arrays after each cache pass.
  private grantDocIdToSigningKeys: Map<string, string[]> = new Map();
  // Index of grant documents: `username_hash` -> ids of the (non-deleted,
  // readable) grant documents carrying it, plus each id's position in
  // modification order. findGrantAccessDocuments loads only the documents
  // it returns instead of re-scanning the whole directory: the token check
  // runs it on every sync request, and with more grants than the document
  // cache holds the scan rebuilt every grant from its changes each time.
  private grantIndex: GrantDocumentIndex = new GrantDocumentIndex();
  // Best-effort reverse lookup cache for public signing key -> user details.
  // Entries remain available even after revocation so historical UIs can still show identity labels.
  private userLookupCache: Map<string, DirectoryUserLookup> = new Map();
  // Every person with a grant document by `username_hash`, also when none of
  // their devices is active any more. What they wrote before is still judged
  // under their name, and a device that is set up later never saw their keys.
  private personLookupCache: Map<string, DirectoryUserLookup> = new Map();
  // Device certificates read from `userdirectory` (docs/userkeys.md §9.6),
  // keyed by the certified device's normalized signing key.
  private deviceCertIndex: {
    stamp: string | null;
    at: number;
    byKey: Map<string, DeviceCertRecord[]>;
  } | null = null;
  private buildingDeviceCertIndex: Promise<Map<string, DeviceCertRecord[]>> | null = null;
  // Delegation records (`pbox_`) read from `userdirectory`, by owner grant id
  // (docs/accesscontrol.md §6.11, "Delegation").
  private personalSharesIndex: {
    stamp: string | null;
    at: number;
    byGrant: Map<string, PersonalSharesRecord>;
  } | null = null;
  private buildingPersonalSharesIndex: Promise<Map<string, PersonalSharesRecord>> | null = null;
  // Guest tickets (`ptkt_`) read from `userdirectory`, by normalized ticket
  // signing key and by ticket id (docs/accesscontrol.md §6.14).
  private guestTicketIndex: {
    stamp: string | null;
    at: number;
    byKey: Map<string, GuestTicketInfo>;
    byId: Map<string, GuestTicketInfo>;
  } | null = null;
  private buildingGuestTicketIndex: Promise<{ byKey: Map<string, GuestTicketInfo>; byId: Map<string, GuestTicketInfo> }> | null = null;
  // Guest admissions (`pgst_`) and their revocations (`pgrv_`), §6.15.
  private guestAdmissionIndex: {
    stamp: string | null;
    at: number;
    byKey: Map<string, GuestAdmissionInfo>;
    byId: Map<string, GuestAdmissionInfo>;
  } | null = null;
  private buildingGuestAdmissionIndex: Promise<{ byKey: Map<string, GuestAdmissionInfo>; byId: Map<string, GuestAdmissionInfo> }> | null = null;
  // Remote-wipe directive index (docs/accesscontrol.md §6.5): signing public key
  // targeted for wipe -> id of the admin-signed grant document carrying the
  // directive. Self-contained key values survive key removal, so this stays
  // populated even after the user is revoked by key-array removal.
  private wipeKeyToGrantDocId: Map<string, string> = new Map();

  // Cache for settings documents
  private tenantSettingsCache: MindooDoc | null = null;
  private dbSettingsCache: Map<string, MindooDoc> = new Map();

  // Cache for groups: key -> merged group data (key: lowercase groupName)
  // We store merged data separately to avoid mutating MindooDoc objects.
  private groupsCache: Map<string, { docId: string; members_hashes: string[]; members_encrypted: string[]; team_mailbox_id?: string }> = new Map();
  // Every group document seen, by doc id. Several documents can carry the same
  // group name (offline creation on two devices); groupsCache is their merge,
  // recomputed per name from this map so an incremental pass that sees only
  // one of them does not drop the others' members.
  private groupDocsById: Map<string, GroupDocEntry> = new Map();
  // Monotonic counter giving group documents their "latest seen" order.
  private groupDocSeenCounter = 0;

  // Cache for key-distribution documents (acl_keydistribution_<keyId>), keyed by
  // keyId. Folded incrementally in updateUnifiedCache (singleton per keyId,
  // last-seen-wins; a deleted doc removes its entry). Powers the revoked-key
  // resolver (server pull/push blacklist) and the KeyBag reconcile without
  // re-scanning directory docs each call (docs/accesscontrol.md §13).
  private keyDistributionCache: Map<
    string,
    {
      keyVersions: KeyVersionRef[];
      pullfrom_users_hashes: string[];
      pushto_users_hashes: string[];
      pushto_users_keys: Record<string, DeviceWrappedVersions>;
    }
  > = new Map();

  // Cache for app-distribution documents (acl_appdistribution_<appId>), keyed by
  // appId. Folded incrementally in updateUnifiedCache (singleton per appId,
  // last-seen-wins; a deleted doc removes its entry). Holds only the
  // server-readable recipient hash lists so the per-user reconcile can compute
  // membership (have / notHave) without re-scanning directory docs; the
  // encrypted payload (version / appData) is read from the doc when needed
  // (docs/accesscontrol.md §13).
  private appDistributionCache: Map<
    string,
    {
      pushto_users_hashes: string[];
      pushto_groups_hashes: string[];
      pullfrom_users_hashes: string[];
      pullfrom_groups_hashes: string[];
    }
  > = new Map();

  // Incremental cache of sync-setup-policy recipient hash lists + enforcement
  // mode, maintained by updateUnifiedCache (mirrors appDistributionCache). The
  // encrypted database id list is read from the doc when the per-user reconcile
  // runs (getSyncSetupForCurrentUser → listSyncSetupPolicies).
  private syncSetupPolicyCache: Map<
    string,
    {
      mode: SyncSetupPolicyMode;
      pushto_users_hashes: string[];
      pushto_groups_hashes: string[];
      pullfrom_users_hashes: string[];
      pullfrom_groups_hashes: string[];
    }
  > = new Map();

  // Time-travel access-control state (docs/accesscontrol.md §8). Built from the
  // revision-grain changefeed (`iterateChangeRevisionsSince`) so every directory
  // revision becomes its own chain node, stamped by trusted time. Persisted to
  // disk as a compact delta log via the tenant CacheManager. Decoupled from the
  // legacy doc-grain caches above, which remain the source of truth for the
  // existing "now" public methods.
  private timeTravel: DirectoryTimeTravelIndex | null = null;
  // Last in-memory changefeed cursor the time-travel chain was built against,
  // used to skip the (potentially expensive) feed rebuild when the directory
  // has not changed since the previous build.
  private lastTimeTravelChangeSeq: number | null = null;

  // Unified cache cursor for all document types
  private unifiedCacheLastCursor: ProcessChangesCursor | null = null;
  // Directory index `changeSeq` the last completed updateUnifiedCache pass
  // covered. Compared against the live index instead of the cursor, because
  // the cursor can lag behind entries that iterateChangesSince skips.
  private unifiedCacheIndexChangeSeq: number | null = null;
  private readonly unifiedCachePass = new SingleFlight(() => this.runUnifiedCachePass());
  private readonly timeTravelPass = new SingleFlight(() => this.runTimeTravelPass());
  // Set when the feed changed stored revisions; cleared only once the chain
  // was rebuilt from them, so a pass that fails in between is redone.
  private timeTravelNeedsRebuild = false;
  // Set by invalidateUnifiedCache; the next pass starts from scratch. A flag
  // rather than resetting the cursor directly, which a running pass would
  // overwrite with its own progress.
  private unifiedCacheResetRequested = false;
  // Last store poll (syncStoreChanges) for trust validation. Polling only
  // discovers entries this process has not seen yet; entries already in the
  // directory index are applied via the changeSeq check, independent of time.
  private lastDirectorySyncTimestamp = 0;
  // Unknown signing keys -> time their cache miss last polled the store. Keeps
  // repeated lookups of a key that is not granted from polling the store (and,
  // for remote stores, the server) on every call.
  private unknownKeyPolledAt = new Map<string, number>();
  // Cached storage-format floor (`requireMetadataSignatureSince`), keyed by the
  // directory changefeed `changeSeq` it was resolved at, with re-entrancy guard;
  // see getRequireMetadataSignatureSince.
  private metadataSignatureCutoffCache: number | undefined = undefined;
  private metadataSignatureCutoffResolved = false;
  private metadataSignatureCutoffChangeSeq: number | null = null;
  private resolvingMetadataSignatureCutoff = false;
  // True while runTimeTravelPass builds the directory-state chain. Verifying a
  // legacy (v1) entry during the pass asks for the storage-format floor, which
  // reads the head; waiting for the head there would wait for the pass itself.
  private timeTravelPassRunning = false;
  /** Results of {@link usernameHashCandidates}, which only depend on the name and the tenant. */
  private usernameHashCandidatesCache = new Map<string, string[]>();
  private logger: Logger;

  constructor(tenant: BaseMindooTenant, logger?: Logger) {
    this.tenant = tenant;
    // Create logger if not provided (for backward compatibility)
    this.logger =
      logger ||
      new MindooLogger(getDefaultLogLevel(), "BaseMindooTenantDirectory", true);
  }


  async getDirectoryDB(): Promise<MindooDB> {
    if (!this.directoryDB) {
      // Open directory DB with admin-only flag (also enforced at tenant level)
      this.directoryDB = await this.tenant.openDB("directory", { adminOnlyDb: true });
      
      // Defensive check: verify the DB was opened with admin-only mode
      // This is a security invariant that must always hold
      if (!this.directoryDB.isAdminOnlyDb()) {
        throw new Error("Directory database must be opened with adminOnlyDb=true for security");
      }

      // SDK-driven key-distribution reconcile on directory bring-up
      // (docs/accesscontrol.md §13). Fire-and-forget and single-flight so it
      // never blocks the first directory access. This is the cold-start /
      // backup-restore safety net: KeyBag.load() is silent (no onChanges, no
      // cursor bump), so a restored older bag that still holds revoked keys
      // would otherwise go un-reconciled until the next network sync. Runs only
      // once per directory object (the creation branch); the driver's own
      // getDirectoryDB calls reuse the now-set instance and do not re-trigger.
      this.tenant.trackBackgroundTask(this.tenant.reconcileKeyDistributionsForCurrentUserSafe());
    }
    return this.directoryDB;
  }

  async registerUsers(
    users: Array<{
      userId: PublicUserId;
      userDetails?: DirectoryUserDetails;
      label?: string;
      options?: { distributeKeyIds?: string[] };
    }>,
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void> {
    await this.tenant.withDecryptedKeyReuse(async () => {
      for (const user of users) {
        await this.registerUserWithKeyReuse(
          user.userId,
          administrationPrivateKey,
          administrationPrivateKeyPassword,
          user.userDetails,
          user.label,
          user.options,
        );
      }
    });
  }

  async registerUser(
    userId: PublicUserId,
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
    userDetails?: DirectoryUserDetails,
    label?: string,
    options?: { distributeKeyIds?: string[] },
  ): Promise<void> {
    // One registration signs several directory changes and key distributions
    // with the administration key; decrypt it once instead of for each.
    await this.tenant.withDecryptedKeyReuse(() =>
      this.registerUserWithKeyReuse(
        userId,
        administrationPrivateKey,
        administrationPrivateKeyPassword,
        userDetails,
        label,
        options,
      ),
    );
  }

  private async registerUserWithKeyReuse(
    userId: PublicUserId,
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
    userDetails?: DirectoryUserDetails,
    label?: string,
    options?: { distributeKeyIds?: string[] },
  ): Promise<void> {
    this.logger.info(`Registering user: ${userId.username}`);

    // Check if user with same username (case-insensitive) already has ACTIVE
    // access. A grant whose keys were removed (revocation, §6.5) is ignored
    // here so the user can be re-registered after being revoked.
    //
    // When an active grant already exists with different keys, append the new
    // device key pair (§6.5 multi-device / join-request for a second device)
    // instead of rejecting — one grant document holds all of a user's devices.
    const existingDocs = await this.findGrantAccessDocuments(userId.username);
    if (existingDocs.length > 0) {
      await this.dropWipeForAdmittedDevice(userId, administrationPrivateKey, administrationPrivateKeyPassword);
    }
    const activeDocs = existingDocs.filter(
      (doc) => extractSigningPublicKeys(doc.getData()).length > 0,
    );
    if (activeDocs.length > 0) {
      // Check if the keys match the existing active registration
      const existingDoc = activeDocs[activeDocs.length - 1]; // Use most recent
      const existingData = existingDoc.getData();
      
      const keysMatch = 
        extractSigningPublicKeys(existingData).includes(userId.userSigningPublicKey) &&
        extractEncryptionPublicKeys(existingData).includes(userId.userEncryptionPublicKey);
      
      if (keysMatch) {
        // Same user with same keys - skip re-registration and re-wrap
        this.logger.debug(`User ${userId.username} already registered with same keys, skipping`);
        return;
      }

      // Same username, new device keys → append to the existing grant (§6.5).
      this.logger.info(
        `User ${userId.username} already registered; appending new device key pair`,
      );
      const trimmedLabel = typeof label === "string" ? label.trim() : "";
      const newPair: GrantKeyPair = {
        signingPublicKey: userId.userSigningPublicKey,
        encryptionPublicKey: userId.userEncryptionPublicKey,
        addedAt: semanticNow(),
      };
      if (trimmedLabel.length > 0) newPair.label = trimmedLabel;
      await this.addUserKeys(
        userId.username,
        [newPair],
        administrationPrivateKey,
        administrationPrivateKeyPassword,
        options?.distributeKeyIds,
      );
      return;
    }

    // Cast to BaseMindooTenant to access protected methods
    const baseTenant = this.tenant as BaseMindooTenant;

    // Create SigningKeyPair for the administration key
    const adminSigningKeyPair: SigningKeyPair = await this.adminKeyPair(administrationPrivateKey, administrationPrivateKeyPassword);

    // Compute username hash (salted v2 for new documents) and encrypted user
    // details before creating the document.
    const usernameHash = await this.hashUsernameForWrite(userId.username);
    const userDetailsEncrypted = await this.encryptUserDetailsForTenant(
      this.buildUserDetailsPayload(userId.username, userDetails),
    );
    // Precompute the identity-hash bundle from the cleartext name (the only
    // place it exists) so the server can match wildcard/group read rules in
    // hash space without the cleartext (docs/accesscontrol.md §6.5). The bundle
    // is the v1+v2 hashes of every DN-hierarchy variant: e.g. for
    // "CN=Karsten Lehmann/OU=CEO/OU=Management/O=Mindoo" the variants are the
    // exact name plus the wildcards
    //   "*/OU=CEO/OU=Management/O=Mindoo",
    //   "*/OU=Management/O=Mindoo",
    //   "*/O=Mindoo", and
    //   "*"
    // so a read rule like "*/O=Mindoo" matches this user purely in hash space.
    const identityHashes = await this.computeIdentityHashes(userId.username);

    // Add user to directory database
    this.logger.debug(`Creating document for user registration`);
    const directoryDB = await this.getDirectoryDB();
    // Create document with admin signing key so the initial entry is trusted
    // Use PUBLIC_INFOS_KEY_ID so servers can validate users without full tenant access
    const newDoc = await directoryDB.createDocumentWithSigningKey(
      adminSigningKeyPair,
      administrationPrivateKeyPassword,
      PUBLIC_INFOS_KEY_ID
    );
    this.logger.debug(`Document created: ${newDoc.getId()}`);
    
    try {
      // Set the document data fields with the admin key at entry level
      await directoryDB.changeDoc(newDoc, async (doc: MindooDoc) => {
        const data = doc.getData();
        data.form = "useroperation";
        data.type = "grantaccess";
        data.username_hash = usernameHash;
        data.username_hash_v = BaseMindooTenantDirectory.USERNAME_HASH_VERSION;
        data.user_details_encrypted = userDetailsEncrypted;
        // Follow the `_encrypted` / `_encrypted_key` convention so view formulas
        // (v.decryptJson) can resolve the key id without hardcoding "default".
        data.user_details_encrypted_key = DEFAULT_TENANT_KEY_ID;
        // $publicinfos-readable identity-hash bundle (§6.5): the grant doc is
        // encrypted under PUBLIC_INFOS_KEY_ID, so these plain fields are
        // server-readable without the default tenant key.
        data.identity_hashes = identityHashes;
        data.identity_hashes_v = BaseMindooTenantDirectory.IDENTITY_VARIANTS_VERSION;
        // New grants write the canonical `userKeyPairs` form (§6.5), pairing
        // the device's signing+encryption keys with an optional label, while
        // applyKeyPairFields mirrors the legacy array/scalar fields so older
        // clients keep working. The admin can later add more devices or relabel.
        const trimmedLabel = typeof label === "string" ? label.trim() : "";
        const initialPair: GrantKeyPair = {
          signingPublicKey: userId.userSigningPublicKey,
          encryptionPublicKey: userId.userEncryptionPublicKey,
          addedAt: semanticNow(),
        };
        if (trimmedLabel.length > 0) initialPair.label = trimmedLabel;
        applyKeyPairFields(data, [initialPair]);
      }, {
        signingKeyPair: adminSigningKeyPair,
        signingKeyPassword: administrationPrivateKeyPassword,
      });
    } catch (error) {
      this.logger.error(`ERROR in changeDoc:`, error);
      throw error;
    }
    
    this.logger.info(`Registered user: ${userId.username}`);

    // Push selected keys (default: tenant default) via key distribution so the
    // joining device can bootstrap without a join-response URI once the
    // server delivers `$publicinfos` (docs/accesscontrol.md §13).
    const distributeKeyIds = options?.distributeKeyIds ?? [DEFAULT_TENANT_KEY_ID];
    await this.autoDistributeKeysToUser(
      userId.username,
      distributeKeyIds,
      administrationPrivateKey,
      administrationPrivateKeyPassword,
    );
  }

  /**
   * Whoever lets a device in again does not want it wiped any more (§6.5). The
   * directive of an earlier removal stays on the person's old grant and would
   * delete the tenant right after the device joined. Called before the device
   * gets its grant: a sync in between must not show it the grant together with
   * the directive.
   */
  private async dropWipeForAdmittedDevice(
    device: PublicUserId,
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void> {
    const isDevice = (key: string) => signingKeysEqual(key, device.userSigningPublicKey);
    await this.editGrantArrays(
      device.username,
      administrationPrivateKey,
      administrationPrivateKeyPassword,
      (data) => {
        data.wipeRequestedForSigningKeys = extractWipeRequestedSigningKeys(data).filter((k) => !isDevice(k));
      },
      (data) => extractWipeRequestedSigningKeys(data).some(isDevice),
    );
  }

  /**
   * Whether a device other than `signingPublicKey` can still act for the person:
   * an active one on a grant, or one the person certified (userkeys.md §9.6).
   */
  async hasOtherActiveDevice(username: string, signingPublicKey: string): Promise<boolean> {
    const isOther = (key: string) => !signingKeysEqual(key, signingPublicKey);
    for (const grant of await this.findGrantAccessDocuments(username)) {
      const data = grant.getData();
      if (extractSigningPublicKeys(data).some(isOther)) return true;
      if (typeof data.username_hash !== "string") continue;
      const certified = await this.listCertifiedDevices(data.username_hash);
      if (certified.some((c) => isOther(c.deviceSigningPublicKey))) return true;
    }
    return false;
  }

  /**
   * Merge `username` into `acl_keydistribution_<keyId>` for each distributable
   * key id (wraps to the person's published User-Key). Skips protected ids and
   * keys the caller's KeyBag does not hold. Used after grant so
   * discover-bootstrap can import `default` without a join-response URI.
   */
  async autoDistributeKeysToUser(
    username: string,
    keyIds: string[],
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
    publicKeyOverride?: string,
  ): Promise<void> {
    const filtered = [
      ...new Set(
        keyIds
          .map((id) => (typeof id === "string" ? id.trim() : ""))
          .filter((id) => id.length > 0 && !PROTECTED_DISTRIBUTION_KEY_IDS.includes(id)),
      ),
    ];
    if (filtered.length === 0) return;

    const preparedBy = (await this.adminKeyPair(administrationPrivateKey, administrationPrivateKeyPassword)).publicKey;

    for (const keyId of filtered) {
      const keyVersions = await this.getKeyVersionManifest(keyId);
      if (keyVersions.length === 0) {
        this.logger.debug(
          `autoDistributeKeysToUser: skipping "${keyId}" — caller KeyBag does not hold it`,
        );
        continue;
      }

      const existing = (await this.listKeyDistributions()).find((v) => v.keyId === keyId);
      if (existing && (await this.hasEveryKeyVersion(existing, username, keyVersions, publicKeyOverride))) {
        // Approving the same request again must not grow the directory.
        this.logger.debug(`autoDistributeKeysToUser: "${username}" already gets every version of "${keyId}"`);
        continue;
      }
      if (
        existing &&
        ((!existing.pushtoUsernames && existing.pushto_users_hashes.length > 0) ||
          (!existing.pullfromUsernames && existing.pullfrom_users_hashes.length > 0))
      ) {
        // A distribution is rewritten whole: everybody who is not known by name would lose the key.
        this.logger.warn(
          `autoDistributeKeysToUser: skipping "${keyId}" — the names in its distribution cannot be read`,
        );
        continue;
      }
      const pushtoNames = new Set<string>(
        (existing?.pushtoUsernames ?? [])
          .map((u) => u.trim())
          .filter((u) => u.length > 0),
      );
      pushtoNames.add(username.trim());

      const usernameLower = username.trim().toLowerCase();
      const pullfromNames = (existing?.pullfromUsernames ?? [])
        .map((u) => u.trim())
        .filter((u) => u.length > 0 && u.toLowerCase() !== usernameLower);

      const pushto: KeyDistributionPushRecipient[] = [];
      let mergedIn = false;
      for (const pushtoUsername of pushtoNames) {
        const isNew = pushtoUsername.trim() === username.trim();
        if (!isNew && !(await this.getUserPublicKeys(pushtoUsername))) {
          // A removed or fully revoked person keeps their published User-Key, but no
          // device of theirs may open the key any more, and publishing refuses them.
          this.logger.info(
            `autoDistributeKeysToUser: "${pushtoUsername}" has no active device; leaving them out of "${keyId}"`,
          );
          continue;
        }
        const override = isNew ? publicKeyOverride : undefined;
        const wrapped =
          (!isNew && existing && (await this.knownWrap(existing, pushtoUsername, keyVersions))) ||
          (await this.wrapKeyForUser(keyId, pushtoUsername, override));
        if (wrapped) {
          pushto.push(wrapped);
          if (isNew) mergedIn = true;
          continue;
        }
        if (isNew) continue;
        // A distribution is rewritten whole, so a recipient left out here loses the
        // key. One whose User-Key this replica cannot see (not published yet, or not
        // pulled here yet) still has active devices: wrap to those, as the admin
        // dialog does, instead of dropping the person silently.
        const perDevice = await this.wrapKeyForUserDevices(keyId, pushtoUsername).catch((error) => {
          this.logger.warn(`autoDistributeKeysToUser: cannot re-wrap "${keyId}" for "${pushtoUsername}": ${error}`);
          return null;
        });
        if (perDevice && Object.keys(perDevice.devices).length > 0) {
          pushto.push(perDevice);
          continue;
        }
        this.logger.warn(
          `autoDistributeKeysToUser: "${pushtoUsername}" has neither a visible User-Key nor a device to wrap to; ` +
            `leaving them out of "${keyId}"`,
        );
      }
      if (!mergedIn || pushto.length === 0) {
        this.logger.warn(
          `autoDistributeKeysToUser: skipping "${keyId}" — no published User-Key wrap yet for "${username}"`,
        );
        continue;
      }
      const pullfrom: Array<{ username: string; username_hash: string }> = [];
      for (const pullUsername of pullfromNames) {
        pullfrom.push({
          username: pullUsername,
          username_hash: await this.hashUsernameForWrite(pullUsername),
        });
      }

      const title =
        (typeof existing?.title === "string" && existing.title.trim()) || keyId;
      const comment =
        typeof existing?.comment === "string" && existing.comment.trim()
          ? existing.comment.trim()
          : undefined;

      await this.publishKeyDistribution(
        {
          v: 1,
          keyId,
          keyVersions,
          title,
          ...(comment ? { comment } : {}),
          preparedByPublicKey: preparedBy,
          pushto,
          pullfrom,
        },
        administrationPrivateKey,
        administrationPrivateKeyPassword,
      );
      this.logger.info(`autoDistributeKeysToUser: merged "${username}" into distribution for "${keyId}"`);
    }
  }

  /**
   * What `view` already holds for the current User-Key of `username`, if it is
   * exactly the versions in `keyVersions`. Encrypting again would rewrite the
   * entry of every recipient each time somebody is added.
   */
  private async knownWrap(
    view: KeyDistributionView,
    username: string,
    keyVersions: KeyVersionRef[],
  ): Promise<KeyDistributionPushRecipient | null> {
    const published = await (this.tenant as BaseMindooTenant).getUserKeyManager().publishedUserKeyFor(username);
    if (!published) return null;
    const hash = await this.hashUsernameForWrite(username);
    const wraps = view.pushto_users_keys[`${hash}|${published.fingerprint}`];
    if (!wraps || Object.keys(wraps).length !== keyVersions.length) return null;
    if (!keyVersions.every((version) => !!wraps[version.fingerprint])) return null;
    return { username, username_hash: hash, devices: { [published.fingerprint]: { ...wraps } } };
  }

  /**
   * Whether `view` already pushes every version in `keyVersions` to `username`,
   * wrapped for their current User-Key (`publicKey`, or else the published one).
   */
  private async hasEveryKeyVersion(
    view: KeyDistributionView,
    username: string,
    keyVersions: KeyVersionRef[],
    publicKey?: string,
  ): Promise<boolean> {
    const userKey =
      publicKey ??
      (await (this.tenant as BaseMindooTenant).getUserKeyManager().publishedUserKeyFor(username))?.publicKey;
    if (!userKey) return false;
    const fingerprint = await this.encryptionKeyFingerprint(userKey);
    const hash = (await this.usernameHashCandidates(username)).find((h) => view.pushto_users_hashes.includes(h));
    const wraps = hash ? view.pushto_users_keys[`${hash}|${fingerprint}`] : undefined;
    return !!wraps && keyVersions.every((version) => !!wraps[version.fingerprint]);
  }

  /**
   * Key ids that already list `username` in pushto (plus `default`), so a newly
   * added device gets re-wrapped material. Protected ids are excluded.
   */
  private async keyIdsNeedingDeviceWrap(username: string): Promise<string[]> {
    const lower = username.trim().toLowerCase();
    const ids = new Set<string>([DEFAULT_TENANT_KEY_ID]);
    for (const view of await this.listKeyDistributions()) {
      if (view.pushtoUsernames?.some((u) => u.trim().toLowerCase() === lower)) {
        ids.add(view.keyId);
      }
    }
    return [...ids].filter((id) => !PROTECTED_DISTRIBUTION_KEY_IDS.includes(id));
  }

  async findGrantAccessDocuments(username: string): Promise<MindooDoc[]> {
    this.logger.debug(`Finding grant access documents for username: ${username}`);
    
    // Sync changes to make sure everything is processed
    const directoryDB = await this.getDirectoryDB();
    await directoryDB.syncStoreChanges();
    
    // Update unified cache to ensure we have latest data
    await this.updateUnifiedCache();
    
    // Compute the candidate hashes to search for. We match against BOTH the
    // legacy (v1, unsalted) and salted (v2) forms so that documents written
    // under either scheme are found (docs/accesscontrol.md §6.5).
    const targetHashes = new Set(await this.usernameHashCandidates(username));
    // Callers may pass an already-hashed `username_hash` rather than a cleartext
    // name — e.g. when validateToken resolves the principal from a device key via
    // getUserBySigningPublicKey, whose `username` is the hash when the cleartext
    // is not recoverable on this server. Match it directly too so a key-resolved
    // identity round-trips: a cleartext name never collides with a 64-char hex
    // hash, so this is safe (docs/accesscontrol.md §6.5).
    targetHashes.add(username);
    
    const matchingDocs: MindooDoc[] = [];

    // The unified cache pass above indexed the grant documents by
    // username_hash; only the matches are loaded, oldest first as the former
    // full scan returned them.
    // No signature verification needed - DB already enforces admin-only.
    // Revocation no longer uses a separate document: it removes keys from the
    // grant document in place (docs/accesscontrol.md §6.5). A fully-revoked user
    // therefore still has a grant document here, but with empty key arrays.
    // Callers that need "active access" should inspect the key arrays (see
    // {@link isUserRevoked} / {@link getUserPublicKeys}).
    for (const docId of this.grantIndex.docIdsFor(targetHashes)) {
      try {
        matchingDocs.push(await directoryDB.getDocument(docId));
        this.logger.debug(`Found grant access document for username: ${username}`);
      } catch (error) {
        // Deleted since the cache pass: no longer a grant, as for the scan.
        if (!(error instanceof DocumentDeletedError) && !(error instanceof DocumentNotFoundError)) {
          throw error;
        }
      }
    }

    this.logger.debug(`Found ${matchingDocs.length} grant access document(s) for username: ${username}`);
    return matchingDocs;
  }

  /**
   * Revoke a user's access by removing their keys from the grant document
   * (docs/accesscontrol.md §6.5). This replaces the legacy `revokeaccess`
   * document model entirely: revocation is now an in-place edit of the grant
   * document's `userSigningPublicKeys` / `userEncryptionPublicKeys` arrays.
   *
   * By default (no `options.signingKeys`) the user is fully revoked: every
   * signing AND encryption key is removed, so the grant document remains but
   * carries no keys. To revoke a single device/key, pass the specific
   * `signingKeys` (and optionally matching `encryptionKeys`) to remove.
   *
   * When `options.requestDataWipe` is true, the removed signing keys are also
   * flagged for a remote device wipe (§6.5) before removal, so the targeted
   * devices delete their local tenant on next sync. The wipe directive is
   * stored self-contained on the grant document and survives key removal.
   *
   * BREAKING CHANGE: the previous signature took a positional `requestDataWipe`
   * boolean; it now takes an options object so specific keys can be targeted.
   *
   * @param username The user to revoke (format: "CN=<username>/O=<tenantId>").
   * @param options.signingKeys Specific signing keys to remove; omit/empty to
   *   remove all of the user's keys (full revocation).
   * @param options.encryptionKeys Specific encryption keys to remove. Ignored
   *   for a full revocation (all encryption keys are removed in that case).
   * @param options.requestDataWipe Also request a remote wipe of the removed
   *   signing keys' devices.
   */
  async revokeUser(
    username: string,
    options: {
      signingKeys?: string[];
      encryptionKeys?: string[];
      requestDataWipe?: boolean;
    },
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string
  ): Promise<void> {
    this.logger.info(`Revoking user: ${username}`);

    const grantAccessDocs = await this.findGrantAccessDocuments(username);
    if (grantAccessDocs.length === 0) {
      this.logger.debug(`No grant access documents found for ${username}, exiting revocation`);
      return;
    }

    const fullRevoke = !options.signingKeys || options.signingKeys.length === 0;

    // Determine which signing/encryption keys to strip from the grant. A full
    // revocation removes every key currently present across the user's grant
    // documents; a targeted revocation removes only the supplied keys.
    let signingToRemove: string[];
    let encryptionToRemove: string[];
    if (fullRevoke) {
      const allSigning = new Set<string>();
      const allEncryption = new Set<string>();
      for (const grant of grantAccessDocs) {
        const data = grant.getData();
        for (const key of extractSigningPublicKeys(data)) allSigning.add(key);
        for (const key of extractEncryptionPublicKeys(data)) allEncryption.add(key);
      }
      signingToRemove = Array.from(allSigning);
      encryptionToRemove = Array.from(allEncryption);
    } else {
      signingToRemove = options.signingKeys ?? [];
      encryptionToRemove = options.encryptionKeys ?? [];
    }

    // Flag the removed devices for remote wipe BEFORE removing the keys, so the
    // self-contained wipe directive is recorded on the grant document (§6.5).
    if (options.requestDataWipe && signingToRemove.length > 0) {
      await this.requestDeviceWipe(
        username,
        signingToRemove,
        administrationPrivateKey,
        administrationPrivateKeyPassword,
      );
    }

    await this.removeUserKeys(
      username,
      signingToRemove,
      encryptionToRemove,
      administrationPrivateKey,
      administrationPrivateKeyPassword,
    );

    // removeUserKeys already refreshes the unified cache; refresh once more to
    // be explicit so subsequent validatePublicSigningKey calls observe the
    // revocation without waiting for the next sync interval.
    await this.updateUnifiedCache();

    this.logger.info(
      fullRevoke
        ? `Revoked user: ${username} (removed all keys from ${grantAccessDocs.length} grant document(s))`
        : `Revoked ${signingToRemove.length} signing key(s) for user: ${username}`,
    );
  }

  async validatePublicSigningKey(
    publicKey: string,
    opts?: { forceRefresh?: boolean },
  ): Promise<boolean> {
    this.logger.debug(`Validating public signing key`);
    
    // Cast to BaseMindooTenant to access protected methods
    const baseTenant = this.tenant as BaseMindooTenant;
    
    // Get administration public key - this is always trusted as the root of trust
    const administrationPublicKey = baseTenant.getAdministrationPublicKey();
    
    // The administration key is always trusted - it's the root of trust for the tenant
    if (publicKey === administrationPublicKey) {
      this.logger.debug(`Public key is administration key, trusted`);
      return true;
    }

    // Check additional trusted keys (e.g. server-to-server sync identities)
    // These are configured out-of-band and checked before the directory DB
    const additionalTrustedKeys = baseTenant.getAdditionalTrustedKeys();
    if (additionalTrustedKeys) {
      const additionalResult = additionalTrustedKeys.get(publicKey);
      if (additionalResult !== undefined) {
        this.logger.debug(`Public key validation result (from additionalTrustedKeys): ${additionalResult}`);
        return additionalResult;
      }
    }
    
    // A delegated admin key (docs/accesscontrol.md §6.13) holds no grant; it is
    // trusted while its admin window covers now. Checked before the poll below:
    // the admin-key resolver reads the store directly, while the poll may wait
    // for a directory cache pass that is itself verifying this key's entries.
    if (this.trustedKeysCache.get(publicKey) !== true) {
      if (await this.isAdminKeyNow(publicKey)) {
        this.logger.debug(`Public key is an active delegated admin key, trusted`);
        return true;
      }
      // An ended delegated admin key holds no grant either: nothing to poll for.
      if (await (this.tenant as BaseMindooTenant).isKnownDelegatedAdminKey(publicKey)) {
        this.logger.debug(`Public key is a delegated admin key outside its window, not trusted now`);
        return false;
      }
    }

    // Store poll: discovers entries this process has not seen yet, so it is
    // throttled to once per interval — unless the caller forces it (audit #4):
    // the server push path must observe a freshly pushed revocation
    // immediately, which would otherwise let a just-revoked key keep pushing.
    const now = Date.now();
    let didPoll = false;
    if (
      opts?.forceRefresh ||
      now - this.lastDirectorySyncTimestamp >= DIRECTORY_SYNC_INTERVAL_MS
    ) {
      await this.pollDirectoryStore();
      didPoll = true;
    }
    // Apply whatever the directory index already holds (local writes, pulls,
    // the poll above). Cheap and time-independent: a grant or revocation this
    // process knows about takes effect on the next validation.
    await this.applyDirectoryIndexChanges();

    let cachedResult = this.trustedKeysCache.get(publicKey);
    if (cachedResult === undefined && !didPoll && this.mayPollForUnknownKey(publicKey, now)) {
      // Cache miss: the grant may sit in the store without this process
      // having seen it yet, so poll once and re-check.
      await this.pollDirectoryStore();
      await this.applyDirectoryIndexChanges();
      cachedResult = this.trustedKeysCache.get(publicKey);
      didPoll = true;
    }
    if (cachedResult === undefined && didPoll) {
      this.recordUnknownKeyPoll(publicKey, now);
    }

    if (cachedResult !== undefined) {
      this.unknownKeyPolledAt.delete(publicKey);
      this.logger.debug(`Public key validation result (from cache): ${cachedResult}`);
      return cachedResult;
    }
    
    // Not on any grant: it may be a device the person certified (§9.6 of userkeys.md).
    if (await this.resolveSignerToGrant(publicKey, Number.MAX_SAFE_INTEGER)) {
      return true;
    }
    // Key not found in cache means it was never granted access
    this.logger.debug(`Public key not found in cache, returning false`);
    return false;
  }

  // ==================== Delegated administrators (§6.13) ====================

  /** The signing key pair for an admin private key: the root's, or a delegated admin's. */
  private async adminKeyPair(
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<SigningKeyPair> {
    const pair = await (this.tenant as BaseMindooTenant).resolveAdminSigningKeyPair(
      administrationPrivateKey,
      administrationPrivateKeyPassword,
    );
    if (
      !signingKeysEqual(pair.publicKey, this.getRootAdminPublicKey()) &&
      !(await this.isAdminKeyNow(pair.publicKey))
    ) {
      throw new Error(
        "Signing key pair mismatch: the private key belongs to neither the root admin key nor an active delegated admin of this tenant",
      );
    }
    return pair;
  }

  /** Like {@link adminKeyPair}, but refuses anything but the root admin key. */
  private async rootKeyPair(
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
    action: string,
  ): Promise<SigningKeyPair> {
    const pair = await this.adminKeyPair(administrationPrivateKey, administrationPrivateKeyPassword);
    if (!signingKeysEqual(pair.publicKey, (this.tenant as BaseMindooTenant).getAdministrationPublicKey())) {
      throw new Error(`Only the root admin key may ${action}`);
    }
    return pair;
  }

  /**
   * What the trust cache already knows about `publicKey` (true: an active
   * grant key), without polling. Lets entry verification try the store-level
   * admin check first for keys that are not grant keys (§6.13).
   */
  peekTrustedKey(publicKey: string): boolean | undefined {
    return this.trustedKeysCache.get(publicKey);
  }

  /** The tenant's root admin key (the fixed trust anchor). */
  getRootAdminPublicKey(): string {
    return (this.tenant as BaseMindooTenant).getAdministrationPublicKey();
  }

  /**
   * Live admin check (auth, read gate, push check): root, or a delegated admin
   * key whose window covers now. Reads the root-signed admin-key documents from
   * the directory store, so it is safe on the directory's own load path.
   */
  private async isAdminKeyNow(signingKey: string): Promise<boolean> {
    return (this.tenant as BaseMindooTenant).isAdminSigningKeyAt(signingKey, semanticNow());
  }

  /**
   * Whether `signingKey` is a tenant admin at trusted time `T` (§6.13): the
   * root always; a delegated admin key while the directory state at `T` holds
   * its admin-key document with `validFrom ≤ T < validUntil`. Pass
   * `Number.MAX_SAFE_INTEGER` for the directory head judged at "now".
   */
  async isAdminAt(signingKey: string, T: number): Promise<boolean> {
    const root = this.getRootAdminPublicKey();
    if (signingKeysEqual(signingKey, root)) return true;
    const node = await this.getDirectoryStateAt(T);
    return isAdminInNode(node, root, signingKey, adminDecisionTime(T, semanticNow()));
  }

  /**
   * Like {@link isAdminAt}, but read from the root-signed admin-key documents in
   * the directory store rather than the time-travel chain (§6.13). This is the
   * form the sync server uses for push and auth decisions: it never waits for a
   * chain rebuild and is safe to call while the directory itself loads.
   */
  async isAdminSigningKeyAt(signingKey: string, T: number): Promise<boolean> {
    return (this.tenant as BaseMindooTenant).isAdminSigningKeyAt(signingKey, adminDecisionTime(T, semanticNow()));
  }

  /** See {@link MindooTenantDirectory.isAdminSignedEntry}. */
  async isAdminSignedEntry(entry: StoreEntryMetadata, dbid: string): Promise<boolean> {
    if (signingKeysEqual(entry.createdByPublicKey, this.getRootAdminPublicKey())) return true;
    const directoryDB = await this.getDirectoryDB();
    const decision = await (this.tenant as BaseMindooTenant)
      .getDirectoryAdminResolver(directoryDB.getStore())
      .judgeEntry(entry, { dbid, allowLocalUnwitnessed: true });
    return decision.allowed;
  }

  /**
   * The delegated admin key `signingKey` as valid at `T` (its encryption key and
   * window), or null when it is not a delegated admin then. Store-level like
   * {@link isAdminSigningKeyAt}; the sync server uses it to let an admin key
   * authenticate without a grant.
   */
  async getDelegatedAdminKeyAt(signingKey: string, T: number): Promise<AdminKeySnapshot | null> {
    const tenant = this.tenant as BaseMindooTenant;
    if (!(await tenant.isAdminSigningKeyAt(signingKey, adminDecisionTime(T, semanticNow())))) return null;
    const directoryDB = await this.getDirectoryDB();
    return tenant
      .getDirectoryAdminResolver(directoryDB.getStore())
      .delegatedAdminKeyAt(signingKey, adminDecisionTime(T, semanticNow()));
  }

  /**
   * The delegated admin keys at the directory head, with their windows, names
   * (when this replica holds `default`) and status at "now". `pending` is true
   * while the latest revision of a key's document carries no witness receipt
   * yet: other replicas do not see it until a trusted witness stamped it.
   */
  async listAdminKeys(): Promise<AdminKeyInfo[]> {
    return this.adminKeysFromNode(await this.getDirectoryStateHead(), semanticNow(), true);
  }

  /** The delegated admin keys as the directory knew them at trusted time `T`. */
  async getAdminKeysAt(T: number): Promise<AdminKeyInfo[]> {
    return this.adminKeysFromNode(await this.getDirectoryStateAt(T), adminDecisionTime(T, semanticNow()), false);
  }

  private async adminKeysFromNode(
    node: DirectoryStateNode,
    at: number,
    withPending: boolean,
  ): Promise<AdminKeyInfo[]> {
    const directoryDB = await this.getDirectoryDB();
    const subtle = this.tenant.getCryptoAdapter().getSubtle();
    const out: AdminKeyInfo[] = [];
    for (const snapshot of node.adminKeys?.values() ?? []) {
      const docId = await aclAdminKeyDocIdForKey(snapshot.signingPublicKey, subtle);
      let name: string | undefined;
      try {
        const doc = await directoryDB.getDocument(docId);
        const decrypted = await decryptEncryptedField(this.tenant, doc.getData(), "name_encrypted");
        if (typeof decrypted === "string" && decrypted.trim()) name = decrypted.trim();
      } catch {
        // No `default` key here, or the document is not materialized.
      }
      let pending = false;
      if (withPending) {
        try {
          const entries = await directoryDB.getStore().findNewEntriesForDoc([], docId);
          const latest = entries
            .filter((e) => signingKeysEqual(e.createdByPublicKey, this.getRootAdminPublicKey()))
            .sort((a, b) => a.createdAt - b.createdAt)
            .pop();
          pending = !!latest && latest.receivedAt === undefined;
        } catch {
          pending = false;
        }
      }
      out.push({
        ...snapshot,
        ...(name ? { name } : {}),
        status: adminKeyStatusAt(snapshot, at),
        active: isAdminKeySnapshotValidAt(snapshot, at),
        pending,
      });
    }
    return out.sort((a, b) => a.validFrom - b.validFrom);
  }

  /**
   * Make `signingPublicKey` a delegated admin (§6.13). Root only. Writes the
   * `acl_adminkey_<fingerprint>` document (under `$publicinfos`) and records the
   * admin in `tenantsetup.administrators` for display. Adding a key whose
   * document already exists starts a new window (reactivation): entries signed
   * between the old end and the new start stay invalid.
   *
   * The key becomes effective at the witness time of this write (or at
   * `validFrom`, if later). Other replicas honor it once a trusted witness has
   * stamped the document. With `validUntil` it ends by itself at that time; the
   * same key can be added again afterwards.
   */
  async addAdminKey(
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
  ): Promise<void> {
    const rootPair = await this.rootKeyPair(
      administrationPrivateKey,
      administrationPrivateKeyPassword,
      "add administrators",
    );
    const name = admin.name.trim();
    if (!name) throw new Error("addAdminKey: name is required");
    if (!admin.signingPublicKey.trim() || !admin.encryptionPublicKey.trim()) {
      throw new Error("addAdminKey: signingPublicKey and encryptionPublicKey are required");
    }
    if (signingKeysEqual(admin.signingPublicKey, rootPair.publicKey)) {
      throw new Error("addAdminKey: the root admin key is always an administrator");
    }
    if (admin.validUntil !== undefined) {
      if (!Number.isFinite(admin.validUntil) || admin.validUntil <= Math.max(semanticNow(), admin.validFrom ?? 0)) {
        throw new Error("addAdminKey: validUntil must be in the future and after validFrom");
      }
    }
    const directoryDB = await this.getDirectoryDB();
    const subtle = this.tenant.getCryptoAdapter().getSubtle();
    const docId = await aclAdminKeyDocIdForKey(admin.signingPublicKey, subtle);
    const nameEncrypted = await encryptEncryptedField(this.tenant, name);
    const label = admin.label?.trim();
    const doc = await this.getOrCreateAclDoc(directoryDB, docId, rootPair, administrationPrivateKeyPassword);
    await directoryDB.changeDoc(
      doc,
      async (d: MindooDoc) => {
        const data = d.getData();
        data.form = ACCESS_CONTROL_FORM;
        data.type = ADMIN_KEY_TYPE;
        data.signingPublicKey = admin.signingPublicKey;
        data.encryptionPublicKey = admin.encryptionPublicKey;
        data.name_encrypted = nameEncrypted;
        data.name_encrypted_key = DEFAULT_TENANT_KEY_ID;
        if (label) data.label = label;
        else delete data.label;
        if (typeof admin.validFrom === "number" && Number.isFinite(admin.validFrom)) {
          data.validFrom = admin.validFrom;
        } else {
          delete data.validFrom;
        }
        if (admin.validUntil !== undefined) data.validUntil = admin.validUntil;
        else delete data.validUntil;
      },
      { signingKeyPair: rootPair, signingKeyPassword: administrationPrivateKeyPassword },
    );
    try {
      await ensureTenantSetupAdministrator(
        directoryDB,
        {
          username: name,
          keyPairs: [
            {
              signingPublicKey: admin.signingPublicKey,
              encryptionPublicKey: admin.encryptionPublicKey,
              ...(label ? { label } : {}),
              addedAt: semanticNow(),
            },
          ],
        },
        rootPair,
        administrationPrivateKeyPassword,
        this.tenant,
      );
    } catch (error) {
      this.logger.warn(`addAdminKey: recording the administrator in tenantsetup failed: ${error}`);
    }
    await this.updateUnifiedCache();
  }

  /**
   * Change the window of a delegated admin key (§6.13). Root only.
   *
   * - `validUntil: <ms>` deactivates the key as of that witness time; a future
   *   date schedules the end. A date before the witness time of this write is
   *   raised to it — deactivation never reaches back.
   * - `validUntil: null` removes the end. On a key that has already ended this
   *   reactivates it from the witness time of this write on.
   * - `validFrom: <ms>` / `null` sets or clears a later start.
   */
  async setAdminKeyValidity(
    signingPublicKey: string,
    validity: { validFrom?: number | null; validUntil?: number | null },
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void> {
    const rootPair = await this.rootKeyPair(
      administrationPrivateKey,
      administrationPrivateKeyPassword,
      "change administrators",
    );
    const directoryDB = await this.getDirectoryDB();
    const docId = await aclAdminKeyDocIdForKey(signingPublicKey, this.tenant.getCryptoAdapter().getSubtle());
    let doc: MindooDoc;
    try {
      doc = await directoryDB.getDocument(docId);
    } catch {
      throw new Error("setAdminKeyValidity: this key is not a delegated administrator");
    }
    const ended = (() => {
      const data = doc.getData();
      return typeof data.validUntil === "number" && data.validUntil <= semanticNow();
    })();
    await directoryDB.changeDoc(
      doc,
      async (d: MindooDoc) => {
        const data = d.getData();
        if (validity.validUntil === null) delete data.validUntil;
        else if (typeof validity.validUntil === "number" && Number.isFinite(validity.validUntil)) {
          data.validUntil = validity.validUntil;
        }
        if (validity.validFrom === null) delete data.validFrom;
        else if (typeof validity.validFrom === "number" && Number.isFinite(validity.validFrom)) {
          data.validFrom = validity.validFrom;
        } else if (validity.validUntil === null && ended) {
          // Reactivation: a new window starting at this revision's witness time.
          delete data.validFrom;
        }
      },
      { signingKeyPair: rootPair, signingKeyPassword: administrationPrivateKeyPassword },
    );
    await this.updateUnifiedCache();
  }

  /**
   * Whether a cache miss for `publicKey` may poll the store. A key that missed
   * within the last DIRECTORY_SYNC_INTERVAL_MS does not poll again; it still
   * becomes trusted as soon as its grant reaches the directory index.
   */
  private mayPollForUnknownKey(publicKey: string, now: number): boolean {
    const polledAt = this.unknownKeyPolledAt.get(publicKey);
    return polledAt === undefined || now - polledAt >= DIRECTORY_SYNC_INTERVAL_MS;
  }

  /** Remember that the store was polled and `publicKey` was still unknown. */
  private recordUnknownKeyPoll(publicKey: string, now: number): void {
    this.unknownKeyPolledAt.delete(publicKey);
    if (this.unknownKeyPolledAt.size >= MAX_UNKNOWN_KEYS_TRACKED) {
      const oldest = this.unknownKeyPolledAt.keys().next().value;
      if (oldest !== undefined) this.unknownKeyPolledAt.delete(oldest);
    }
    this.unknownKeyPolledAt.set(publicKey, now);
  }

  /** Read new directory entries from the store into the directory index. */
  private async pollDirectoryStore(): Promise<void> {
    const directoryDB = await this.getDirectoryDB();
    await directoryDB.syncStoreChanges();
    this.lastDirectorySyncTimestamp = Date.now();
  }

  /**
   * Bring the unified cache up to the directory index when the index has
   * advanced since the last pass. No store access.
   */
  private async applyDirectoryIndexChanges(): Promise<void> {
    const directoryDB = await this.getDirectoryDB();
    const latestSeq = directoryDB.getLatestChangeCursor?.()?.changeSeq ?? null;
    if (
      this.unifiedCacheLastCursor === null ||
      this.unifiedCacheResetRequested ||
      latestSeq !== this.unifiedCacheIndexChangeSeq
    ) {
      await this.updateUnifiedCache();
    }
  }

  /**
   * Refresh the directory trust caches from the directory index right after a
   * directory pull (which already read the pulled entries into the index), so
   * newly arrived grantaccess documents are diffed immediately and the
   * author-trust reconcile of open databases fires.
   */
  async refreshTrustCaches(): Promise<void> {
    await this.applyDirectoryIndexChanges();
  }

  /**
   * Bring all caches (trusted keys, groups, settings) up to date with the
   * directory index.
   *
   * Single-flight: passes mutate shared caches across awaits, so overlapping
   * passes would read each other's half-built state and multiply the work
   * under load. A caller arriving while a pass runs waits for one follow-up
   * pass that starts after it arrived (so it observes its own preceding
   * writes); all such callers share that follow-up.
   */
  private updateUnifiedCache(): Promise<void> {
    return this.unifiedCachePass.run();
  }

  /** Make the next unified-cache pass rebuild every cache from scratch. */
  private invalidateUnifiedCache(): void {
    this.unifiedCacheResetRequested = true;
  }

  /**
   * One pass over the directory changes since the last cursor. Processes all
   * document types in a single loop. No signature verification is needed
   * since the DB already enforces admin-only access. Only called through
   * {@link updateUnifiedCache}.
   */
  private async runUnifiedCachePass(): Promise<void> {
    const directoryDB = await this.getDirectoryDB();
    // Captured before iterating: entries added during the pass carry a higher
    // changeSeq, so the next applyDirectoryIndexChanges picks them up.
    const indexChangeSeqAtStart = directoryDB.getLatestChangeCursor?.()?.changeSeq ?? null;
    if (this.unifiedCacheResetRequested) {
      this.unifiedCacheResetRequested = false;
      this.unifiedCacheLastCursor = null;
    }
    // Determine starting cursor (null = process all, otherwise incremental)
    const startCursor = this.unifiedCacheLastCursor;

    // Snapshot the trusted signing keys BEFORE any rebuild so newly granted
    // keys can be diffed at the end of this pass. The diff drives the
    // author-trust reconcile of open databases (entries previously skipped
    // because their author was unknown get re-materialized).
    const previouslyTrustedKeys = new Set(this.trustedKeysCache.keys());

    // Build and swap. The pass awaits between documents, and readers (also
    // ones iterating a cache across their own awaits) must never see a cache
    // that a full rebuild has cleared but not refilled. A full rebuild fills
    // fresh maps and installs them at the end, synchronously; an incremental
    // pass only adds/overwrites entries in place. The cursor is committed at
    // the end too, so a pass that throws midway is simply redone (all updates
    // are idempotent) instead of leaving its documents half-applied.
    const fullRebuild = startCursor === null;
    const grantDocIdToSigningKeys = fullRebuild ? new Map<string, string[]>() : this.grantDocIdToSigningKeys;
    const grantIndex = fullRebuild ? new GrantDocumentIndex() : this.grantIndex;
    const userLookupCache = fullRebuild ? new Map<string, DirectoryUserLookup>() : this.userLookupCache;
    const personLookupCache = fullRebuild ? new Map<string, DirectoryUserLookup>() : this.personLookupCache;
    const wipeKeyToGrantDocId = fullRebuild ? new Map<string, string>() : this.wipeKeyToGrantDocId;
    let tenantSettingsCache = fullRebuild ? null : this.tenantSettingsCache;
    const dbSettingsCache = fullRebuild ? new Map<string, MindooDoc>() : this.dbSettingsCache;
    const groupDocsById = fullRebuild ? new Map<string, GroupDocEntry>() : this.groupDocsById;
    const groupsCache: typeof this.groupsCache = fullRebuild ? new Map() : this.groupsCache;
    const keyDistributionCache: typeof this.keyDistributionCache = fullRebuild
      ? new Map()
      : this.keyDistributionCache;
    const appDistributionCache: typeof this.appDistributionCache = fullRebuild
      ? new Map()
      : this.appDistributionCache;
    const syncSetupPolicyCache: typeof this.syncSetupPolicyCache = fullRebuild
      ? new Map()
      : this.syncSetupPolicyCache;
    let lastCursor = startCursor;

    // Group names whose merged entry must be recomputed at the end of the pass.
    const dirtyGroupNames = new Set<string>();
    let sawGrantAccessChange = false;
    
    // Process changes (documents are returned in order by lastModified, oldest to newest)
    for await (const { doc, cursor } of directoryDB.iterateChangesSince(startCursor)) {
      const data = doc.getData();

      // Deleted and unreadable documents arrive as tombstones with empty
      // data and drop out, as they never matched the former full scan.
      grantIndex.record(
        doc.getId(),
        data.form === "useroperation" && data.type === "grantaccess" ? data.username_hash : undefined,
      );

      // Process user operation documents (grant/revoke access)
      if (data.form === "useroperation") {
      // Check if this is a grant access document. A grant may carry MULTIPLE
      // signing keys (key rollover / multiple devices, §6.5); honor all of
      // them, with a legacy scalar fallback handled by extractSigningPublicKeys.
        const grantedSigningKeys =
          data.type === "grantaccess" ? extractSigningPublicKeys(data) : [];
        // Index any remote-wipe directive on this grant (§6.5) regardless of how
        // many signing keys remain: the wipe values are self-contained and must
        // survive full key-array revocation so a revoked device can still be told
        // to wipe. Maps each wipe-targeted signing key to this grant doc's id.
        if (data.type === "grantaccess") {
          for (const wipeKey of extractWipeRequestedSigningKeys(data)) {
            wipeKeyToGrantDocId.set(wipeKey, doc.getId());
          }
        }
        if (data.type === "grantaccess") {
              sawGrantAccessChange = true;
              // Record this grant document's CURRENT signing keys. Because grant
              // documents are Automerge-merged in place, removing keys (the only
              // revocation mechanism, §6.5) is reflected by a smaller array here.
              // The authoritative trustedKeysCache is rebuilt from the union of
              // all grant documents once the change loop completes, so a key
              // dropped from this document is no longer trusted unless another
              // grant still lists it.
              grantDocIdToSigningKeys.set(doc.getId(), grantedSigningKeys);
              if (typeof data.username_hash === "string" && data.username_hash) {
                personLookupCache.set(data.username_hash, await this.buildPersonLookup(data));
              }

              if (grantedSigningKeys.length > 0) {
                // One cache entry per device key pair (§6.5). Reusing a single
                // lookup built from keys[0] for every signing key would make the
                // server wrap transport for the first device's encryption key
                // even when a later device authenticated — join works, pull
                // then fails with a WebCrypto OperationError on the iPad.
                const lookups = await this.buildUserLookups(data);
                for (const lookup of lookups) {
                  userLookupCache.set(lookup.signingPublicKey, lookup);
                }
              }
            }
      }

      // Process group documents. The previous name of a re-seen doc is marked
      // dirty too, so a renamed or no-longer-group doc leaves its old merge.
      const previousGroupEntry = groupDocsById.get(doc.getId());
      if (previousGroupEntry) {
        dirtyGroupNames.add(previousGroupEntry.normalizedName);
      }
      if (data.form === "group" && 
          data.type === "group" &&
          data.groupName &&
          typeof data.groupName === "string") {
        const normalizedGroupName = this.normalizeGroupName(data.groupName);
        const stringArray = (value: unknown): string[] =>
          Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
        groupDocsById.set(doc.getId(), {
          normalizedName: normalizedGroupName,
          membersHashes: stringArray(data.members_hashes),
          membersEncrypted: stringArray(data.members_encrypted),
          ...(typeof data.team_mailbox_id === "string" && data.team_mailbox_id
            ? { teamMailboxId: data.team_mailbox_id }
            : {}),
          deleted: doc.isDeleted(),
          seenOrder: ++this.groupDocSeenCounter,
        });
        dirtyGroupNames.add(normalizedGroupName);
      } else if (previousGroupEntry) {
        groupDocsById.delete(doc.getId());
      }
      
      // Process tenant settings (no signature verification needed - Automerge handles merging)
      if (data.form === "tenantsettings") {
        // Just overwrite - last one seen will be the latest
        tenantSettingsCache = doc;
      }
      
      // Process DB settings (no signature verification needed - Automerge handles merging)
      if (data.form === "dbsettings" && data.dbid && typeof data.dbid === "string") {
        const dbId = data.dbid;
        // Just overwrite - last one seen will be the latest
        dbSettingsCache.set(dbId, doc);
      }

      // Process key-distribution documents (acl_keydistribution_<keyId>); a
      // singleton per keyId. Cache head state here so the revoked-key resolver
      // and the KeyBag reconcile read it without re-scanning directory docs
      // (docs/accesscontrol.md §13). A deleted distribution drops its entry.
      if (data.type === KEY_DISTRIBUTION_TYPE && typeof data.keyId === "string") {
        const keyId = data.keyId;
        if (doc.isDeleted()) {
          keyDistributionCache.delete(keyId);
        } else {
          keyDistributionCache.set(keyId, {
            keyVersions: Array.isArray(data.keyVersions)
              ? (data.keyVersions as unknown[])
                  .filter(
                    (v): v is KeyVersionRef =>
                      !!v && typeof (v as KeyVersionRef).fingerprint === "string",
                  )
                  .map((v) => ({ createdAt: Number(v.createdAt) || 0, fingerprint: v.fingerprint }))
              : [],
            pullfrom_users_hashes: Array.isArray(data.pullfrom_users_hashes)
              ? (data.pullfrom_users_hashes as unknown[]).filter(
                  (h): h is string => typeof h === "string",
                )
              : [],
            pushto_users_hashes: Array.isArray(data.pushto_users_hashes)
              ? (data.pushto_users_hashes as unknown[]).filter(
                  (h): h is string => typeof h === "string",
                )
              : [],
            pushto_users_keys:
              data.pushto_users_keys && typeof data.pushto_users_keys === "object"
                ? (data.pushto_users_keys as Record<string, DeviceWrappedVersions>)
                : {},
          });
        }
      }

      // Process app-distribution documents (acl_appdistribution_<appId>); a
      // singleton per appId. Cache the recipient hash lists so the per-user
      // reconcile reads membership without re-scanning directory docs
      // (docs/accesscontrol.md §13). A deleted distribution drops its entry.
      if (data.type === APP_DISTRIBUTION_TYPE && typeof data.appId === "string") {
        const appId = data.appId;
        if (doc.isDeleted()) {
          appDistributionCache.delete(appId);
        } else {
          const stringArray = (value: unknown): string[] =>
            Array.isArray(value) ? value.filter((h): h is string => typeof h === "string") : [];
          appDistributionCache.set(appId, {
            pushto_users_hashes: stringArray(data.pushto_users_hashes),
            pushto_groups_hashes: stringArray(data.pushto_groups_hashes),
            pullfrom_users_hashes: stringArray(data.pullfrom_users_hashes),
            pullfrom_groups_hashes: stringArray(data.pullfrom_groups_hashes),
          });
        }
      }

      // Process sync-setup-policy documents (acl_syncsetuppolicy_<policyId>); one
      // doc per policy. Cache the recipient hash lists + enforcement mode so the
      // per-user reconcile reads membership without re-scanning directory docs.
      // A deleted policy drops its entry.
      if (data.type === SYNC_SETUP_POLICY_TYPE && typeof data.policyId === "string") {
        const policyId = data.policyId;
        if (doc.isDeleted()) {
          syncSetupPolicyCache.delete(policyId);
        } else {
          const stringArray = (value: unknown): string[] =>
            Array.isArray(value) ? value.filter((h): h is string => typeof h === "string") : [];
          syncSetupPolicyCache.set(policyId, {
            mode: data.mode === "permanent" ? "permanent" : "initial",
            pushto_users_hashes: stringArray(data.pushto_users_hashes),
            pushto_groups_hashes: stringArray(data.pushto_groups_hashes),
            pullfrom_users_hashes: stringArray(data.pullfrom_users_hashes),
            pullfrom_groups_hashes: stringArray(data.pullfrom_groups_hashes),
          });
        }
      }

      lastCursor = cursor;
    }

    // From here to the end of the method there is no await: readers see
    // either the previous state or this pass's complete state.

    // Rebuild the trusted signing-key set as the union of every grant
    // document's current keys (docs/accesscontrol.md §6.5). Revocation removes
    // keys from a grant, so a key absent from this union is no longer trusted;
    // validatePublicSigningKey treats "not present" as untrusted. This is
    // recomputed on every pass (full or incremental) because the per-grant map
    // is the source of truth and persists across incremental updates.
    const trustedKeysCache = new Map<string, boolean>();
    for (const signingKeys of grantDocIdToSigningKeys.values()) {
      for (const key of signingKeys) {
        trustedKeysCache.set(key, true);
      }
    }

    // Merge the group documents of every touched name (handles the same group
    // created offline on several devices). A name is deleted as soon as any of
    // its documents is deleted; docId points at the latest-seen document.
    if (dirtyGroupNames.size > 0) {
      const entriesByName = new Map<string, Array<[string, GroupDocEntry]>>();
      for (const [docId, entry] of groupDocsById) {
        if (!dirtyGroupNames.has(entry.normalizedName)) continue;
        let list = entriesByName.get(entry.normalizedName);
        if (!list) {
          list = [];
          entriesByName.set(entry.normalizedName, list);
        }
        list.push([docId, entry]);
      }
      for (const normalizedGroupName of dirtyGroupNames) {
        const entries = entriesByName.get(normalizedGroupName);
        if (!entries || entries.some(([, entry]) => entry.deleted)) {
          groupsCache.delete(normalizedGroupName);
          continue;
        }
        let latest = entries[0];
        const allMembersHashes = new Set<string>();
        const allMembersEncrypted = new Set<string>();
        for (const item of entries) {
          if (item[1].seenOrder > latest[1].seenOrder) latest = item;
          for (const h of item[1].membersHashes) allMembersHashes.add(h);
          for (const e of item[1].membersEncrypted) allMembersEncrypted.add(e);
        }
        groupsCache.set(normalizedGroupName, {
          docId: latest[0],
          members_hashes: Array.from(allMembersHashes),
          members_encrypted: Array.from(allMembersEncrypted),
          ...(latest[1].teamMailboxId ? { team_mailbox_id: latest[1].teamMailboxId } : {}),
        });
      }
    }

    this.trustedKeysCache = trustedKeysCache;
    this.grantDocIdToSigningKeys = grantDocIdToSigningKeys;
    this.grantIndex = grantIndex;
    this.userLookupCache = userLookupCache;
    this.personLookupCache = personLookupCache;
    this.wipeKeyToGrantDocId = wipeKeyToGrantDocId;
    this.tenantSettingsCache = tenantSettingsCache;
    this.dbSettingsCache = dbSettingsCache;
    this.groupDocsById = groupDocsById;
    this.groupsCache = groupsCache;
    this.keyDistributionCache = keyDistributionCache;
    this.appDistributionCache = appDistributionCache;
    this.syncSetupPolicyCache = syncSetupPolicyCache;
    this.unifiedCacheLastCursor = lastCursor;
    this.unifiedCacheIndexChangeSeq = indexChangeSeqAtStart;

    // Author-trust hook: keys that just became trusted (new grantaccess docs)
    // may unblock entries that open databases skipped earlier because the
    // author was unknown. Notify the tenant so those documents get purged and
    // re-materialized (BaseMindooDB.reconcileAuthorTrust). Fire-and-forget:
    // updateUnifiedCache sits on hot paths and must never block on (or fail
    // because of) the re-materialization of other databases.
    const newlyTrustedKeys = new Set<string>();
    for (const key of this.trustedKeysCache.keys()) {
      if (!previouslyTrustedKeys.has(key)) {
        newlyTrustedKeys.add(key);
      }
    }
    if (newlyTrustedKeys.size > 0) {
      this.tenant.trackBackgroundTask(this.tenant.reconcileAuthorTrustChangesSafe(newlyTrustedKeys));
    }
    if (sawGrantAccessChange) {
      this.tenant.scheduleUserKeyReconcile?.();
    }
  }

  /**
   * The head time-travel directory-state node ("now"), after ensuring the chain
   * is current. Powers access-control evaluation (§7) and audit queries.
   */
  async getDirectoryStateHead(): Promise<DirectoryStateNode> {
    const index = await this.ensureTimeTravelCurrent();
    return index.getHead();
  }

  /**
   * The time-travel directory-state node covering trusted time `T` (§8) — used
   * by the evaluation algorithm and `wasAllowedAt` to judge an entry against the
   * directory as it was at the entry's trusted time.
   */
  async getDirectoryStateAt(T: number): Promise<DirectoryStateNode> {
    const index = await this.ensureTimeTravelCurrent();
    return index.getStateAt(T);
  }

  /**
   * Lazily create the time-travel index (restoring its persisted delta log and
   * registering it with the tenant CacheManager on first use), then bring the
   * directory-state chain up to date from the revision-grain changefeed
   * (docs/accesscontrol.md §8).
   *
   * The (potentially expensive) feed rebuild is skipped when the directory's
   * changefeed cursor has not advanced since the previous build and no
   * un-witnessed revisions are pending a possible trusted-time re-stamp.
   *
   * Single-flight: the pass creates the index across an await and advances
   * the shared index cursor per revision, so overlapping passes would create
   * and register two indexes or interleave their feed reads.
   */
  private ensureTimeTravelCurrent(): Promise<DirectoryTimeTravelIndex> {
    return this.timeTravelPass.run();
  }

  private async runTimeTravelPass(): Promise<DirectoryTimeTravelIndex> {
    this.timeTravelPassRunning = true;
    try {
      return await this.buildTimeTravelIndex();
    } finally {
      this.timeTravelPassRunning = false;
    }
  }

  private async buildTimeTravelIndex(): Promise<DirectoryTimeTravelIndex> {
    const directoryDB = await this.getDirectoryDB();

    // Projection used to (re)build the chain from stored revisions in
    // trusted-time order. Captures this directory's group-name normalization.
    const project: ProjectRevisionFn = (builder, revision) =>
      projectDirectoryRevision(builder, {
        docId: revision.docId,
        data: revision.data,
        deleted: revision.deleted,
        trustedTime: revision.trustedTime,
        normalizeGroupName: (name) => this.normalizeGroupName(name),
      });

    if (!this.timeTravel) {
      const index = new DirectoryTimeTravelIndex(`${this.tenant.getId()}/directory`);
      const cacheManager = this.tenant.getCacheManager();
      if (cacheManager) {
        // Warm start: restore the persisted revisions (no decryption / Automerge)
        // and replay them into the chain, then extend via the changefeed below.
        await index.restoreFromCache(cacheManager.getStore());
        index.rebuild(project);
        cacheManager.register(index);
      }
      // Seed the in-memory gate cursor from the restored chain so a cold start
      // can short-circuit when the directory has not advanced since the chain
      // was flushed (otherwise the first call after every restart redundantly
      // rebuilds the feed). `null` keeps the legacy behavior (force a build).
      this.lastTimeTravelChangeSeq = index.lastChangeSeq;
      this.timeTravel = index;
    }
    const index = this.timeTravel;

    // Gate the (potentially expensive) feed rebuild on the in-memory changefeed
    // cursor. We deliberately do NOT call syncStoreChanges() here: like the
    // legacy updateUnifiedCache read path, this method must not trigger network
    // pulls or re-entrant directory syncing when invoked from server-side entry
    // validation. The revision feed reads the directory store directly, so it
    // already observes every persisted entry; the cursor is only used to decide
    // when a rebuild is worthwhile.
    const latest = directoryDB.getLatestChangeCursor?.() ?? null;
    const latestSeq = latest?.changeSeq ?? null;

    // Fast path: the directory has not advanced since the last build. The
    // un-witnessed head overlay is refreshed when `changeSeq` next advances
    // (notably when a re-stamped entry is re-discovered with a `receivedAt`), so
    // we do not need to re-run the feed on every call just to refresh the
    // provisional `now` of un-witnessed entries.
    if (
      !this.timeTravelNeedsRebuild &&
      this.lastTimeTravelChangeSeq !== null &&
      latestSeq === this.lastTimeTravelChangeSeq
    ) {
      return index;
    }

    // Incrementally advance the feed from the persisted cursor; the feed parks
    // the cursor before the earliest un-witnessed entry so those revisions are
    // re-discovered (and re-stamped/superseded as needed) on this resume.
    for await (const rev of directoryDB.iterateChangeRevisionsSince(index.cursor)) {
      const revChanged = index.upsertRevision(
        {
          entryId: rev.entryId,
          docId: rev.docId,
          data: rev.doc.getData(),
          deleted: rev.doc.isDeleted(),
          trustedTime: rev.trustedTime,
          witnessed: rev.witnessed,
        },
        rev.cursor,
      );
      if (revChanged) {
        this.timeTravelNeedsRebuild = true;
      }
    }

    // Replay all revisions into the chain in trusted-time order. This absorbs
    // out-of-order arrivals and supersessions (a re-emitted revision replaced its
    // prior record above) without any special-casing in the chain builder.
    if (this.timeTravelNeedsRebuild) {
      index.rebuild(project);
      this.timeTravelNeedsRebuild = false;
    }

    this.lastTimeTravelChangeSeq = latestSeq;
    // Persist the observed changeSeq with the chain so the gate survives restart.
    index.recordChangeSeq(latestSeq);
    if (index.hasDirtyState()) {
      this.tenant.getCacheManager()?.markDirty();
    }
    return index;
  }

  /**
   * The set of witness public keys trusted at trusted time `T`
   * (docs/accesscontrol.md §6.4), used by the client to validate witness
   * receipts on incoming entries during materialization (§5.4).
   */
  async getTrustedWitnessKeysAt(T: number): Promise<Set<string>> {
    const node = await this.getDirectoryStateAt(T);
    return new Set(node.trustedWitnessKeys.keys());
  }

  /**
   * Resolve the acting user's identity set for access-control evaluation
   * (docs/accesscontrol.md §7 step 3): username hash (v1 + v2), every group hash
   * (including nested groups), the user's resolved usernames/groups for
   * placeholder expansion, and the applicable pseudo-tokens (`$everyone` always;
   * `$admin`/`$author` when the caller indicates they apply).
   *
   * @param username The acting user's canonical username.
   * @param opts.isAdmin Whether the acting signing key is the tenant admin key.
   * @param opts.isAuthor Whether the acting user authored the target document
   *   (the caller resolves this by mapping the document's creator key and the
   *   change signer key to the same grant; see §6.3 `$author`).
   * @param opts.groupsByName The groups of the directory state to resolve
   *   memberships in (§8); the current groups when omitted.
   */
  async buildIdentitySet(
    username: string,
    opts: { isAdmin?: boolean; isAuthor?: boolean; groupsByName?: GroupsByName } = {},
  ): Promise<IdentitySet> {
    if (!opts.groupsByName) await this.updateUnifiedCache();
    const groups = await this.resolveGroupsForUser(username, opts.groupsByName);
    const usernames = Array.from(new Set([...this.generateUsernameVariants(username), ...groups]));

    const hashes = new Set<string>();
    for (const h of await this.usernameHashCandidates(username)) {
      hashes.add(h);
    }
    // Group membership: rules target group-name hashes, so the identity set
    // must include the hash of every group the user belongs to.
    for (const group of groups) {
      for (const h of await this.usernameHashCandidates(group)) {
        hashes.add(h);
      }
    }
    hashes.add(PSEUDO_TOKEN_EVERYONE);
    if (opts.isAdmin) hashes.add(PSEUDO_TOKEN_ADMIN);
    if (opts.isAuthor) hashes.add(PSEUDO_TOKEN_AUTHOR);

    return { username, usernames, groups, hashes };
  }

  /**
   * Server-side Tier 1 evaluation for a pushed entry (docs/accesscontrol.md §7,
   * §10). The server identifies the author by signing key (it cannot read
   * encrypted content), resolves their identity set, and evaluates the identity
   * tier of the policy at `trustedTime`. Tier 2 (content) rules are deferred to
   * clients — `evaluateAccess` is called with `isServer: true`, so a gate that
   * only a Tier 2 rule could decide is treated as allowed here.
   *
   * This decides what somebody may do *now* (push, pull, deposit), so group
   * membership is the current one, whatever `trustedTime` says. The verdict on
   * an entry that is already there is {@link evaluateClientAccess}.
   *
   * @param input.op The operation (entry type) being pushed.
   * @param input.dbid The database the entry targets (witness binds this).
   * @param input.signingKey The author's Ed25519 signing public key (PEM).
   * @param input.trustedTime The trusted time to evaluate at (the witness's
   *   acceptance time for an inbound push).
   * @param input.isAuthor Whether the author is the document's original creator
   *   (resolved by the caller for `$author`; see §6.3). For `doc_create` the
   *   author is always the creator.
   */
  async evaluateAccessForSigningKey(input: {
    op: RuleType;
    dbid: string;
    signingKey: string;
    trustedTime: number;
    isAuthor?: boolean;
  }): Promise<AccessDecision> {
    const node = await this.getDirectoryStateAt(input.trustedTime);
    const identity = await this.identitySetForSigningKey(input.signingKey, node, {
      isAuthor: input.op === "doc_create" || !!input.isAuthor,
      trustedTime: input.trustedTime,
    });
    return evaluateAccess({
      op: input.op,
      dbid: input.dbid,
      identity,
      node,
      isServer: true,
    });
  }

  /**
   * Client-side (Tier 1 + Tier 2) evaluation for a single entry during
   * materialization (docs/accesscontrol.md §7, §10). Unlike the server path,
   * the client can read decrypted content, so it evaluates `withfields` clauses
   * against the supplied `before`/`after` document states.
   *
   * Everything counts as of `trustedTime` (§8), group memberships included:
   * leaving or joining a group later does not change the verdict. An entry
   * that is not witnessed yet is judged at the head (`MAX_SAFE_INTEGER`).
   */
  async evaluateClientAccess(input: {
    op: RuleType;
    dbid: string;
    signingKey: string;
    trustedTime: number;
    isAuthor: boolean;
    beforeDoc: Record<string, unknown> | null;
    afterDoc: Record<string, unknown> | null;
  }): Promise<AccessDecision> {
    const node = await this.syncedDirectoryStateAt(input.trustedTime);
    const identity = await this.identitySetForSigningKey(input.signingKey, node, {
      isAuthor: input.op === "doc_create" || input.isAuthor,
      trustedTime: input.trustedTime,
      groupsByName: node.groupsByName,
    });
    return evaluateAccess({
      op: input.op,
      dbid: input.dbid,
      identity,
      node,
      beforeDoc: input.beforeDoc,
      afterDoc: input.afterDoc,
      isServer: false,
    });
  }

  /** {@link getDirectoryStateAt} including directory entries that are stored but not indexed yet. */
  private async syncedDirectoryStateAt(T: number): Promise<DirectoryStateNode> {
    await (await this.getDirectoryDB()).syncStoreChanges();
    return this.getDirectoryStateAt(T);
  }

  /** The hashes a group can list a person under: their name and its wildcard variants. */
  private async nameHashesForLookup(lookup: DirectoryUserLookup): Promise<Set<string>> {
    const hashes = await this.identityHashesForLookup(lookup);
    if (lookup.details !== null && lookup.username) {
      for (const variant of this.generateUsernameVariants(lookup.username)) {
        for (const hash of await this.usernameHashCandidates(variant)) hashes.add(hash);
      }
    }
    return hashes;
  }

  /**
   * The trusted time from which on the signer's group memberships are the
   * current ones: an entry of theirs from before it is judged with other
   * memberships than the current ones (`-Infinity`: no such entry).
   */
  async getGroupMembershipStableSince(signingKey: string): Promise<number> {
    const lookup = await this.getUserBySigningPublicKey(signingKey);
    if (!lookup) return -Infinity;
    const hashes = await this.nameHashesForLookup(lookup);
    const membershipIn = async (node: DirectoryStateNode) =>
      JSON.stringify((await this.resolveGroupsFromVariantHashes(hashes, node.groupsByName)).sort());
    let node = await this.syncedDirectoryStateAt(Number.MAX_SAFE_INTEGER);
    const current = await membershipIn(node);
    for (; node.prev; node = node.prev) {
      if (node.prev.groupsByName === node.groupsByName) continue;
      if ((await membershipIn(node.prev)) !== current) return node.trustedTimeUpperBound;
    }
    return -Infinity;
  }

  /**
   * Grant-level `$author` resolver: creator at `creatorTrustedTime`, signer at
   * `signerTrustedTime`. See {@link isSamePerson}.
   */
  async isSamePerson(input: {
    creatorSigningKey: string;
    signerSigningKey: string;
    creatorTrustedTime: number;
    signerTrustedTime: number;
  }): Promise<boolean> {
    const creatorNode = await this.getDirectoryStateAt(input.creatorTrustedTime);
    const signerNode =
      input.signerTrustedTime === input.creatorTrustedTime
        ? creatorNode
        : await this.getDirectoryStateAt(input.signerTrustedTime);
    if (isSamePerson(creatorNode, signerNode, input.creatorSigningKey, input.signerSigningKey)) {
      return true;
    }
    // Certified devices (userkeys.md §9.6): compare the persons they act for.
    // The creator is looked up without revocation, like a retired grant device.
    const creatorHash = await this.creatorHashInNode(creatorNode, input.creatorSigningKey, input.creatorTrustedTime);
    const signerHash = (
      await this.resolveSignerInNode(signerNode, input.signerSigningKey, input.signerTrustedTime)
    )?.grant.usernameHash;
    return !!creatorHash && creatorHash === signerHash;
  }

  /**
   * The person who created something with `signingKey`, also when that device
   * was revoked or its certificate withdrawn since: what a person made stays
   * theirs. For ownership only; whether a signer may act is decided by
   * {@link resolveUsernameHashForSigningKey}.
   */
  async resolveCreatorUsernameHash(signingKey: string, trustedTime: number): Promise<string | null> {
    return this.creatorHashInNode(await this.getDirectoryStateAt(trustedTime), signingKey, trustedTime);
  }

  private async creatorHashInNode(
    node: DirectoryStateNode,
    signingKey: string,
    trustedTime: number,
  ): Promise<string | null> {
    return (
      grantAtOrBefore(node, signingKey)?.usernameHash ??
      (await this.certifiedGrantInNode(node, signingKey, trustedTime, { enforceRevocation: false }))?.grant
        .usernameHash ??
      null
    );
  }

  /**
   * The `username_hash` of the active grant that contained `signingKey` at
   * trusted time `T`, or `null` when the key was not a granted device then.
   */
  async resolveUsernameHashForSigningKey(
    signingKey: string,
    trustedTime: number,
  ): Promise<string | null> {
    return (await this.resolveSignerToGrant(signingKey, trustedTime))?.grant.usernameHash ?? null;
  }

  /**
   * The grant a signing key acts under at trusted time `T`
   * (docs/userkeys.md §9.6): a device listed on the grant, or a device with a
   * valid certificate. A certificate counts when
   *
   * - it verifies with the self-grant key that the person's grant names at `T`,
   * - its `doc_create` was accepted (trusted time) at or before `T`, and
   *   before the delegation's `revokedAt`,
   * - the person did not delete it at or before `T`, and
   * - the device is not in the grant's `revokedUserKeyPairs` at `T`.
   *
   * The one place that answers "which person is this key"; server auth, ACL
   * evaluation, ownership and attribution go through it.
   */
  async resolveSignerToGrant(
    signingKey: string,
    trustedTime: number,
  ): Promise<{
    grant: UserGrantSnapshot;
    via: "grant" | "certificate";
    certificate?: DeviceCertificatePayload;
  } | null> {
    const node = await this.getDirectoryStateAt(trustedTime);
    return this.resolveSignerInNode(node, signingKey, trustedTime);
  }

  private async resolveSignerInNode(
    node: DirectoryStateNode,
    signingKey: string,
    trustedTime: number,
  ): Promise<{
    grant: UserGrantSnapshot;
    via: "grant" | "certificate";
    certificate?: DeviceCertificatePayload;
  } | null> {
    const listed = grantForSigningKey(node, signingKey);
    if (listed) return { grant: listed, via: "grant" };
    const certified = await this.certifiedGrantInNode(node, signingKey, trustedTime, {
      enforceRevocation: true,
    });
    return certified ? { grant: certified.grant, via: "certificate", certificate: certified.cert } : null;
  }

  /** Device certificates valid for `signingKey` in `node` (see {@link resolveSignerToGrant}). */
  private async certifiedGrantInNode(
    node: DirectoryStateNode,
    signingKey: string,
    trustedTime: number,
    options: { enforceRevocation: boolean },
  ): Promise<{ grant: UserGrantSnapshot; cert: DeviceCertificatePayload } | null> {
    if (!signingKey) return null;
    const records = (await this.loadDeviceCertificateIndex()).get(normalizePublicKeyPem(signingKey));
    if (!records?.length) return null;
    const now = Date.now();
    for (const record of records) {
      const grant = node.usersByHash.get(record.cert.username_hash);
      if (!grant) continue;
      const delegation = grant.deviceSelfGrant;
      if (
        !delegation ||
        normalizePublicKeyPem(delegation.signingPublicKey) !==
          normalizePublicKeyPem(record.cert.selfGrantPublicKey)
      ) {
        continue;
      }
      const issuedAt = entryTrustedTime(record.createMeta, now);
      if (delegation.revokedAt !== undefined && issuedAt >= delegation.revokedAt) continue;
      if (options.enforceRevocation) {
        if (!grant.active) continue;
        if (issuedAt > trustedTime) continue;
        const deletedAt = record.deleteMetas.length
          ? Math.min(...record.deleteMetas.map((m) => entryTrustedTime(m, now)))
          : undefined;
        if (deletedAt !== undefined && deletedAt <= trustedTime) continue;
        if ((grant.revokedSigningKeys ?? []).some((key) => signingKeysEqual(key, signingKey))) continue;
      }
      return { grant, cert: record.cert };
    }
    return null;
  }

  /**
   * Every certificate of the person with `usernameHash` that their current
   * self-grant key signed, including revoked devices (for revoke and wipe).
   */
  private async certificatesOfPerson(usernameHash: string): Promise<DeviceCertificatePayload[]> {
    const head = await this.getDirectoryStateHead();
    const result: DeviceCertificatePayload[] = [];
    for (const records of (await this.loadDeviceCertificateIndex()).values()) {
      const record = records.find((r) => r.cert.username_hash === usernameHash);
      if (!record) continue;
      const hit = await this.certifiedGrantInNode(head, record.cert.deviceSigningPublicKey, Number.MAX_SAFE_INTEGER, {
        enforceRevocation: false,
      });
      if (hit?.grant.usernameHash === usernameHash) result.push(hit.cert);
    }
    return result;
  }

  /**
   * Certified devices of the person with `usernameHash` that count at the head
   * state, with their certificates.
   */
  async listCertifiedDevices(usernameHash: string): Promise<DeviceCertificatePayload[]> {
    const head = await this.getDirectoryStateHead();
    const index = await this.loadDeviceCertificateIndex();
    const result: DeviceCertificatePayload[] = [];
    const seen = new Set<string>();
    for (const [key, records] of index) {
      if (!records.some((r) => r.cert.username_hash === usernameHash)) continue;
      const hit = await this.certifiedGrantInNode(head, records[0].cert.deviceSigningPublicKey, Number.MAX_SAFE_INTEGER, {
        enforceRevocation: true,
      });
      if (hit && hit.grant.usernameHash === usernameHash && !seen.has(key)) {
        seen.add(key);
        result.push(hit.cert);
      }
    }
    return result;
  }

  /**
   * Every device certificate in `userdirectory`, with the trusted time its
   * `doc_create` was accepted (`issuedAt`) and, when the person withdrew it,
   * the trusted time of the first delete (`deletedAt`) (docs/userkeys.md §9.6).
   *
   * Unlike {@link listCertifiedDevices} nothing is filtered: revoked devices,
   * withdrawn certificates and certificates of revoked delegations are listed
   * too, so audit views can work out which certified devices a person had at
   * any point in time. Whether a certificate is valid at `T` is still decided
   * by {@link resolveSignerToGrant}.
   */
  async listDeviceCertificates(): Promise<
    Array<{ certificate: DeviceCertificatePayload; issuedAt: number; deletedAt?: number }>
  > {
    const index = await this.loadDeviceCertificateIndex();
    const now = Date.now();
    const result: Array<{ certificate: DeviceCertificatePayload; issuedAt: number; deletedAt?: number }> = [];
    for (const records of index.values()) {
      for (const record of records) {
        const deletedAt = record.deleteMetas.length
          ? Math.min(...record.deleteMetas.map((meta) => entryTrustedTime(meta, now)))
          : undefined;
        result.push({
          certificate: record.cert,
          issuedAt: entryTrustedTime(record.createMeta, now),
          ...(deletedAt !== undefined ? { deletedAt } : {}),
        });
      }
    }
    return result.sort((a, b) => a.issuedAt - b.issuedAt);
  }

  /**
   * Read every `dcert_*` certificate from the `userdirectory` store without
   * materializing that database (whose own trust checks call back into this
   * index). Only `doc_create` entries carry a certificate; deletes withdraw
   * it. Rebuilt when the store head moves, at most every two seconds for
   * stores that cannot report a head.
   */
  private async loadDeviceCertificateIndex(): Promise<Map<string, DeviceCertRecord[]>> {
    if (this.buildingDeviceCertIndex) {
      // Re-entry while building: answer from what is known.
      return this.deviceCertIndex?.byKey ?? new Map();
    }
    const baseTenant = this.tenant as BaseMindooTenant;
    if (typeof baseTenant.getDocStoreForDb !== "function") return new Map();
    let store: ReturnType<BaseMindooTenant["getDocStoreForDb"]>;
    try {
      store = baseTenant.getDocStoreForDb(USER_DIRECTORY_DB_ID);
    } catch {
      return new Map();
    }
    const head = await store.getStoreHead?.().catch(() => undefined);
    const stamp = head ? `${head.epoch}:${head.maxReceiptOrder}` : null;
    const cached = this.deviceCertIndex;
    if (cached && stamp !== null && cached.stamp === stamp) return cached.byKey;
    if (cached && stamp === null && Date.now() - cached.at < 2000) return cached.byKey;

    const build = (async () => {
      const byKey = new Map<string, DeviceCertRecord[]>();
      const isCert = (m: StoreEntryMetadata): boolean => m.docId.startsWith(DEVICE_CERT_DOC_ID_PREFIX);
      const creates = (await store.findEntries("doc_create", null, null)).filter(isCert);
      if (creates.length === 0) return byKey;
      const deletes = (await store.findEntries("doc_delete", null, null)).filter(isCert);
      const entries = await store.getEntries(creates.map((m) => m.id));
      const crypto = this.tenant.getCryptoAdapter();
      for (const entry of entries) {
        try {
          const plaintext = await baseTenant.decryptPayload(entry.encryptedData, entry.decryptionKeyId);
          const cert = asDeviceCertificate(recordFromCreateChangeBytes(plaintext));
          if (!cert || !(await verifyDeviceCertificate(crypto, cert))) continue;
          const createMeta = creates.find((m) => m.id === entry.id) ?? entry;
          const key = normalizePublicKeyPem(cert.deviceSigningPublicKey);
          const list = byKey.get(key) ?? [];
          list.push({
            cert,
            docId: entry.docId,
            createMeta,
            deleteMetas: deletes.filter((m) => m.docId === entry.docId),
          });
          byKey.set(key, list);
        } catch {
          // Not readable here (no $publicinfos) or not a certificate.
        }
      }
      return byKey;
    })();
    this.buildingDeviceCertIndex = build;
    try {
      const byKey = await build;
      this.deviceCertIndex = { stamp, at: Date.now(), byKey };
      return byKey;
    } finally {
      this.buildingDeviceCertIndex = null;
    }
  }

  /**
   * The delegation record of the person whose grant is `grantDocId`
   * (docs/accesscontrol.md §6.11, "Delegation"), or null. Only records the
   * person created themselves count; among several, the highest revision wins.
   */
  async getPersonalShares(grantDocId: string): Promise<PersonalSharesRecord | null> {
    return (await this.loadPersonalSharesIndex()).get(grantDocId) ?? null;
  }

  /**
   * The delegation records that list `delegateGrantDocId` as a delegate: whose
   * mailbox, calendar or contacts this person may sync, and with which right.
   */
  async listPersonalSharesDelegatedTo(delegateGrantDocId: string): Promise<PersonalSharesRecord[]> {
    const index = await this.loadPersonalSharesIndex();
    return [...index.values()].filter((record) =>
      record.delegates.some((delegate) => delegate.grant === delegateGrantDocId && Object.keys(delegate.rights).length > 0),
    );
  }

  /**
   * Read every `pbox_` record from the `userdirectory` store without
   * materializing it, like {@link loadDeviceCertificateIndex}: records are
   * written once, so the `doc_create` holds the whole record; a delete
   * withdraws it.
   */
  private async loadPersonalSharesIndex(): Promise<Map<string, PersonalSharesRecord>> {
    if (this.buildingPersonalSharesIndex) return this.personalSharesIndex?.byGrant ?? new Map();
    const baseTenant = this.tenant as BaseMindooTenant;
    if (typeof baseTenant.getDocStoreForDb !== "function") return new Map();
    let store: ReturnType<BaseMindooTenant["getDocStoreForDb"]>;
    try {
      store = baseTenant.getDocStoreForDb(USER_DIRECTORY_DB_ID);
    } catch {
      return new Map();
    }
    const storeHead = await store.getStoreHead?.().catch(() => undefined);
    const stamp = storeHead ? `${storeHead.epoch}:${storeHead.maxReceiptOrder}` : null;
    const cached = this.personalSharesIndex;
    if (cached && stamp !== null && cached.stamp === stamp) return cached.byGrant;
    if (cached && stamp === null && Date.now() - cached.at < 2000) return cached.byGrant;

    const build = (async () => {
      const byGrant = new Map<string, PersonalSharesRecord>();
      const isShares = (m: StoreEntryMetadata): boolean => m.docId.startsWith(PERSONAL_SHARES_DOC_ID_PREFIX);
      const creates = (await store.findEntries("doc_create", null, null)).filter(isShares);
      if (creates.length === 0) return byGrant;
      const deleted = new Set((await store.findEntries("doc_delete", null, null)).filter(isShares).map((m) => m.docId));
      const live = creates.filter((m) => !deleted.has(m.docId));
      const entries = await store.getEntries(live.map((m) => m.id));
      const now = Date.now();
      const candidates = new Map<string, Array<{ record: PersonalSharesRecord; trustedTime: number; docId: string }>>();
      for (const entry of entries) {
        try {
          const plaintext = await baseTenant.decryptPayload(entry.encryptedData, entry.decryptionKeyId);
          const record = parsePersonalShares(recordFromCreateChangeBytes(plaintext));
          if (!record) continue;
          const meta = live.find((m) => m.id === entry.id) ?? entry;
          const trustedTime = entryTrustedTime(meta, now);
          // Only the person whose grant the record names may publish it.
          const ownerGrant = await this.loadGrantDocument(record.grant);
          const ownerHash = ownerGrant && typeof ownerGrant.username_hash === "string" ? ownerGrant.username_hash : null;
          if (!ownerHash) continue;
          const creatorHash = await this.resolveUsernameHashForSigningKey(entry.createdByPublicKey, trustedTime);
          if (creatorHash !== ownerHash) continue;
          const list = candidates.get(record.grant) ?? [];
          list.push({ record, trustedTime, docId: entry.docId });
          candidates.set(record.grant, list);
        } catch {
          // Not readable here or not a record.
        }
      }
      for (const [grant, list] of candidates) {
        const best = newestPersonalShares(list);
        if (best) byGrant.set(grant, best.record);
      }
      return byGrant;
    })();
    this.buildingPersonalSharesIndex = build;
    try {
      const byGrant = await build;
      this.personalSharesIndex = { stamp, at: Date.now(), byGrant };
      return byGrant;
    } finally {
      this.buildingPersonalSharesIndex = null;
    }
  }

  // ---------------------------------------------------------------------------
  // Guest tickets (docs/accesscontrol.md §6.14)
  // ---------------------------------------------------------------------------

  /**
   * Read every `ptkt_` ticket from the `userdirectory` store. Tickets can be
   * changed by their owner (revoked, new PIN), so the create and all changes
   * are applied; changes signed by anyone but the creator's person are
   * ignored (the server refuses them anyway). Only tickets whose creator was
   * the owner of the target database when writing them are kept.
   */
  private async loadGuestTicketIndex(): Promise<{ byKey: Map<string, GuestTicketInfo>; byId: Map<string, GuestTicketInfo> }> {
    const empty = { byKey: new Map<string, GuestTicketInfo>(), byId: new Map<string, GuestTicketInfo>() };
    if (this.buildingGuestTicketIndex) return this.guestTicketIndex ?? (await this.buildingGuestTicketIndex);
    const baseTenant = this.tenant as BaseMindooTenant;
    if (typeof baseTenant.getDocStoreForDb !== "function") return empty;
    let store: ReturnType<BaseMindooTenant["getDocStoreForDb"]>;
    try {
      store = baseTenant.getDocStoreForDb(USER_DIRECTORY_DB_ID);
    } catch {
      return empty;
    }
    const storeHead = await store.getStoreHead?.().catch(() => undefined);
    const stamp = storeHead ? `${storeHead.epoch}:${storeHead.maxReceiptOrder}` : null;
    const cached = this.guestTicketIndex;
    if (cached && stamp !== null && cached.stamp === stamp) return cached;
    if (cached && stamp === null && Date.now() - cached.at < 2000) return cached;

    const build = (async () => {
      const byKey = new Map<string, GuestTicketInfo>();
      const byId = new Map<string, GuestTicketInfo>();
      const isTicket = (m: StoreEntryMetadata): boolean => m.docId.startsWith(GUEST_TICKET_DOC_ID_PREFIX);
      const creates = (await store.findEntries("doc_create", null, null)).filter(isTicket);
      if (creates.length === 0) return { byKey, byId };
      const deleted = new Set((await store.findEntries("doc_delete", null, null)).filter(isTicket).map((m) => m.docId));
      const now = Date.now();
      for (const createMeta of creates) {
        try {
          const metas = await store.findNewEntriesForDoc([], createMeta.docId);
          const createTrusted = entryTrustedTime(createMeta, now);
          const creatorHash = await this.resolveUsernameHashForSigningKey(createMeta.createdByPublicKey, createTrusted);
          if (!creatorHash) continue;
          const changeMetas: StoreEntryMetadata[] = [];
          for (const meta of metas) {
            if (meta.entryType !== "doc_change") continue;
            const signerHash = await this.resolveUsernameHashForSigningKey(meta.createdByPublicKey, entryTrustedTime(meta, now));
            if (signerHash === creatorHash) changeMetas.push(meta);
          }
          const entries = await store.getEntries([createMeta.id, ...changeMetas.map((m) => m.id)]);
          const createEntry = entries.find((e) => e.id === createMeta.id);
          if (!createEntry) continue;
          const createBytes = await baseTenant.decryptPayload(createEntry.encryptedData, createEntry.decryptionKeyId);
          const changeBytes: Uint8Array[] = [];
          for (const entry of entries) {
            if (entry.id === createMeta.id) continue;
            changeBytes.push(await baseTenant.decryptPayload(entry.encryptedData, entry.decryptionKeyId));
          }
          let data: Record<string, unknown> | null = null;
          try {
            const [doc] = Automerge.applyChanges(Automerge.init<Record<string, unknown>>(), [createBytes, ...changeBytes]);
            data = JSON.parse(JSON.stringify(doc)) as Record<string, unknown>;
          } catch {
            try {
              const [doc] = Automerge.applyChanges(Automerge.load<Record<string, unknown>>(createBytes), changeBytes);
              data = JSON.parse(JSON.stringify(doc)) as Record<string, unknown>;
            } catch {
              data = recordFromCreateChangeBytes(createBytes);
            }
          }
          const record = parseGuestTicket(data);
          if (!record || createMeta.docId !== `${GUEST_TICKET_DOC_ID_PREFIX}${record.ticketId}`) continue;
          const head = await this.getDirectoryStateHead();
          if (guestTicketRecordProblem(record, head.defaultPolicy?.personalDatabasePrefixes ?? [])) continue;
          const owner =
            record.mode === "knock"
              ? await this.knockTicketIssuer(record.dbId, createMeta.createdByPublicKey, createTrusted)
              : await this.guestTicketOwner(record.dbId, createMeta.createdByPublicKey, createTrusted);
          if (!owner) continue;
          const info: GuestTicketInfo = {
            ticketId: record.ticketId,
            docId: createMeta.docId,
            record,
            creatorSigningKey: createMeta.createdByPublicKey,
            createdAtTrusted: createTrusted,
            owner,
            deleted: deleted.has(createMeta.docId),
          };
          const key = normalizeGuestTicketKey(record.publicKey);
          // A key belongs to one ticket; a second document claiming it counts for nothing.
          if (byKey.has(key)) continue;
          byKey.set(key, info);
          byId.set(record.ticketId, info);
        } catch {
          // Not readable here or not a ticket.
        }
      }
      return { byKey, byId };
    })();
    this.buildingGuestTicketIndex = build;
    try {
      const result = await build;
      this.guestTicketIndex = { stamp, at: Date.now(), ...result };
      return result;
    } finally {
      this.buildingGuestTicketIndex = null;
    }
  }

  /**
   * The owner of `dbId` if `signingKey` acts for them at `trustedTime`: a
   * device (or certified device) of the person whose grant the personal
   * database is named after, a member of a team database's group, or, for a
   * shared ticket database (`gfolders_<name>`), a member who may read it. Null
   * otherwise.
   */
  private async guestTicketOwner(
    dbId: string,
    signingKey: string,
    trustedTime: number,
  ): Promise<{ prefix: string; grantDocId: string } | null> {
    if (isSharedGuestTicketDatabase(dbId)) {
      return (await this.memberCanReadDatabase(dbId, signingKey, trustedTime)) ? { prefix: "", grantDocId: dbId } : null;
    }
    const head = await this.getDirectoryStateHead();
    const owner = personalDatabaseOwner(dbId, head.defaultPolicy?.personalDatabasePrefixes ?? []);
    if (!owner) return null;
    if (isTeamDatabasePrefix(owner.prefix)) {
      const group = await this.teamMailboxGroup(owner.grantDocId);
      if (!group) return null;
      const identity = await this.identitySetForSigningKey(signingKey, head, { trustedTime });
      return identity.groups.map((name) => this.normalizeGroupName(name)).includes(group) ? owner : null;
    }
    const grant = await this.loadGrantDocument(owner.grantDocId);
    const ownerHash = grant && typeof grant.username_hash === "string" ? grant.username_hash : null;
    if (!ownerHash) return null;
    const signerHash = await this.resolveUsernameHashForSigningKey(signingKey, trustedTime);
    return signerHash === ownerHash ? owner : null;
  }

  /** A ticket by id (also revoked or expired ones), or null. */
  async getGuestTicket(ticketId: string): Promise<GuestTicketInfo | null> {
    return (await this.loadGuestTicketIndex()).byId.get(ticketId) ?? null;
  }

  /**
   * The ticket whose key is `signingKey` (also revoked or expired ones), or
   * null. Readers use it to show who delivered a document ("via secured link,
   * PIN confirmed", the ticket's display name and id).
   */
  async getGuestTicketForSigningKey(signingKey: string): Promise<GuestTicketInfo | null> {
    return (await this.loadGuestTicketIndex()).byKey.get(normalizeGuestTicketKey(signingKey)) ?? null;
  }

  /**
   * Whether `signingKey` acts for the owner of ticket `ticketId` now: a device
   * of the person whose database it opens, or a member of the team. The sync
   * server shows a ticket's lock and usage only to them.
   */
  async isGuestTicketOwner(ticketId: string, signingKey: string): Promise<boolean> {
    const info = await this.getGuestTicket(ticketId);
    if (!info) return false;
    if (info.record.mode === "knock") {
      // A knock ticket belongs to the call's database: everyone who can read it sees its state.
      return !!(await this.knockTicketIssuer(info.record.dbId, signingKey, Number.MAX_SAFE_INTEGER));
    }
    return !!(await this.guestTicketOwner(info.record.dbId, signingKey, Number.MAX_SAFE_INTEGER));
  }

  /**
   * Whether `signingKey` is a current member's device that may read `dbId` at
   * `trustedTime`: who may issue knock tickets and admissions for a call in
   * that database (§6.15). Returned like {@link guestTicketOwner} so a ticket
   * records where it belongs: here the database itself.
   */
  private async knockTicketIssuer(
    dbId: string,
    signingKey: string,
    trustedTime: number,
  ): Promise<{ prefix: string; grantDocId: string } | null> {
    return (await this.memberCanReadDatabase(dbId, signingKey, trustedTime)) ? { prefix: "", grantDocId: dbId } : null;
  }

  /** A member (not an unknown or revoked key) whose read on `dbId` is allowed at `trustedTime`. */
  private async memberCanReadDatabase(dbId: string, signingKey: string, trustedTime: number): Promise<boolean> {
    const usernameHash = await this.resolveUsernameHashForSigningKey(signingKey, trustedTime);
    if (!usernameHash) return false;
    const decision = await this.evaluateAccessForSigningKey({ op: "doc_read", dbid: dbId, signingKey, trustedTime });
    return decision.allowed;
  }

  /** The tickets the current user's person wrote, optionally only those for `dbId`. */
  async listGuestTickets(options?: { dbId?: string }): Promise<GuestTicketInfo[]> {
    const me = await this.tenant.getCurrentUserId();
    const myHash = await this.resolveUsernameHashForSigningKey(me.userSigningPublicKey, Number.MAX_SAFE_INTEGER);
    const result: GuestTicketInfo[] = [];
    for (const info of (await this.loadGuestTicketIndex()).byId.values()) {
      if (options?.dbId && info.record.dbId !== options.dbId) continue;
      const creatorHash = await this.resolveUsernameHashForSigningKey(info.creatorSigningKey, info.createdAtTrusted);
      const isMine = signingKeysEqual(info.creatorSigningKey, me.userSigningPublicKey) || (!!myHash && creatorHash === myHash);
      // Team tickets: every current member of the team sees them (shared ticket databases: everyone who reads it).
      const teamMember =
        info.record.mode === "knock"
          ? !!(await this.knockTicketIssuer(info.record.dbId, me.userSigningPublicKey, Number.MAX_SAFE_INTEGER))
          : isTeamDatabasePrefix(info.owner.prefix) || isSharedGuestTicketDatabase(info.record.dbId)
            ? !!(await this.guestTicketOwner(info.record.dbId, me.userSigningPublicKey, Number.MAX_SAFE_INTEGER))
            : false;
      if (isMine || teamMember) result.push(info);
    }
    return result.sort((a, b) => b.createdAtTrusted - a.createdAtTrusted);
  }

  /**
   * Whether a ticket is usable now (the server's check before it lets a guest
   * sign in or sync): not revoked or deleted, not expired by `now`, its writer
   * still acts for the owner of the target database, the tenant's
   * `guestTickets` policy allows it and its lifetime is within the policy's
   * limit. The PIN and the lock are the server's (it keeps their state).
   */
  async evaluateGuestTicket(
    signingKey: string,
    now: number = Date.now(),
  ): Promise<
    | { ok: true; ticket: GuestTicketInfo; limits: { maxDocs: number; maxUses: number; maxBytes: number } }
    | { ok: false; reason: string; ticket?: GuestTicketInfo }
  > {
    const ticket = await this.getGuestTicketForSigningKey(signingKey);
    if (!ticket) return { ok: false, reason: "unknown guest ticket" };
    const { record } = ticket;
    if (ticket.deleted || record.revoked) return { ok: false, reason: "the guest ticket was revoked", ticket };
    if (now >= record.expiresAt) return { ok: false, reason: "the guest ticket expired", ticket };
    const head = await this.getDirectoryStateHead();
    const policy = head.defaultPolicy;
    if (record.mode === "knock") {
      if ((policy?.guestMeetings ?? "members") === "off") {
        return { ok: false, reason: "guests in calls are switched off in this tenant", ticket };
      }
      if (record.purpose === "chat" && (policy?.guestChats ?? "off") !== "members") {
        return { ok: false, reason: "external people in chats are switched off in this tenant", ticket };
      }
      if (record.validFrom !== undefined && now < record.validFrom) {
        return { ok: false, reason: "the guest ticket is not valid yet", ticket };
      }
      if (!(await this.knockTicketIssuer(record.dbId, ticket.creatorSigningKey, Number.MAX_SAFE_INTEGER))) {
        return { ok: false, reason: "the guest ticket's issuer can no longer read the database", ticket };
      }
      const maxLifetimeMs = policy?.guestTicketLimits?.maxLifetimeMs ?? DEFAULT_GUEST_TICKET_LIMITS.maxLifetimeMs;
      if (record.expiresAt - ticket.createdAtTrusted > maxLifetimeMs) {
        return { ok: false, reason: "the guest ticket's lifetime exceeds the tenant limit", ticket };
      }
      return {
        ok: true,
        ticket,
        limits: { maxDocs: 0, maxUses: record.maxUses ?? DEFAULT_KNOCK_TICKET_MAX_USES, maxBytes: 0 },
      };
    }
    const mode = policy?.guestTickets ?? "off";
    if (mode === "off") return { ok: false, reason: "guest tickets are switched off in this tenant", ticket };
    if (!(await this.guestTicketOwner(record.dbId, ticket.creatorSigningKey, Number.MAX_SAFE_INTEGER))) {
      return { ok: false, reason: "the guest ticket's owner no longer has the database", ticket };
    }
    if (mode === "rules") {
      const decision = await this.evaluateAccessForSigningKey({
        op: record.mode === "deposit" ? "doc_deposit" : "doc_read",
        dbid: record.dbId,
        signingKey: ticket.creatorSigningKey,
        trustedTime: Number.MAX_SAFE_INTEGER,
      });
      if (!decision.allowed || decision.matchedRuleId === undefined) {
        return { ok: false, reason: "no rule lets this member issue guest tickets", ticket };
      }
    }
    const maxLifetimeMs = policy?.guestTicketLimits?.maxLifetimeMs ?? DEFAULT_GUEST_TICKET_LIMITS.maxLifetimeMs;
    if (record.expiresAt - ticket.createdAtTrusted > maxLifetimeMs) {
      return { ok: false, reason: "the guest ticket's lifetime exceeds the tenant limit", ticket };
    }
    const policyMaxBytes = policy?.guestTicketLimits?.maxBytes ?? DEFAULT_GUEST_TICKET_LIMITS.maxBytes;
    return {
      ok: true,
      ticket,
      limits: {
        maxDocs: record.maxDocs ?? 1,
        maxUses: record.maxUses ?? 1,
        maxBytes: Math.min(record.maxBytes ?? policyMaxBytes, policyMaxBytes),
      },
    };
  }

  /**
   * Whether `entry` in `dbId` is one a deposit ticket wrote: signed by a
   * ticket's key, a sealed `doc_create` or attachment chunk under the
   * ticket's prefix in its database. Structure only; whether the ticket was
   * valid when the entry was deposited is the server's check at that time.
   * Lets readers and other servers trust these entries like grant-signed ones
   * (they never count as anything but a delivery).
   */
  async isGuestTicketEntry(
    entry: { createdByPublicKey: string; entryType: string; docId: string; decryptionKeyId?: string; receivedAt?: number },
    dbId: string,
  ): Promise<boolean> {
    const ticket = await this.getGuestTicketForSigningKey(entry.createdByPublicKey);
    if (ticket) return isGuestTicketEntryShape(ticket.record, entry, dbId);
    // A guest with chat rights (§6.15) wrote it: only its own documents, under
    // the chat's key series, while the admission lasted.
    let admission = await this.getGuestAdmissionForSigningKey(entry.createdByPublicKey);
    if (!admission && this.buildingGuestAdmissionIndex) {
      // The index is being rebuilt (a new admission arrived) and the lookup got
      // the previous one: wait for the new one before calling the entry untrusted.
      await this.buildingGuestAdmissionIndex.catch(() => undefined);
      admission = this.guestAdmissionIndex?.byKey.get(normalizeGuestTicketKey(entry.createdByPublicKey)) ?? null;
    }
    return !!admission && isGuestChatEntryShape(admission, entry, dbId);
  }

  /**
   * Access of a ticket key to `dbid` (the sync server's gate): deposit into
   * its mailbox, or read-only access to its one document. Null when
   * `signingKey` is not a ticket key.
   */
  private async evaluateGuestTicketAccessMode(input: {
    dbid: string;
    signingKey: string;
  }): Promise<{
    mode: "read" | "deposit" | "none";
    readOnly?: boolean;
    maxRecipients?: number;
    docIdPrefixes?: string[];
    guestTicket?: GuestTicketAccess;
    reason: string;
  } | null> {
    const index = await this.loadGuestTicketIndex();
    if (!index.byKey.has(normalizeGuestTicketKey(input.signingKey))) return null;
    const evaluation = await this.evaluateGuestTicket(input.signingKey);
    if (!evaluation.ok) return { mode: "none", reason: evaluation.reason };
    const { record } = evaluation.ticket;
    if (record.dbId !== input.dbid) return { mode: "none", reason: "a guest ticket opens one database only" };
    if (record.mode === "knock") return { mode: "none", reason: "a knock ticket opens no documents" };
    if (record.mode === "deposit") {
      return {
        mode: "deposit",
        maxRecipients: 1,
        docIdPrefixes: [guestTicketDepositPrefix(record.ticketId)],
        guestTicket: {
          ticketId: record.ticketId,
          mode: "deposit",
          maxDocs: evaluation.limits.maxDocs,
          maxBytes: evaluation.limits.maxBytes,
        },
        reason: "guest ticket (deposit)",
      };
    }
    return {
      mode: "read",
      readOnly: true,
      guestTicket: { ticketId: record.ticketId, mode: "read", docId: record.docId! },
      reason: "guest ticket (read one document)",
    };
  }

  /**
   * Issue a guest ticket for one of the current user's databases
   * (docs/accesscontrol.md §6.14). Generates the ticket's key pair, hashes the
   * PIN (Argon2id) and writes `ptkt_<ticketId>` into `userdirectory`
   * (`$publicinfos`). Push `userdirectory` afterwards so the server knows the
   * ticket. The private key is returned once and never stored: it goes into
   * the link for the guest; the PIN goes to them over another channel.
   */
  async createGuestTicket(input: {
    mode: GuestTicketMode;
    /** `mmail_<grant>` / `tmail_<id>` / `gfolders_<name>` for deposit, any database of the owner (or a shared ticket database) for read. */
    dbId: string;
    /** Read: the one document. */
    docId?: string;
    displayName: string;
    /** Required for deposit and read tickets; optional for knock tickets. */
    pin?: string;
    pinKind?: GuestTicketPinKind;
    pinHint?: string;
    expiresAt: number;
    /** Knock: not usable before this time. */
    validFrom?: number;
    /** Knock: the inviter's longest call, for the guest's page. */
    maxCallMs?: number;
    /** Knock: `"chat"` invites an external person into one chat (§6.16, PIN required). */
    purpose?: "chat";
    maxDocs?: number;
    maxUses?: number;
    maxBytes?: number;
    /** Read and deposit: days a browser may stay signed in without the PIN (1 to 30). */
    rememberDays?: number;
    /** Argon2id parameters (tests use smaller ones). */
    pinParams?: Partial<Argon2idParams>;
    /**
     * Bring your own ticket key (Ed25519 SPKI PEM), e.g. one made on another
     * device; then no private key is returned.
     */
    publicKey?: string;
  }): Promise<{
    ticketId: string;
    docId: string;
    record: GuestTicketRecord;
    /** SPKI PEM. */
    publicKey: string;
    /** PKCS#8 of the Ed25519 private key, base64url (no padding): for the link fragment. Absent with `input.publicKey`. */
    privateKeyPkcs8?: string;
  }> {
    const me = await this.tenant.getCurrentUserId();
    const head = await this.getDirectoryStateHead();
    if (input.mode === "knock") {
      if (!(await this.knockTicketIssuer(input.dbId, me.userSigningPublicKey, Number.MAX_SAFE_INTEGER))) {
        throw new Error(`createGuestTicket: the current user cannot read "${input.dbId}"`);
      }
      if ((head.defaultPolicy?.guestMeetings ?? "members") === "off") {
        throw new Error("createGuestTicket: guests in calls are switched off in this tenant");
      }
      if (input.purpose === "chat") {
        if ((head.defaultPolicy?.guestChats ?? "off") !== "members") {
          throw new Error("createGuestTicket: external people in chats are switched off in this tenant");
        }
        if (!input.pin) throw new Error("createGuestTicket: chat invitations need a PIN");
      }
    } else {
      if (!(await this.guestTicketOwner(input.dbId, me.userSigningPublicKey, Number.MAX_SAFE_INTEGER))) {
        throw new Error(`createGuestTicket: "${input.dbId}" is not a database of the current user`);
      }
      const mode = head.defaultPolicy?.guestTickets ?? "off";
      if (mode === "off") throw new Error("createGuestTicket: guest tickets are switched off in this tenant");
      if (!input.pin) throw new Error("createGuestTicket: the PIN is required");
    }
    const limits = head.defaultPolicy?.guestTicketLimits ?? {};
    const maxLifetimeMs = limits.maxLifetimeMs ?? DEFAULT_GUEST_TICKET_LIMITS.maxLifetimeMs;
    if (input.expiresAt - Date.now() > maxLifetimeMs) {
      throw new Error(`createGuestTicket: the tenant allows tickets for at most ${Math.floor(maxLifetimeMs / 86400000)} days`);
    }
    const policyMaxBytes = limits.maxBytes ?? DEFAULT_GUEST_TICKET_LIMITS.maxBytes;
    if (input.maxBytes !== undefined && input.maxBytes > policyMaxBytes) {
      throw new Error(`createGuestTicket: the tenant allows at most ${policyMaxBytes} bytes per ticket`);
    }
    const crypto = this.tenant.getCryptoAdapter();
    const subtle = crypto.getSubtle();
    let publicKey: string;
    let privateKeyPkcs8: string | undefined;
    if (input.publicKey) {
      publicKey = input.publicKey;
    } else {
      const keyPair = (await subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
      publicKey = guestTicketPem(new Uint8Array(await subtle.exportKey("spki", keyPair.publicKey)));
      privateKeyPkcs8 = base64UrlNoPad(new Uint8Array(await subtle.exportKey("pkcs8", keyPair.privateKey)));
    }
    if ((await this.getGuestTicketForSigningKey(publicKey)) || (await this.getUserBySigningPublicKey(publicKey))) {
      throw new Error("createGuestTicket: this key is already in use");
    }
    // 20 characters of [a-z0-9] (~103 bits; the modulo bias is irrelevant for an id).
    const ticketId = Array.from(crypto.getRandomValues(new Uint8Array(20)), (b) => GUEST_TICKET_ID_ALPHABET[b % 36]).join("");
    const record: GuestTicketRecord = {
      form: GUEST_TICKET_FORM,
      ticketId,
      mode: input.mode,
      publicKey,
      dbId: input.dbId,
      ...(input.mode === "deposit" ? { docIdPrefix: guestTicketDepositPrefix(ticketId), maxDocs: input.maxDocs ?? 1 } : {}),
      ...(input.mode !== "knock" && input.rememberDays !== undefined ? { rememberDays: input.rememberDays } : {}),
      ...(input.mode === "read" ? { docId: input.docId, maxUses: input.maxUses ?? 1 } : {}),
      ...(input.mode === "knock"
        ? {
            maxUses: input.maxUses ?? DEFAULT_KNOCK_TICKET_MAX_USES,
            ...(input.validFrom !== undefined ? { validFrom: input.validFrom } : {}),
            ...(input.maxCallMs !== undefined ? { maxCallMs: input.maxCallMs } : {}),
            ...(input.purpose ? { purpose: input.purpose } : {}),
          }
        : {}),
      ...(input.maxBytes !== undefined ? { maxBytes: input.maxBytes } : {}),
      expiresAt: input.expiresAt,
      ...(input.pin
        ? { pin: hashGuestTicketPin(input.pin, (n) => crypto.getRandomValues(new Uint8Array(n)), input.pinParams) }
        : {}),
      ...(input.pinKind ? { pinKind: input.pinKind } : {}),
      ...(input.pinHint ? { pinHint: input.pinHint } : {}),
      displayName: input.displayName,
      revoked: false,
      createdAt: Date.now(),
    };
    const problem = guestTicketRecordProblem(record, head.defaultPolicy?.personalDatabasePrefixes ?? []);
    if (problem) throw new Error(`createGuestTicket: ${problem}`);
    const docId = `${GUEST_TICKET_DOC_ID_PREFIX}${ticketId}`;
    const db = await this.tenant.openDB(USER_DIRECTORY_DB_ID);
    await db.createDocument({
      id: docId,
      assumeUniqueId: true,
      decryptionKeyId: PUBLIC_INFOS_KEY_ID,
      initialValues: JSON.parse(JSON.stringify(record)) as Record<string, unknown>,
    });
    return { ticketId, docId, record, publicKey, ...(privateKeyPkcs8 ? { privateKeyPkcs8 } : {}) };
  }

  /** Revoke a ticket of the current user's (sets `revoked`; push `userdirectory` afterwards). */
  async revokeGuestTicket(ticketId: string): Promise<void> {
    await this.changeOwnGuestTicket(ticketId, (data) => {
      data.revoked = true;
    });
  }

  /**
   * Give a ticket a new PIN, e.g. after the server locked it for wrong PINs:
   * the lock belongs to the PIN hash, so a new hash starts with no failed
   * attempts. Push `userdirectory` afterwards.
   */
  async setGuestTicketPin(
    ticketId: string,
    pin: string,
    options?: { pinKind?: GuestTicketPinKind; pinHint?: string; pinParams?: Partial<Argon2idParams> },
  ): Promise<void> {
    const crypto = this.tenant.getCryptoAdapter();
    const hash = hashGuestTicketPin(pin, (n) => crypto.getRandomValues(new Uint8Array(n)), options?.pinParams);
    await this.changeOwnGuestTicket(ticketId, (data) => {
      data.pin = JSON.parse(JSON.stringify(hash));
      if (options?.pinKind) data.pinKind = options.pinKind;
      if (options?.pinHint !== undefined) data.pinHint = options.pinHint;
    });
  }

  private async changeOwnGuestTicket(ticketId: string, mutate: (data: Record<string, unknown>) => void): Promise<void> {
    if (!GUEST_TICKET_ID_REGEX.test(ticketId)) throw new Error(`guest ticket: invalid id "${ticketId}"`);
    const db = await this.tenant.openDB(USER_DIRECTORY_DB_ID);
    await db.syncStoreChanges();
    const docId = `${GUEST_TICKET_DOC_ID_PREFIX}${ticketId}`;
    const doc = await db.getDocument(docId);
    const create = (await db.getStore().findNewEntriesForDoc([], docId)).find((m) => m.entryType === "doc_create");
    const me = await this.tenant.getCurrentUserId();
    const myHash = await this.resolveUsernameHashForSigningKey(me.userSigningPublicKey, Number.MAX_SAFE_INTEGER);
    const creatorHash = create
      ? await this.resolveUsernameHashForSigningKey(create.createdByPublicKey, entryTrustedTime(create, Date.now()))
      : null;
    if (!create || !myHash || creatorHash !== myHash) {
      throw new Error("guest ticket: only the person who issued a ticket can change it");
    }
    await db.changeDoc(doc, (d) => {
      mutate(d.getData() as Record<string, unknown>);
    });
  }

  // ---------------------------------------------------------------------------
  // Guest admissions (docs/accesscontrol.md §6.15)
  // ---------------------------------------------------------------------------

  /**
   * Read every `pgst_` admission and `pgrv_` revocation from `userdirectory`.
   * Admissions are written once. One counts only if its writer was a member
   * who could read the call's database at the time and the knock ticket it
   * names is for that database. A revocation counts if its writer is a member
   * who can read that database (anyone who may be in the call may put a guest
   * out), or if the admission document was deleted.
   */
  private async loadGuestAdmissionIndex(): Promise<{ byKey: Map<string, GuestAdmissionInfo>; byId: Map<string, GuestAdmissionInfo> }> {
    const empty = { byKey: new Map<string, GuestAdmissionInfo>(), byId: new Map<string, GuestAdmissionInfo>() };
    if (this.buildingGuestAdmissionIndex) return this.guestAdmissionIndex ?? (await this.buildingGuestAdmissionIndex);
    const baseTenant = this.tenant as BaseMindooTenant;
    if (typeof baseTenant.getDocStoreForDb !== "function") return empty;
    let store: ReturnType<BaseMindooTenant["getDocStoreForDb"]>;
    try {
      store = baseTenant.getDocStoreForDb(USER_DIRECTORY_DB_ID);
    } catch {
      return empty;
    }
    const storeHead = await store.getStoreHead?.().catch(() => undefined);
    const stamp = storeHead ? `${storeHead.epoch}:${storeHead.maxReceiptOrder}` : null;
    const cached = this.guestAdmissionIndex;
    if (cached && stamp !== null && cached.stamp === stamp) return cached;
    if (cached && stamp === null && Date.now() - cached.at < 2000) return cached;

    const build = (async () => {
      const byKey = new Map<string, GuestAdmissionInfo>();
      const byId = new Map<string, GuestAdmissionInfo>();
      const isAdmission = (m: StoreEntryMetadata): boolean => m.docId.startsWith(GUEST_ADMISSION_DOC_ID_PREFIX);
      const isRevocation = (m: StoreEntryMetadata): boolean => m.docId.startsWith(GUEST_ADMISSION_REVOCATION_DOC_ID_PREFIX);
      const allCreates = await store.findEntries("doc_create", null, null);
      const creates = allCreates.filter(isAdmission);
      if (creates.length === 0) return { byKey, byId };
      const revocationCreates = allCreates.filter(isRevocation);
      const isExtension = (m: StoreEntryMetadata): boolean => m.docId.startsWith(GUEST_ADMISSION_EXTENSION_DOC_ID_PREFIX);
      const extensionCreates = allCreates.filter(isExtension);
      const deleted = new Set((await store.findEntries("doc_delete", null, null)).filter(isAdmission).map((m) => m.docId));
      const now = Date.now();
      const decrypt = async (ids: string[]) => {
        const out = new Map<string, Record<string, unknown> | null>();
        for (const entry of await store.getEntries(ids)) {
          try {
            out.set(entry.id, recordFromCreateChangeBytes(await baseTenant.decryptPayload(entry.encryptedData, entry.decryptionKeyId)));
          } catch {
            out.set(entry.id, null);
          }
        }
        return out;
      };
      const admissionData = await decrypt(creates.map((m) => m.id));
      for (const createMeta of creates) {
        try {
          const record = parseGuestAdmission(admissionData.get(createMeta.id));
          if (!record || createMeta.docId !== `${GUEST_ADMISSION_DOC_ID_PREFIX}${record.admissionId}`) continue;
          if (guestAdmissionRecordProblem(record)) continue;
          const createTrusted = entryTrustedTime(createMeta, now);
          if (!(await this.memberCanReadDatabase(record.dbId, createMeta.createdByPublicKey, createTrusted))) continue;
          const ticket = await this.getGuestTicket(record.ticketId);
          if (!ticket || ticket.record.mode !== "knock" || ticket.record.dbId !== record.dbId) continue;
          const chatInvitation = ticket.record.purpose === "chat";
          const info: GuestAdmissionInfo = {
            admissionId: record.admissionId,
            docId: createMeta.docId,
            record,
            admittedBySigningKey: createMeta.createdByPublicKey,
            createdAtTrusted: createTrusted,
            revoked: deleted.has(createMeta.docId),
            validSince: createTrusted,
            maxLifetimeMs: guestAdmissionMaxLifetime(record.rights, chatInvitation),
            ...(chatInvitation ? { chatInvitation: true } : {}),
          };
          const key = normalizeGuestTicketKey(record.guestSigningKey);
          // A guest key belongs to one admission; a later document claiming it counts for nothing.
          if (byKey.has(key)) continue;
          byKey.set(key, info);
          byId.set(record.admissionId, info);
        } catch {
          // Not readable here or not an admission.
        }
      }
      if (revocationCreates.length > 0) {
        const revocationData = await decrypt(revocationCreates.map((m) => m.id));
        for (const meta of revocationCreates) {
          const revocation = parseGuestAdmissionRevocation(revocationData.get(meta.id));
          const info = revocation ? byId.get(revocation.admissionId) : undefined;
          if (!info || info.revoked) continue;
          if (!meta.docId.startsWith(`${GUEST_ADMISSION_REVOCATION_DOC_ID_PREFIX}${info.admissionId}`)) continue;
          if (await this.memberCanReadDatabase(info.record.dbId, meta.createdByPublicKey, entryTrustedTime(meta, now))) {
            info.revoked = true;
          }
        }
      }
      if (extensionCreates.length > 0) {
        // The latest extension a member who can read the database wrote moves the end.
        const extensionData = await decrypt(extensionCreates.map((m) => m.id));
        const ordered = [...extensionCreates].sort((a, b) => entryTrustedTime(a, now) - entryTrustedTime(b, now));
        for (const meta of ordered) {
          const extension = parseGuestAdmissionExtension(extensionData.get(meta.id));
          const info = extension ? byId.get(extension.admissionId) : undefined;
          if (!extension || !info) continue;
          if (!meta.docId.startsWith(`${GUEST_ADMISSION_EXTENSION_DOC_ID_PREFIX}${info.admissionId}_`)) continue;
          const at = entryTrustedTime(meta, now);
          if (at < (info.validSince ?? info.createdAtTrusted)) continue;
          if (!(await this.memberCanReadDatabase(info.record.dbId, meta.createdByPublicKey, at))) continue;
          info.record = { ...info.record, expiresAt: extension.expiresAt };
          info.validSince = at;
        }
      }
      return { byKey, byId };
    })();
    this.buildingGuestAdmissionIndex = build;
    try {
      const result = await build;
      this.guestAdmissionIndex = { stamp, at: Date.now(), ...result };
      return result;
    } finally {
      this.buildingGuestAdmissionIndex = null;
    }
  }

  /** An admission by id (also revoked or expired ones), or null. */
  async getGuestAdmission(admissionId: string): Promise<GuestAdmissionInfo | null> {
    return (await this.loadGuestAdmissionIndex()).byId.get(admissionId) ?? null;
  }

  /** The admission of a guest key (also revoked or expired ones), or null. */
  async getGuestAdmissionForSigningKey(signingKey: string): Promise<GuestAdmissionInfo | null> {
    return (await this.loadGuestAdmissionIndex()).byKey.get(normalizeGuestTicketKey(signingKey)) ?? null;
  }

  /**
   * Whether the guest key `signingKey` may be in a call now (the sync server's
   * and the media gateway's check): admitted, not revoked, not expired, the
   * member who let them in can still read the database and the tenant allows
   * guests in calls.
   */
  async evaluateGuestAdmission(
    signingKey: string,
    now: number = Date.now(),
  ): Promise<{ ok: true; admission: GuestAdmissionInfo; access: GuestAdmissionAccess } | { ok: false; reason: string; admission?: GuestAdmissionInfo }> {
    const admission = await this.getGuestAdmissionForSigningKey(signingKey);
    if (!admission) return { ok: false, reason: "unknown guest" };
    const { record } = admission;
    if (admission.revoked) return { ok: false, reason: "the guest was put out of the call", admission };
    if (now >= record.expiresAt) return { ok: false, reason: "the guest's admission expired", admission };
    if (now >= guestAdmissionEnd(admission)) return { ok: false, reason: "the guest's admission lasts too long", admission };
    const head = await this.getDirectoryStateHead();
    if ((head.defaultPolicy?.guestMeetings ?? "members") === "off") {
      return { ok: false, reason: "guests in calls are switched off in this tenant", admission };
    }
    if (admission.chatInvitation && (head.defaultPolicy?.guestChats ?? "off") !== "members") {
      return { ok: false, reason: "external people in chats are switched off in this tenant", admission };
    }
    if (!(await this.memberCanReadDatabase(record.dbId, admission.admittedBySigningKey, Number.MAX_SAFE_INTEGER))) {
      return { ok: false, reason: "the member who let the guest in can no longer read the database", admission };
    }
    return {
      ok: true,
      admission,
      access: {
        admissionId: record.admissionId,
        dbId: record.dbId,
        rights: [...record.rights],
        ...(record.readFrom !== undefined ? { readFrom: record.readFrom } : {}),
        ...(record.chat ? { chat: { ...record.chat, readPrefixes: [...record.chat.readPrefixes] } } : {}),
        guestEncryptionKey: record.guestEncryptionKey,
      },
    };
  }

  /**
   * Let a guest who knocked into a call (§6.15): writes `pgst_<admissionId>`
   * into `userdirectory` (`$publicinfos`). The current user must be able to
   * read the call's database. Push `userdirectory` afterwards, then answer
   * the guest; the server and the media gateway accept the guest's key once
   * they have the admission.
   */
  async createGuestAdmission(input: {
    ticketId: string;
    guestSigningKey: string;
    guestEncryptionKey: string;
    /** Default `["call"]`. */
    rights?: GuestAdmissionRight[];
    readFrom?: number;
    /**
     * With chat rights: the chat's group document and the prefixes of the
     * documents to read; `writePrefix` (with `chatWrite`) is the start of the
     * guest's own document ids, the admission id and `_` are appended.
     */
    chat?: { groupDocId: string; readPrefixes: string[]; writePrefix?: string };
    /** Default: in 12 hours. At most 24 hours, with chat rights 31 days. */
    expiresAt?: number;
  }): Promise<{ admissionId: string; docId: string; record: GuestAdmissionRecord }> {
    const ticket = await this.getGuestTicket(input.ticketId);
    if (!ticket || ticket.record.mode !== "knock") throw new Error("createGuestAdmission: unknown knock ticket");
    const me = await this.tenant.getCurrentUserId();
    if (!(await this.memberCanReadDatabase(ticket.record.dbId, me.userSigningPublicKey, Number.MAX_SAFE_INTEGER))) {
      throw new Error(`createGuestAdmission: the current user cannot read "${ticket.record.dbId}"`);
    }
    const head = await this.getDirectoryStateHead();
    if ((head.defaultPolicy?.guestMeetings ?? "members") === "off") {
      throw new Error("createGuestAdmission: guests in calls are switched off in this tenant");
    }
    const chatInvitation = ticket.record.purpose === "chat";
    if (chatInvitation && (head.defaultPolicy?.guestChats ?? "off") !== "members") {
      throw new Error("createGuestAdmission: external people in chats are switched off in this tenant");
    }
    if (
      (await this.getGuestAdmissionForSigningKey(input.guestSigningKey)) ||
      (await this.getGuestTicketForSigningKey(input.guestSigningKey)) ||
      (await this.getUserBySigningPublicKey(input.guestSigningKey))
    ) {
      throw new Error("createGuestAdmission: this key is already in use");
    }
    const now = Date.now();
    const crypto = this.tenant.getCryptoAdapter();
    const admissionId = Array.from(crypto.getRandomValues(new Uint8Array(20)), (b) => GUEST_TICKET_ID_ALPHABET[b % 36]).join("");
    const rights: GuestAdmissionRight[] = input.rights && input.rights.length > 0 ? [...new Set(input.rights)] : ["call"];
    const record: GuestAdmissionRecord = {
      form: GUEST_ADMISSION_FORM,
      admissionId,
      ticketId: input.ticketId,
      dbId: ticket.record.dbId,
      guestSigningKey: input.guestSigningKey,
      guestEncryptionKey: input.guestEncryptionKey,
      rights,
      ...(input.readFrom !== undefined ? { readFrom: input.readFrom } : {}),
      ...(input.chat
        ? {
            chat: {
              groupDocId: input.chat.groupDocId,
              readPrefixes: [...input.chat.readPrefixes],
              ...(input.chat.writePrefix ? { writePrefix: `${input.chat.writePrefix}${admissionId}_` } : {}),
            },
          }
        : {}),
      expiresAt: Math.min(input.expiresAt ?? now + 12 * 60 * 60 * 1000, now + guestAdmissionMaxLifetime(rights, chatInvitation) - 60_000),
      createdAt: now,
    };
    const problem = guestAdmissionRecordProblem(record);
    if (problem) throw new Error(`createGuestAdmission: ${problem}`);
    const docId = `${GUEST_ADMISSION_DOC_ID_PREFIX}${admissionId}`;
    const db = await this.tenant.openDB(USER_DIRECTORY_DB_ID);
    await db.createDocument({
      id: docId,
      assumeUniqueId: true,
      decryptionKeyId: PUBLIC_INFOS_KEY_ID,
      initialValues: JSON.parse(JSON.stringify(record)) as Record<string, unknown>,
    });
    return { admissionId, docId, record };
  }

  /**
   * Put a guest out (§6.15): any member who can read the call's database may.
   * Writes `pgrv_<admissionId>_<random>`; push `userdirectory` afterwards.
   * Rotating the call's key is the clients' part.
   */
  async revokeGuestAdmission(admissionId: string): Promise<void> {
    if (!GUEST_ADMISSION_ID_REGEX.test(admissionId)) throw new Error(`guest admission: invalid id "${admissionId}"`);
    const admission = await this.getGuestAdmission(admissionId);
    if (!admission) throw new Error("revokeGuestAdmission: unknown admission");
    const me = await this.tenant.getCurrentUserId();
    if (!(await this.memberCanReadDatabase(admission.record.dbId, me.userSigningPublicKey, Number.MAX_SAFE_INTEGER))) {
      throw new Error(`revokeGuestAdmission: the current user cannot read "${admission.record.dbId}"`);
    }
    const crypto = this.tenant.getCryptoAdapter();
    const suffix = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => GUEST_TICKET_ID_ALPHABET[b % 36]).join("");
    const db = await this.tenant.openDB(USER_DIRECTORY_DB_ID);
    await db.createDocument({
      id: `${GUEST_ADMISSION_REVOCATION_DOC_ID_PREFIX}${admissionId}_${suffix}`,
      assumeUniqueId: true,
      decryptionKeyId: PUBLIC_INFOS_KEY_ID,
      initialValues: { form: GUEST_ADMISSION_REVOCATION_FORM, admissionId, revokedAt: Date.now() },
    });
  }

  /**
   * Move the end of an admission (§6.16), e.g. renew a chat invitation: any
   * member who can read the database may (Mindoo Chat lets only moderators).
   * Writes `pgex_<admissionId>_<random>`; push `userdirectory` afterwards. The
   * end is capped to the admission's lifetime limit from now; an end in the
   * past ends it. Returns the end that counts.
   */
  async extendGuestAdmission(admissionId: string, expiresAt: number): Promise<number> {
    if (!GUEST_ADMISSION_ID_REGEX.test(admissionId)) throw new Error(`guest admission: invalid id "${admissionId}"`);
    const admission = await this.getGuestAdmission(admissionId);
    if (!admission) throw new Error("extendGuestAdmission: unknown admission");
    if (admission.revoked) throw new Error("extendGuestAdmission: the admission was revoked");
    const me = await this.tenant.getCurrentUserId();
    if (!(await this.memberCanReadDatabase(admission.record.dbId, me.userSigningPublicKey, Number.MAX_SAFE_INTEGER))) {
      throw new Error(`extendGuestAdmission: the current user cannot read "${admission.record.dbId}"`);
    }
    if (!Number.isFinite(expiresAt) || expiresAt <= 0) throw new Error("extendGuestAdmission: expiresAt missing");
    const now = Date.now();
    const maxLifetime = admission.maxLifetimeMs ?? guestAdmissionMaxLifetime(admission.record.rights);
    const end = Math.min(expiresAt, now + maxLifetime - 60_000);
    const crypto = this.tenant.getCryptoAdapter();
    const suffix = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => GUEST_TICKET_ID_ALPHABET[b % 36]).join("");
    const db = await this.tenant.openDB(USER_DIRECTORY_DB_ID);
    await db.createDocument({
      id: `${GUEST_ADMISSION_EXTENSION_DOC_ID_PREFIX}${admissionId}_${suffix}`,
      assumeUniqueId: true,
      decryptionKeyId: PUBLIC_INFOS_KEY_ID,
      initialValues: { form: GUEST_ADMISSION_EXTENSION_FORM, admissionId, expiresAt: end, extendedAt: now },
    });
    return end;
  }

  /** Admissions for `dbId` (also ended ones), newest first; only for members who can read it. */
  async listGuestAdmissions(dbId: string): Promise<GuestAdmissionInfo[]> {
    const me = await this.tenant.getCurrentUserId();
    if (!(await this.memberCanReadDatabase(dbId, me.userSigningPublicKey, Number.MAX_SAFE_INTEGER))) return [];
    return [...(await this.loadGuestAdmissionIndex()).byId.values()]
      .filter((info) => info.record.dbId === dbId)
      .sort((a, b) => b.createdAtTrusted - a.createdAtTrusted);
  }

  async getTeamShares(mailboxId: string): Promise<TeamSharesRecord | null> {
    const group = await this.teamMailboxGroup(mailboxId);
    if (!group) return null;
    const baseTenant = this.tenant as BaseMindooTenant;
    if (typeof baseTenant.getDocStoreForDb !== "function") return null;
    let store: ReturnType<BaseMindooTenant["getDocStoreForDb"]>;
    try {
      store = baseTenant.getDocStoreForDb(USER_DIRECTORY_DB_ID);
    } catch {
      return null;
    }
    const isShares = (m: StoreEntryMetadata): boolean => m.docId.startsWith(TEAM_SHARES_DOC_ID_PREFIX);
    const creates = (await store.findEntries("doc_create", null, null)).filter(isShares);
    if (creates.length === 0) return null;
    const deleted = new Set((await store.findEntries("doc_delete", null, null)).filter(isShares).map((m) => m.docId));
    const live = creates.filter((m) => !deleted.has(m.docId));
    const head = await this.getDirectoryStateHead();
    const now = Date.now();
    const candidates: Array<{ record: TeamSharesRecord; trustedTime: number; docId: string }> = [];
    for (const entry of await store.getEntries(live.map((m) => m.id))) {
      try {
        const plaintext = await baseTenant.decryptPayload(entry.encryptedData, entry.decryptionKeyId);
        const record = parseTeamShares(recordFromCreateChangeBytes(plaintext));
        if (!record || record.mailboxId !== mailboxId) continue;
        // Only a current member of the team's group may publish its keys.
        const identity = await this.identitySetForSigningKey(entry.createdByPublicKey, head, {
          trustedTime: Number.MAX_SAFE_INTEGER,
        });
        if (!identity.groups.map((name) => this.normalizeGroupName(name)).includes(group)) continue;
        const meta = live.find((m) => m.id === entry.id) ?? entry;
        candidates.push({ record, trustedTime: entryTrustedTime(meta, now), docId: entry.docId });
      } catch {
        // Not readable here or not a record.
      }
    }
    return newestTeamShares(candidates)?.record ?? null;
  }

  /**
   * The person's device self-grant delegation at the head state
   * (docs/userkeys.md §9), or `null` when the admin never granted it.
   */
  async getDeviceSelfGrantForUsernameHash(usernameHash: string): Promise<DeviceSelfGrant | null> {
    const head = await this.getDirectoryStateHead();
    return head.usersByHash.get(usernameHash)?.deviceSelfGrant ?? null;
  }

  /** {@link getDeviceSelfGrantForUsernameHash} by username (newest grant wins). */
  async getDeviceSelfGrant(username: string): Promise<DeviceSelfGrant | null> {
    const grants = await this.findGrantAccessDocuments(username);
    return newestDeviceSelfGrant(grants.map((g) => extractDeviceSelfGrant(g.getData())));
  }

  /**
   * Grant or revoke the person's right to certify their own devices
   * (docs/userkeys.md §9). `signingPublicKey` is the public half of their
   * device self-grant key (from the join request, or
   * `tenant.getDeviceSelfGrantPublicKey()` on one of their devices). `null`
   * revokes: the key stays on the grant with `revokedAt`, so certificates and
   * generations signed before stay valid; certificates issued later do not.
   */
  async setDeviceSelfGrant(
    username: string,
    signingPublicKey: string | null,
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void> {
    await this.updateUserGrant(
      username,
      { deviceSelfGrant: signingPublicKey },
      administrationPrivateKey,
      administrationPrivateKeyPassword,
    );
  }

  /**
   * Trusted time from which new User-Key generations must be signed
   * (`requireUserKeyGenerationSignatureSince`, docs/userkeys.md §9.3), or
   * `undefined`. Read from the `acl_defaultpolicy` head regardless of the
   * master switch, like {@link getRequireMetadataSignatureSince}.
   */
  async getRequireUserKeyGenerationSignatureSince(): Promise<number | undefined> {
    const head = await this.getDirectoryStateHead();
    const since = head.defaultPolicy?.requireUserKeyGenerationSignatureSince;
    return typeof since === "number" && Number.isFinite(since) ? since : undefined;
  }

  /**
   * Require signed User-Key generations from now on (docs/userkeys.md §9.3).
   * Idempotent: an existing cutoff is kept. Run it once every device of the
   * tenant runs a client that signs generations; unsigned generations
   * introduced before stay valid.
   */
  async requireUserKeyGenerationSignatures(
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<{ since: number; changed: boolean }> {
    const head = await this.getDirectoryStateHead();
    const existing = head.defaultPolicy?.requireUserKeyGenerationSignatureSince;
    if (typeof existing === "number" && Number.isFinite(existing)) {
      return { since: existing, changed: false };
    }
    const since = semanticNow();
    await this.setDefaultAccessPolicy(
      head.defaultPolicy
        ? { requireUserKeyGenerationSignatureSince: since }
        : { disableAllAccessChecksAndPolicies: true, requireUserKeyGenerationSignatureSince: since },
      administrationPrivateKey,
      administrationPrivateKeyPassword,
    );
    return { since, changed: true };
  }

  /**
   * Whether the active policy has any Tier 2 (`withfields`) content rule for
   * operation `op` in database `dbid` at the current head state. Lets the
   * client write prechecks skip the (potentially costly) Automerge -> JS
   * materialization of the before/after document when only Tier 1
   * (identity/op) checks could apply (docs/accesscontrol.md §9).
   */
  async hasWriteContentRules(op: RuleType, dbid: string): Promise<boolean> {
    const node = await this.getDirectoryStateHead();
    const rules = node.rulesByType.get(op) ?? [];
    return rules.some(
      (r) => (r.dbid === dbid || r.dbid === "*") && (r.withfields?.length ?? 0) > 0,
    );
  }

  /**
   * Whether judging `op` in `dbid` at trusted time `T` may read document
   * contents: some Tier 2 (`withfields`) rule existed for it then. Without one,
   * {@link evaluateClientAccess} never looks at `beforeDoc`/`afterDoc`.
   */
  async writeRulesReadContentAt(op: RuleType, dbid: string, T: number): Promise<boolean> {
    const node = await this.getDirectoryStateAt(T);
    return (node.rulesByType.get(op) ?? []).some(
      (rule) => (rule.withfields?.length ?? 0) > 0 && ruleMatchesDbid(rule.dbid, dbid),
    );
  }

  /**
   * Changes whenever the inputs of write verdicts may have changed: cheap to
   * compare, so a derived index only looks closer
   * ({@link getWriteVerdictRevisions}, {@link getSignerVerdictState}) when it
   * differs. `null` when this cannot be told (always look).
   */
  async getWriteVerdictStamp(): Promise<string | null> {
    const directoryDB = await this.getDirectoryDB();
    await directoryDB.syncStoreChanges();
    const head = await this.getDirectoryStateHead();
    const changeSeq = directoryDB.getLatestChangeCursor?.()?.changeSeq ?? null;
    const directoryHead = await directoryDB.getStore().getStoreHead?.();
    if (!directoryHead) return null;
    // Certificates and guest admissions live in `userdirectory`.
    let userDirectory = "none";
    const baseTenant = this.tenant as BaseMindooTenant;
    if (typeof baseTenant.getDocStoreForDb === "function") {
      const storeHead = await baseTenant.getDocStoreForDb(USER_DIRECTORY_DB_ID).getStoreHead?.();
      if (!storeHead) return null;
      userDirectory = `${storeHead.epoch}:${storeHead.maxReceiptOrder}`;
    }
    // The window of a delegated admin key opens and closes without any change.
    const now = semanticNow();
    const admins = [...(head.adminKeys ?? new Map<string, AdminKeySnapshot>())]
      .filter(([, snapshot]) => isAdminKeySnapshotValidAt(snapshot, now))
      .map(([key]) => key)
      .sort();
    return JSON.stringify([changeSeq, `${directoryHead.epoch}:${directoryHead.maxReceiptOrder}`, userDirectory, admins]);
  }

  /**
   * The directory revisions that write verdicts in `dbid` depend on by time:
   * a verdict at `T` reads the policies, rules, groups, grants, witnesses and
   * admin keys up to `T` (§8).
   */
  async getWriteVerdictRevisions(dbid: string): Promise<{
    revisions: AccessRevision[];
    /** Entries from this trusted time on need the metadata signature. */
    metadataSignatureSince: number | null;
  }> {
    const index = await this.ensureTimeTravelCurrent();
    const revisions: AccessRevision[] = [];
    /** Rules that apply to `dbid` at this point of the log. */
    const matching = new Set<string>();
    /** Name and members per group document at this point of the log. */
    const groupDocs = new Map<string, string>();
    const policyKey = (policy: DefaultAccessPolicyDoc): unknown => [
      policy.disableAllAccessChecksAndPolicies ?? null,
      policy.denyDocCreate ?? null,
      policy.denyDocChange ?? null,
      policy.denyDocDelete ?? null,
      policy.denyDocUndelete ?? null,
    ];
    for (const delta of index.builder.exportDeltaLog()) {
      let content: unknown;
      switch (delta.op) {
        case "defaultPolicy":
          content = policyKey(delta.policy);
          break;
        case "dbPolicy":
          if (delta.dbid !== dbid) continue;
          content = policyKey(delta.policy);
          break;
        case "rule": {
          const { rule } = delta;
          const id = `${rule.type}/${rule.ruleId}`;
          if (WRITE_VERDICT_OPS.has(rule.type) && ruleMatchesDbid(rule.dbid, dbid)) {
            matching.add(id);
            content = [id, rule.dbid, rule.action, rule.users_hashes, rule.withfields ?? null];
          } else {
            // A rule for other databases: of interest only where it replaces a matching one.
            if (!matching.delete(id)) continue;
            content = [id, null];
          }
          break;
        }
        case "removeRule": {
          const id = `${delta.ruleType}/${delta.ruleId}`;
          if (!matching.delete(id)) continue;
          content = [id, null];
          break;
        }
        case "groupDoc": {
          content = [delta.docId, delta.name, [...delta.memberHashes].sort()];
          // A revision of something else, e.g. the group's mail address.
          const members = JSON.stringify(content);
          if (groupDocs.get(delta.docId) === members) continue;
          groupDocs.set(delta.docId, members);
          break;
        }
        case "removeGroupDoc":
          if (!groupDocs.delete(delta.docId)) continue;
          content = [delta.docId, null];
          break;
        default: {
          const { op: _op, t: _t, ...rest } = delta;
          content = rest;
        }
      }
      revisions.push({ t: delta.t, key: JSON.stringify([delta.op, content]) });
    }
    return {
      revisions,
      metadataSignatureSince: (await this.getRequireMetadataSignatureSince()) ?? null,
    };
  }

  /**
   * What write verdicts read about a signer regardless of the entry's time:
   * the person's names, the certificates of the device, a guest's ticket or admission, and whether a
   * delegated admin key counts now. As a digest; a different one means that
   * verdicts on any entry of this signer may differ.
   */
  async getSignerVerdictState(signingKey: string): Promise<string> {
    const lookup = await this.getUserBySigningPublicKey(signingKey);
    const names = lookup && [lookup.username ?? null, lookup.details !== null, [...(await this.nameHashesForLookup(lookup))].sort()];
    // An un-witnessed certificate counts from "now", a moving time: note only that.
    const timeOf = (meta: StoreEntryMetadata) => (isProvisional(meta) ? null : entryTrustedTime(meta, 0));
    const certificates = ((await this.loadDeviceCertificateIndex()).get(normalizePublicKeyPem(signingKey)) ?? []).map((record) => [
      record.docId,
      record.cert.username_hash,
      record.cert.selfGrantPublicKey,
      timeOf(record.createMeta),
      record.deleteMetas.map(timeOf),
    ]);
    return accessDigest(
      JSON.stringify([
        names,
        certificates,
        await this.getGuestTicketForSigningKey(signingKey),
        await this.getGuestAdmissionForSigningKey(signingKey),
        await this.tenant.isAdminSigningKeyAt(signingKey, semanticNow()),
      ]),
    );
  }

  /**
   * Whether access control is active for this tenant right now: a default
   * policy exists and the master kill-switch is not engaged
   * (docs/accesscontrol.md §6.1, §7 step 0). When false, callers can skip the
   * (more expensive) per-entry access evaluation entirely.
   */
  async isAccessControlActive(): Promise<boolean> {
    const head = await this.getDirectoryStateHead();
    if (head.defaultPolicy === null) return false;
    return head.defaultPolicy.disableAllAccessChecksAndPolicies !== true;
  }

  /**
   * The effective default `decryptionKeyId` for a `doc_create` in `dbid` at the
   * current head state, or `undefined` when none is configured. Lets the client
   * fill in the key when the caller omits one, instead of falling back to the
   * hardcoded `"default"`. This is a create-time convenience, not a security
   * control — which keys a user may create/read under is governed by key
   * possession (the key distribution model, docs/accesscontrol.md §13).
   */
  async getEffectiveDefaultCreateKeyId(dbid: string): Promise<string | undefined> {
    const head = await this.getDirectoryStateHead();
    if (head.defaultPolicy === null) return undefined;
    const eff = effectivePolicy(head.defaultPolicy, head.dbPolicies.get(dbid) ?? null);
    if (eff.disableAllAccessChecksAndPolicies) return undefined;
    return eff.defaultCreateKeyId;
  }

  /**
   * The tenant-wide database-open policy at the current head state.
   *
   * This is a tenant-level control read only from the `acl_defaultpolicy`
   * document (never layered per-db). When no default policy exists (access
   * control off), or the field is omitted, the policy is `"open"`. In
   * `"directory-restricted"` mode only `"directory"` (always implicitly
   * allowed) and the returned `allowedDbIds` may be opened/synced.
   */
  async getDatabaseCreationPolicy(): Promise<{
    mode: "open" | "directory-restricted";
    allowedDbIds: string[];
  }> {
    const head = await this.getDirectoryStateHead();
    const policy = head.defaultPolicy;
    if (policy === null || policy.databaseCreationPolicy !== "directory-restricted") {
      return { mode: "open", allowedDbIds: [] };
    }
    return {
      mode: "directory-restricted",
      allowedDbIds: Array.isArray(policy.allowedDbIds) ? [...policy.allowedDbIds] : [],
    };
  }

  /**
   * The tenant's language-model endpoint policy (`llm` in `acl_defaultpolicy`)
   * at the current head state, or `null` when there is no default policy or no
   * `llm` block. Tenant-level only, never layered per-db.
   *
   * Like `requireMetadataSignatureSince` it does not follow the master switch
   * `disableAllAccessChecksAndPolicies`: that switch turns off access *checks*,
   * and new tenants are created with it on (only the storage-format floor
   * active), so honoring it here would make the setting inert in most tenants.
   *
   * The directory only accepts admin-signed entries, so the result is what the
   * tenant admin wrote. Enforcing it is the client's job (it decides where it
   * sends data); see {@link LlmEndpointPolicy}.
   */
  async getLlmEndpointPolicy(): Promise<LlmEndpointPolicy | null> {
    const head = await this.getDirectoryStateHead();
    const policy = head.defaultPolicy;
    if (policy === null || !policy.llm) {
      return null;
    }
    return {
      ...(policy.llm.allowedEndpoints ? { allowedEndpoints: [...policy.llm.allowedEndpoints] } : {}),
      ...(policy.llm.defaultEndpoint ? { defaultEndpoint: policy.llm.defaultEndpoint } : {}),
      ...(policy.llm.denyUse !== undefined ? { denyUse: policy.llm.denyUse } : {}),
      ...(policy.llm.voice ? { voice: copyVoicePolicy(policy.llm.voice) } : {}),
    };
  }

  /**
   * Whether the current user may use the assistant's voice mode with this
   * tenant's data (`llm_voice` rules over the `llm.voice.denyUse` baseline, on
   * top of {@link canUseLlm}), at the directory head. The tenant admin is
   * always allowed. Independent of the master switch. Client-enforced.
   */
  async canUseVoice(): Promise<AccessDecision> {
    const currentUser = await this.tenant.getCurrentUserId();
    if (await this.isAdminKeyNow(currentUser.userSigningPublicKey)) {
      return { allowed: true, reason: "tenant admin", tier: "tier1" };
    }
    const node = await this.getDirectoryStateAt(Number.MAX_SAFE_INTEGER);
    const identity = await this.identitySetForSigningKey(currentUser.userSigningPublicKey, node, {
      isAuthor: false,
    });
    return evaluateLlmVoice({ identity, node });
  }

  /**
   * The tenant's media gateway for calls: the `media` block of the default
   * policy at the directory head, or `null` when it names no gateway.
   *
   * Like the `llm` block it does not follow the master switch
   * `disableAllAccessChecksAndPolicies`; new tenants are created with that on.
   *
   * Only valid origins are returned (the same checks as on write), so an entry
   * a newer or a tampering writer got past another client's validation cannot
   * widen what a reader lets an app reach.
   */
  async getMediaGatewayPolicy(): Promise<MediaGatewayPolicy | null> {
    const head = await this.getDirectoryStateHead();
    const media = head.defaultPolicy?.media;
    if (!media?.gatewayUrl || !isValidMediaGatewayUrl(media.gatewayUrl)) {
      return null;
    }
    const mediaUrls = (media.mediaUrls ?? []).filter((entry) => isValidMediaServerUrl(entry));
    return {
      gatewayUrl: media.gatewayUrl,
      ...(mediaUrls.length ? { mediaUrls } : {}),
    };
  }

  /**
   * The tenant's event gateway (`events` block of `acl_defaultpolicy`, §6.9b)
   * at the directory head, or `null` when the tenant names none. Like `media`
   * it does not follow the master switch, and an invalid origin is left out:
   * without a valid `gatewayUrl` the answer is `null`, an invalid `eventsUrl`
   * or `bookingUrl` is dropped.
   */
  async getEventGatewayPolicy(): Promise<EventGatewayPolicy | null> {
    const head = await this.getDirectoryStateHead();
    const events = head.defaultPolicy?.events;
    if (!events?.gatewayUrl || !isValidEventGatewayUrl(events.gatewayUrl)) {
      return null;
    }
    const result: EventGatewayPolicy = { gatewayUrl: events.gatewayUrl };
    if (events.eventsUrl && isValidEventSiteUrl(events.eventsUrl)) result.eventsUrl = events.eventsUrl;
    if (events.bookingUrl && isValidEventSiteUrl(events.bookingUrl)) result.bookingUrl = events.bookingUrl;
    return result;
  }

  /**
   * Whether the current user may use a client's AI assistant with this
   * tenant's data (`llm_use`, §6.9), at the directory head. The baseline is
   * `llm.denyUse`; `llm_use` allow/deny rules target users and groups like any
   * other rule. Independent of the master switch, like
   * {@link getLlmEndpointPolicy}. The tenant admin is always allowed.
   *
   * Client-enforced: a client that gets `allowed: false` must not send any of
   * this tenant's data to a language model, while it may still use the
   * assistant with other tenants' data.
   */
  async canUseLlm(): Promise<AccessDecision> {
    const currentUser = await this.tenant.getCurrentUserId();
    if (await this.isAdminKeyNow(currentUser.userSigningPublicKey)) {
      return { allowed: true, reason: "tenant admin", tier: "tier1" };
    }
    // Head selector, NOT Date.now() — see canDo.
    const node = await this.getDirectoryStateAt(Number.MAX_SAFE_INTEGER);
    const identity = await this.identitySetForSigningKey(currentUser.userSigningPublicKey, node, {
      isAuthor: false,
    });
    return evaluateLlmUse({ identity, node });
  }

  /**
   * The tenant-wide storage-format floor (`requireMetadataSignatureSince`): the
   * trusted-time cutoff at/after which entries must carry the v2 metadata-binding
   * signature, or `undefined` when no floor is configured (fully backward
   * compatible). Tenant-level only, read from the `acl_defaultpolicy` head.
   *
   * Cached until the directory changefeed `changeSeq` advances, so a newly set
   * floor applies to the very next verification, and guarded against
   * re-entrancy: resolving the cutoff loads the directory head, and directory
   * materialization itself runs signature verification — without the guard a
   * verify→resolve→materialize→verify cycle could recurse. During such re-entry
   * we return the last known value (the directory store is anyway exempt from
   * the floor by its callers).
   */
  async getRequireMetadataSignatureSince(): Promise<number | undefined> {
    // Re-entry (resolving the floor verifies entries) or a call while the
    // time-travel pass runs: the pass verifies legacy (v1) directory entries,
    // which asks for this floor, and reading the head here would wait for that
    // very pass forever. Answer from the cache instead (undefined before the
    // first resolution: fail-open, see BaseMindooTenant.requiresMetadataSignature).
    if (this.resolvingMetadataSignatureCutoff || this.timeTravelPassRunning) {
      return this.metadataSignatureCutoffCache;
    }
    if (
      this.metadataSignatureCutoffResolved &&
      this.directoryDB &&
      (this.directoryDB.getLatestChangeCursor?.()?.changeSeq ?? null) ===
        this.metadataSignatureCutoffChangeSeq
    ) {
      return this.metadataSignatureCutoffCache;
    }
    this.resolvingMetadataSignatureCutoff = true;
    try {
      const directoryDB = await this.getDirectoryDB();
      const changeSeq = directoryDB.getLatestChangeCursor?.()?.changeSeq ?? null;
      const head = await this.getDirectoryStateHead();
      const since = head.defaultPolicy?.requireMetadataSignatureSince;
      this.metadataSignatureCutoffCache =
        typeof since === "number" && Number.isFinite(since) ? since : undefined;
      this.metadataSignatureCutoffChangeSeq = changeSeq;
      this.metadataSignatureCutoffResolved = true;
    } finally {
      this.resolvingMetadataSignatureCutoff = false;
    }
    return this.metadataSignatureCutoffCache;
  }

  /**
   * Whether `dbid` may be opened/synced under the current database-open policy.
   *
   * Always true for `"directory"` and in `"open"` mode. In
   * `"directory-restricted"` mode, true only when `dbid` is in `allowedDbIds`
   * or the optional `signingKey` is the tenant administration key (admin
   * bypass).
   */
  async isDatabaseAllowed(
    dbid: string,
    opts?: { signingKey?: string },
  ): Promise<boolean> {
    if (dbid === DIRECTORY_DB_ID || dbid === USER_DIRECTORY_DB_ID) return true;
    const { mode, allowedDbIds } = await this.getDatabaseCreationPolicy();
    if (mode === "open") return true;
    if (allowedDbIds.includes(dbid)) return true;
    if (opts?.signingKey !== undefined) {
      if (await this.isAdminKeyNow(opts.signingKey)) return true;
    }
    return false;
  }

  /**
   * Server-oriented variant of {@link isDatabaseAllowed} that resolves the
   * admin bypass from a request principal's signing key. Used by the sync
   * server to gate all sync operations for a database id.
   */
  async evaluateDbAccessForSigningKey(input: {
    dbid: string;
    signingKey: string;
  }): Promise<boolean> {
    return (await this.evaluateDbAccessModeForSigningKey(input)).mode === "read";
  }

  /** The configured gates (§6.7 id allowlist, §6.8 read gate), without the personal-database invariant. */
  private async evaluateConfiguredReadGate(input: {
    dbid: string;
    signingKey: string;
  }): Promise<boolean> {
    // Gate 1 — tenant-wide database-id allowlist (`databaseCreationPolicy`).
    // Orthogonal to read access: a database must clear BOTH gates.
    if (!(await this.isDatabaseAllowed(input.dbid, { signingKey: input.signingKey }))) {
      return false;
    }
    // The directory database is never read-gated (it must always sync so the
    // policy that defines the read gate can be read at all).
    if (input.dbid === DIRECTORY_DB_ID || input.dbid === USER_DIRECTORY_DB_ID) return true;
    // Tenant admins (root and active delegated admins, §6.13) are exempt from the read gate.
    if (await this.isAdminKeyNow(input.signingKey)) return true;
    // Gate 2 — per-user/group database read gate (`doc_read`, §6.6). Evaluated
    // server-side (Tier 1) from the principal's signing key at acceptance time.
    // A denied principal cannot pull or push the database, which also prevents
    // creating data in it (read is required to create).
    const decision = await this.evaluateAccessForSigningKey({
      op: "doc_read",
      dbid: input.dbid,
      signingKey: input.signingKey,
      // Head selector, NOT Date.now() — see canDo for the provisional
      // trusted-time race this avoids.
      trustedTime: Number.MAX_SAFE_INTEGER,
    });
    return decision.allowed;
  }

  /**
   * The read scope of a principal in `dbid` (docs/accesscontrol.md §6.12):
   * `"all"` when it reads every document, `"own"` when the database's
   * `docReadScope` is `"own"` and the principal is neither the tenant admin nor
   * matched by a `doc_read_all` allow rule. The directory databases are never
   * scoped. Evaluated at the directory head, like the read gate.
   */
  async evaluateReadScopeForSigningKey(input: {
    dbid: string;
    signingKey: string;
  }): Promise<"all" | "own"> {
    if (input.dbid === DIRECTORY_DB_ID || input.dbid === USER_DIRECTORY_DB_ID) return "all";
    if (await this.isAdminKeyNow(input.signingKey)) return "all";
    const decision = await this.evaluateAccessForSigningKey({
      op: "doc_read_all",
      dbid: input.dbid,
      signingKey: input.signingKey,
      trustedTime: Number.MAX_SAFE_INTEGER,
    });
    return decision.allowed ? "all" : "own";
  }

  /**
   * The current user's read scope in `dbid` (§6.12), the client-side
   * counterpart of {@link evaluateReadScopeForSigningKey}, e.g. to tell the
   * user that a list only shows their own documents.
   */
  async getReadScope(dbid: string): Promise<"all" | "own"> {
    const currentUser = await this.tenant.getCurrentUserId();
    return this.evaluateReadScopeForSigningKey({ dbid, signingKey: currentUser.userSigningPublicKey });
  }

  /**
   * Like {@link evaluateDbAccessForSigningKey}, but distinguishes the deposit
   * right (docs/accesscontrol.md §6.10): `"read"` passes the read gate (all
   * sync), `"deposit"` fails it but holds a `doc_deposit` allow (push of
   * sealed creates only), `"none"` neither. `maxRecipients` is the bound from
   * the matching deposit rule.
   */
  async evaluateDbAccessModeForSigningKey(input: {
    dbid: string;
    signingKey: string;
  }): Promise<{ mode: "read" | "deposit" | "none"; readOnly?: boolean; writeDocIdPrefixes?: string[]; denyWriteDocIdPrefixes?: string[]; maxRecipients?: number; docIdPrefixes?: string[]; internalMail?: Required<InternalMailLimits>; guestTicket?: GuestTicketAccess; reason?: string }> {
    // Join requests (docs/invitations.md): tenant admins only, whatever a
    // policy says. The server writes there with its own key, not via sync.
    if (input.dbid === JOIN_REQUESTS_DB_ID) {
      return (await this.isAdminKeyNow(input.signingKey))
        ? { mode: "read", reason: "tenant admin" }
        : { mode: "none", reason: "joinrequests: tenant admins only" };
    }
    // Guest tickets (§6.14): a ticket key opens its one database, nothing else.
    const guest = await this.evaluateGuestTicketAccessMode(input);
    if (guest) return guest;
    // Built-in personal-database invariant (§6.11): decides first, and a
    // configured policy can only take away what it grants.
    const personal = await this.evaluatePersonalDatabaseAccess(input);
    if (personal) {
      if (personal.mode === "none") return personal;
      if (await this.isAdminKeyNow(input.signingKey)) {
        return personal;
      }
      if (personal.mode === "read") {
        return (await this.evaluateConfiguredReadGate(input)) ? personal : { mode: "none", reason: "denied by the configured policy" };
      }
      if (!(await this.isDatabaseAllowed(input.dbid, { signingKey: input.signingKey }))) return { mode: "none" };
      const configured = await this.evaluateAccessForSigningKey({
        op: "doc_deposit",
        dbid: input.dbid,
        signingKey: input.signingKey,
        trustedTime: Number.MAX_SAFE_INTEGER,
      });
      // Only a matching deny rule counts here; the built-in grant replaces the allow rule.
      return !configured.allowed && configured.matchedRuleId
        ? { mode: "none", reason: `deposit denied by rule ${configured.matchedRuleId}` }
        : personal;
    }
    if (await this.evaluateConfiguredReadGate(input)) {
      return { mode: "read" };
    }
    // The id allowlist (gate 1) applies to depositors as well.
    if (!(await this.isDatabaseAllowed(input.dbid, { signingKey: input.signingKey }))) {
      return { mode: "none" };
    }
    const decision = await this.evaluateAccessForSigningKey({
      op: "doc_deposit",
      dbid: input.dbid,
      signingKey: input.signingKey,
      trustedTime: Number.MAX_SAFE_INTEGER,
    });
    if (!decision.allowed) return { mode: "none" };
    const rule = await this.depositRule(decision.matchedRuleId);
    return {
      mode: "deposit",
      maxRecipients: rule?.maxRecipients ?? DEFAULT_DEPOSIT_MAX_RECIPIENTS,
      ...(rule?.docIdPrefixes?.length ? { docIdPrefixes: rule.docIdPrefixes } : {}),
    };
  }

  /**
   * The built-in rule for personal databases (§6.11), or `null` when `dbid` is
   * not one. `<prefix><grantDocId>` may be read and synced by the devices on
   * that grant and by the tenant admin; it may be deposited into by
   * identities whose grant lists the prefix in `depositPrefixes`; nobody
   * else gets anything. An unknown grant id leaves everyone but the admin out.
   * `mbusy_` (free/busy) is the exception: other members read it read-only
   * (`readOnly`, pushes refused) under the tenant's `freeBusy` setting, and
   * the tenant admin reads it read-only as well (whatever `freeBusy` says).
   */
  async evaluatePersonalDatabaseAccess(input: {
    dbid: string;
    signingKey: string;
  }): Promise<{ mode: "read" | "deposit" | "none"; readOnly?: boolean; writeDocIdPrefixes?: string[]; denyWriteDocIdPrefixes?: string[]; maxRecipients?: number; docIdPrefixes?: string[]; internalMail?: Required<InternalMailLimits>; reason: string } | null> {
    const head = await this.getDirectoryStateHead();
    const owner = personalDatabaseOwner(input.dbid, head.defaultPolicy?.personalDatabasePrefixes ?? []);
    if (!owner) return null;
    const isAdmin = await this.isAdminKeyNow(input.signingKey);
    if (isAdmin && owner.prefix !== "mbusy_") {
      return { mode: "read", reason: "tenant admin" };
    }
    if (isTeamDatabasePrefix(owner.prefix)) {
      return this.evaluateTeamDatabaseAccess(head, owner, input);
    }
    const grant = await this.loadGrantDocument(owner.grantDocId);
    if (grant && extractActiveKeyPairs(grant).some((pair) => signingKeysEqual(pair.signingPublicKey, input.signingKey))) {
      return { mode: "read", reason: "a device of the owner" };
    }
    if (grant && typeof grant.username_hash === "string") {
      const certified = await this.resolveSignerInNode(head, input.signingKey, Number.MAX_SAFE_INTEGER);
      if (certified?.via === "certificate" && certified.grant.usernameHash === grant.username_hash) {
        return { mode: "read", reason: "a certified device of the owner" };
      }
    }
    // Free/busy (§6.11): the tenant admin reads every person's busy times but,
    // like every other member, does not write them (unless the admin key is a
    // device of the owner, checked above).
    if (isAdmin) {
      return { mode: "read", readOnly: true, reason: "tenant admin (free/busy, read-only)" };
    }
    const signerGrants = await this.grantsForSigningKey(input.signingKey);
    const listed = (grant: Record<string, unknown>, field: string) =>
      Array.isArray(grant[field]) && (grant[field] as unknown[]).includes(owner.prefix);
    if (signerGrants.some((grant) => listed(grant, "accessPrefixes"))) {
      return { mode: "read", reason: `service access to ${owner.prefix}* granted` };
    }
    // Delegation (§6.11): the owner's `pbox_` record lets colleagues or a
    // service sync the mailbox, calendar or contacts, or send on their behalf.
    if (grant && signerGrants.length > 0) {
      const delegation = await this.evaluateDelegation(head, owner, input, signerGrants);
      if (delegation) return delegation;
    }
    // Free/busy (§6.11): other members read the owner's busy times, read-only,
    // under the tenant's `freeBusy` setting. Nobody but the owner writes.
    if (owner.prefix === "mbusy_" && grant && signerGrants.length > 0) {
      const mode = head.defaultPolicy?.freeBusy ?? "members";
      let allowed = mode === "members";
      if (mode === "rules") {
        const decision = await this.evaluateAccessForSigningKey({
          op: "doc_read",
          dbid: input.dbid,
          signingKey: input.signingKey,
          trustedTime: Number.MAX_SAFE_INTEGER,
        });
        allowed = decision.allowed && decision.matchedRuleId !== undefined;
      }
      if (allowed) return { mode: "read", readOnly: true, reason: `free/busy (${mode})` };
      return { mode: "none", reason: `free/busy of another person (${mode})` };
    }
    // One named database (§6.11): a service may deposit into exactly this
    // person's database, with the document ids its grant names, e.g. the event
    // gateway's drafts (`evdraft_`) in the mailbox of the person who sends its
    // mails. Nothing else of the person's data, and no other person's.
    const named = signerGrants
      .map((grant) => grant.depositDatabases as Record<string, unknown> | undefined)
      .map((byDb) => (byDb && Array.isArray(byDb[input.dbid]) ? (byDb[input.dbid] as unknown[]).map(String).filter((p) => p.length > 0) : []))
      .find((list) => list.length > 0);
    if (named) {
      return { mode: "deposit", maxRecipients: 1, docIdPrefixes: named, reason: `deposit into ${input.dbid} granted` };
    }
    const depositors = signerGrants.filter((grant) => listed(grant, "depositPrefixes"));
    if (depositors.length > 0) {
      // Document ids a deposit may use: the grant's `depositDocIdPrefixes`
      // (per database prefix, e.g. {"mmail_": ["memo_"]}), else the built-in
      // default for the prefix (mmail_: "memo_", MindooMail messages).
      const configured = depositors
        .map((grant) => grant.depositDocIdPrefixes as Record<string, unknown> | undefined)
        .map((byPrefix) => (byPrefix && Array.isArray(byPrefix[owner.prefix]) ? (byPrefix[owner.prefix] as unknown[]) : null))
        .find((list) => list !== null);
      const docIdPrefixes = configured
        ? configured.map(String).filter((p) => p.length > 0)
        : [...(BUILTIN_PERSONAL_DEPOSIT_DOC_ID_PREFIXES[owner.prefix] ?? [])];
      return {
        mode: "deposit",
        maxRecipients: 1,
        ...(docIdPrefixes.length ? { docIdPrefixes } : {}),
        reason: `deposit into ${owner.prefix}* granted`,
      };
    }
    // Internal mail (§6.11): members deposit MindooMail messages into each
    // other's mailbox, under the tenant's `internalMail` setting.
    if (INTERNAL_MAIL_DEPOSIT_PREFIXES.includes(owner.prefix) && grant && signerGrants.length > 0) {
      const mode = head.defaultPolicy?.internalMail ?? "members";
      let allowed = mode === "members";
      if (mode === "rules") {
        const decision = await this.evaluateAccessForSigningKey({
          op: "doc_deposit",
          dbid: input.dbid,
          signingKey: input.signingKey,
          trustedTime: Number.MAX_SAFE_INTEGER,
        });
        allowed = decision.allowed && decision.matchedRuleId !== undefined;
      }
      if (allowed) {
        const limits = head.defaultPolicy?.internalMailLimits ?? {};
        return {
          mode: "deposit",
          maxRecipients: 1,
          docIdPrefixes: [...(BUILTIN_PERSONAL_DEPOSIT_DOC_ID_PREFIXES[owner.prefix] ?? [])],
          internalMail: {
            maxBytesPerMail: limits.maxBytesPerMail ?? DEFAULT_INTERNAL_MAIL_LIMITS.maxBytesPerMail,
            maxMailsPerHour: limits.maxMailsPerHour ?? DEFAULT_INTERNAL_MAIL_LIMITS.maxMailsPerHour,
          },
          reason: `internal mail (${mode})`,
        };
      }
    }
    return { mode: "none", reason: grant ? "personal database of another person" : "personal database without a matching grant" };
  }

  /**
   * Team mailbox and team calendar (§6.11): `tmail_<mailboxId>` and
   * `tcal_<mailboxId>` belong to the directory group whose `team_mailbox_id` is
   * that id. Its members (nested groups included) read and write them; the
   * mail gateway (`depositPrefixes`) and, under `internalMail`, every member
   * of the tenant deposit messages and invitation requests.
   */
  private async evaluateTeamDatabaseAccess(
    head: DirectoryStateNode,
    owner: { prefix: string; grantDocId: string },
    input: { dbid: string; signingKey: string },
  ): Promise<{ mode: "read" | "deposit" | "none"; maxRecipients?: number; docIdPrefixes?: string[]; internalMail?: Required<InternalMailLimits>; reason: string }> {
    const group = await this.teamMailboxGroup(owner.grantDocId);
    if (!group) return { mode: "none", reason: "team database without a group" };
    const identity = await this.identitySetForSigningKey(input.signingKey, head, { trustedTime: Number.MAX_SAFE_INTEGER });
    if (identity.groups.map((name) => this.normalizeGroupName(name)).includes(group)) {
      return { mode: "read", reason: `member of team group ${group}` };
    }
    const signerGrants = await this.grantsForSigningKey(input.signingKey);
    if (signerGrants.length === 0) return { mode: "none", reason: "not a member of the tenant" };
    const docIdPrefixes = [...(BUILTIN_PERSONAL_DEPOSIT_DOC_ID_PREFIXES[owner.prefix] ?? [])];
    const listed = (grant: Record<string, unknown>) =>
      Array.isArray(grant.depositPrefixes) && (grant.depositPrefixes as unknown[]).includes(owner.prefix);
    if (signerGrants.some(listed)) {
      return { mode: "deposit", maxRecipients: 1, docIdPrefixes, reason: `deposit into ${owner.prefix}* granted` };
    }
    const mode = head.defaultPolicy?.internalMail ?? "members";
    let allowed = mode === "members";
    if (mode === "rules") {
      const decision = await this.evaluateAccessForSigningKey({
        op: "doc_deposit",
        dbid: input.dbid,
        signingKey: input.signingKey,
        trustedTime: Number.MAX_SAFE_INTEGER,
      });
      allowed = decision.allowed && decision.matchedRuleId !== undefined;
    }
    if (!allowed) return { mode: "none", reason: `team database of another group (${mode})` };
    const limits = head.defaultPolicy?.internalMailLimits ?? {};
    return {
      mode: "deposit",
      maxRecipients: 1,
      docIdPrefixes,
      internalMail: {
        maxBytesPerMail: limits.maxBytesPerMail ?? DEFAULT_INTERNAL_MAIL_LIMITS.maxBytesPerMail,
        maxMailsPerHour: limits.maxMailsPerHour ?? DEFAULT_INTERNAL_MAIL_LIMITS.maxMailsPerHour,
      },
      reason: `internal mail to a team (${mode})`,
    };
  }

  /** The access a delegate gets from the owner's `pbox_` record, or null. */
  private async evaluateDelegation(
    head: Awaited<ReturnType<BaseMindooTenantDirectory["getDirectoryStateHead"]>>,
    owner: { prefix: string; grantDocId: string },
    input: { dbid: string; signingKey: string },
    signerGrants: Array<Record<string, unknown>>,
  ): Promise<{ mode: "read"; readOnly?: boolean; writeDocIdPrefixes?: string[]; denyWriteDocIdPrefixes?: string[]; reason: string } | null> {
    const mode = head.defaultPolicy?.mailDelegation ?? "members";
    if (mode === "off") return null;
    const record = await this.getPersonalShares(owner.grantDocId);
    if (!record) return null;
    const grantIds = signerGrants
      .map((grant) => (typeof grant.__grantDocId === "string" ? grant.__grantDocId : null))
      .filter((id): id is string => !!id);
    const right = delegatedRight(record, grantIds, owner.prefix);
    if (!right) return null;
    if (mode === "rules") {
      const decision = await this.evaluateAccessForSigningKey({
        op: "doc_read",
        dbid: input.dbid,
        signingKey: input.signingKey,
        trustedTime: Number.MAX_SAFE_INTEGER,
      });
      if (!decision.allowed || decision.matchedRuleId === undefined) return null;
    }
    if (right === "read") return { mode: "read", readOnly: true, reason: `delegate (read ${owner.prefix}*)` };
    if (right === "send") {
      return { mode: "read", writeDocIdPrefixes: [...SEND_ON_BEHALF_DOC_ID_PREFIXES], reason: `delegate (send via ${owner.prefix}*)` };
    }
    // Edit: everything except the documents that decide who can decrypt
    // (group documents, deposit keys): only the owner changes those.
    return {
      mode: "read",
      denyWriteDocIdPrefixes: [...DELEGATE_PROTECTED_DOC_ID_PREFIXES],
      reason: `delegate (edit ${owner.prefix}*)`,
    };
  }

  /** A `grantaccess` document by id, or null (missing, deleted, or another kind of document). */
  private async loadGrantDocument(grantDocId: string): Promise<Record<string, unknown> | null> {
    const directoryDB = await this.getDirectoryDB();
    try {
      const doc = await directoryDB.getDocument(grantDocId);
      if (doc.isDeleted()) return null;
      const data = doc.getData() as Record<string, unknown>;
      return data.form === "useroperation" && data.type === "grantaccess" ? data : null;
    } catch {
      return null;
    }
  }

  /** The active grants that list `signingKey` as a device. */
  private async grantsForSigningKey(signingKey: string): Promise<Array<Record<string, unknown>>> {
    const lookup = await this.getUserBySigningPublicKey(signingKey);
    if (!lookup) return [];
    const grants = await this.findGrantAccessDocuments(lookup.username);
    const live = grants
      .filter((doc) => !doc.isDeleted())
      .map((doc) => ({ ...(doc.getData() as Record<string, unknown>), __grantDocId: doc.getId() }) as Record<string, unknown>);
    const listed = live.filter((data) =>
      extractActiveKeyPairs(data).some((pair) => signingKeysEqual(pair.signingPublicKey, signingKey)),
    );
    if (listed.length > 0) return listed;
    // A certified device acts under its person's grants (userkeys.md §9.6).
    const certified = await this.resolveSignerToGrant(signingKey, Number.MAX_SAFE_INTEGER);
    if (certified?.via !== "certificate") return [];
    return live.filter((data) => data.username_hash === certified.grant.usernameHash);
  }

  /**
   * Let an identity deposit into personal databases with these prefixes
   * (§6.11), e.g. `["mmail_"]` for a mail gateway. Written on the person's
   * grant, admin-signed; an empty list takes the right away again.
   */
  async setGrantDepositPrefixes(
    username: string,
    prefixes: string[],
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void> {
    await this.setGrantPersonalDatabaseRights(
      username,
      { depositPrefixes: prefixes },
      administrationPrivateKey,
      administrationPrivateKeyPassword,
    );
  }

  /**
   * The rights an identity has in other people's personal databases (§6.11):
   * `depositPrefixes` (push sealed creates only) and `accessPrefixes` (read
   * and sync, for a service such as the mail gateway serving every outbox).
   * Written on the identity's grant, admin-signed; a field left out stays as
   * it is, an empty list removes the right. `depositDocIdPrefixes` sets the
   * document ids a deposit may use per database prefix (e.g.
   * `{ mmail_: ["memo_"] }`, the built-in default); an empty list allows any id.
   * `depositDatabases` lets the identity deposit into single personal databases
   * only, with the document-id prefixes given per database (e.g.
   * `{ "mmail_<grantDocId>": ["evdraft_"] }`); prefixes are required there, and
   * an empty list takes that database's right away again.
   */
  async setGrantPersonalDatabaseRights(
    username: string,
    rights: {
      depositPrefixes?: string[];
      accessPrefixes?: string[];
      depositDocIdPrefixes?: Record<string, string[]>;
      depositDatabases?: Record<string, string[]>;
    },
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void> {
    for (const [dbId, ids] of Object.entries(rights.depositDatabases ?? {})) {
      if (!personalDatabaseOwner(dbId)) {
        throw new Error(`depositDatabases: "${dbId}" is not a personal database like "mmail_<grantDocId>"`);
      }
      validateDocIdPrefixes(ids, `depositDatabases.${dbId}`);
    }
    for (const prefix of [...(rights.depositPrefixes ?? []), ...(rights.accessPrefixes ?? [])]) {
      if (!PERSONAL_DATABASE_PREFIX_REGEX.test(prefix)) {
        throw new Error(`depositPrefixes: "${prefix}" is not a personal-database prefix like "mmail_"`);
      }
    }
    for (const [prefix, ids] of Object.entries(rights.depositDocIdPrefixes ?? {})) {
      if (!PERSONAL_DATABASE_PREFIX_REGEX.test(prefix)) {
        throw new Error(`depositDocIdPrefixes: "${prefix}" is not a personal-database prefix like "mmail_"`);
      }
      validateDocIdPrefixes(ids, `depositDocIdPrefixes.${prefix}`);
    }
    const grants = (await this.findGrantAccessDocuments(username)).filter((doc) => !doc.isDeleted());
    if (grants.length === 0) throw new Error(`No grant for ${username}`);
    const directoryDB = await this.getDirectoryDB();
    const signingKeyPair: SigningKeyPair = await this.adminKeyPair(administrationPrivateKey, administrationPrivateKeyPassword);
    for (const grant of grants) {
      await directoryDB.changeDoc(
        grant,
        (d: MindooDoc) => {
          const data = d.getData();
          if (rights.depositPrefixes) data.depositPrefixes = [...new Set(rights.depositPrefixes)];
          if (rights.accessPrefixes) data.accessPrefixes = [...new Set(rights.accessPrefixes)];
          if (rights.depositDocIdPrefixes) {
            const merged = { ...((data.depositDocIdPrefixes as Record<string, string[]> | undefined) ?? {}) };
            for (const [prefix, ids] of Object.entries(rights.depositDocIdPrefixes)) merged[prefix] = [...new Set(ids)];
            data.depositDocIdPrefixes = merged;
          }
          if (rights.depositDatabases) {
            const merged = { ...((data.depositDatabases as Record<string, string[]> | undefined) ?? {}) };
            for (const [dbId, ids] of Object.entries(rights.depositDatabases)) {
              if (ids.length) merged[dbId] = [...new Set(ids)];
              else delete merged[dbId];
            }
            data.depositDatabases = merged;
          }
        },
        { signingKeyPair, signingKeyPassword: administrationPrivateKeyPassword },
      );
    }
    await this.updateUnifiedCache();
  }

  /**
   * Whether the current user holds the deposit right on `dbid` (§6.10): a
   * `doc_deposit` allow rule matches and no deny does. Says nothing about the
   * read gate; callers check {@link canReadDatabase} first.
   */
  async canDepositDatabase(dbid: string): Promise<boolean> {
    if (dbid === DIRECTORY_DB_ID || dbid === USER_DIRECTORY_DB_ID) return false;
    const currentUser = await this.tenant.getCurrentUserId();
    const access = await this.evaluateDbAccessModeForSigningKey({ dbid, signingKey: currentUser.userSigningPublicKey });
    return access.mode === "deposit";
  }

  private async depositRule(ruleId: string | undefined): Promise<AclRuleDoc | null> {
    if (!ruleId) return null;
    const head = await this.getDirectoryStateHead();
    return (head.rulesByType.get("doc_deposit") ?? []).find((r) => r.ruleId === ruleId) ?? null;
  }

  /**
   * Whether the current user may open and sync `dbid` under the database read
   * gate (`doc_read`, §6.6). The client-side counterpart of
   * {@link evaluateDbAccessForSigningKey}'s read gate: it evaluates the
   * `doc_read` policy for the current user against the directory head. The
   * `"directory"` database is never gated and the tenant admin is always
   * exempt. This does NOT apply the tenant-wide database-id allowlist
   * ({@link isDatabaseAllowed}); callers enforce both gates.
   */
  async canReadDatabase(dbid: string): Promise<boolean> {
    if (dbid === DIRECTORY_DB_ID || dbid === USER_DIRECTORY_DB_ID) return true;
    const currentUser = await this.tenant.getCurrentUserId();
    if (await this.isAdminKeyNow(currentUser.userSigningPublicKey)) return true;
    // The personal-database invariant (§6.11) decides first, policy on top.
    const personal = await this.evaluatePersonalDatabaseAccess({ dbid, signingKey: currentUser.userSigningPublicKey });
    if (personal && personal.mode !== "read") return false;
    const decision = await this.canDo("doc_read", dbid);
    return decision.allowed;
  }

  // -------------------------------------------------------------------------
  // Access-control authoring API (docs/accesscontrol.md §6). All writes are
  // admin-signed and encrypted with `$publicinfos` so the sync server can read
  // the Tier 1-relevant policy. Creating `acl_defaultpolicy` is what activates
  // access control for the tenant (§6.1).
  // -------------------------------------------------------------------------

  /**
   * Create or update the tenant-wide default policy (§6.1). The mere existence
   * of this document activates access control. Only the fields supplied are
   * written; omit a field to leave it unset (interpreted as its default).
   */
  async setDefaultAccessPolicy(
    policy: Partial<Omit<DefaultAccessPolicyDoc, "form" | "type">>,
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void> {
    validateAccessPolicy(policy);
    await this.writePolicyDoc(
      ACL_DEFAULT_POLICY_DOC_ID,
      policy,
      administrationPrivateKey,
      administrationPrivateKeyPassword,
    );
  }

  async requireV2EntrySignatures(
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<{ since: number; changed: boolean }> {
    const head = await this.getDirectoryStateHead();
    const existing = head.defaultPolicy?.requireMetadataSignatureSince;
    if (typeof existing === "number" && Number.isFinite(existing)) {
      return { since: existing, changed: false };
    }
    const since = semanticNow();
    await this.setDefaultAccessPolicy(
      head.defaultPolicy
        ? { requireMetadataSignatureSince: since }
        : // No policy document yet: writing one is what activates access
          // control, so it carries the master switch, exactly as a new tenant
          // gets it from the factory.
          { disableAllAccessChecksAndPolicies: true, requireMetadataSignatureSince: since },
      administrationPrivateKey,
      administrationPrivateKeyPassword,
    );
    return { since, changed: true };
  }

  /**
   * Create or update a per-database policy override (§6.2). Fields set here
   * override the tenant default for `dbid`; unset fields inherit it.
   */
  async setDatabaseAccessPolicy(
    dbid: string,
    policy: Partial<Omit<DefaultAccessPolicyDoc, "form" | "type">>,
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void> {
    validateAccessPolicy(policy);
    if (policy.personalDatabasePrefixes !== undefined) {
      throw new Error("personalDatabasePrefixes is a tenant-level setting; set it on the default policy");
    }
    if (policy.llm !== undefined) {
      throw new Error("llm is a tenant-level setting; set it on the default policy");
    }
    if (policy.media !== undefined) {
      throw new Error("media is a tenant-level setting; set it on the default policy");
    }
    if (policy.events !== undefined) {
      throw new Error("events is a tenant-level setting; set it on the default policy");
    }
    await this.writePolicyDoc(
      aclDbPolicyDocId(dbid),
      policy,
      administrationPrivateKey,
      administrationPrivateKeyPassword,
    );
  }

  /** Shared writer for default / per-db policy documents. */
  private async writePolicyDoc(
    docId: string,
    policy: Partial<Omit<DefaultAccessPolicyDoc, "form" | "type">>,
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void> {
    const baseTenant = this.tenant as BaseMindooTenant;
    const directoryDB = await this.getDirectoryDB();
    const adminSigningKeyPair: SigningKeyPair = await this.adminKeyPair(administrationPrivateKey, administrationPrivateKeyPassword);
    const doc = await this.getOrCreateAclDoc(
      directoryDB,
      docId,
      adminSigningKeyPair,
      administrationPrivateKeyPassword,
    );
    await directoryDB.changeDoc(
      doc,
      async (d: MindooDoc) => {
        const data = d.getData();
        data.form = ACCESS_CONTROL_FORM;
        data.type = "defaultpolicy";
        for (const [key, value] of Object.entries(policy)) {
          if (value !== undefined) data[key] = value;
        }
      },
      {
        signingKeyPair: adminSigningKeyPair,
        signingKeyPassword: administrationPrivateKeyPassword,
      },
    );
    await this.updateUnifiedCache();
  }

  /**
   * Create or replace an access-control rule (§6.3). A rule with `withfields`
   * is Tier 2 (client-enforced); otherwise it is Tier 1 (server-enforced). The
   * spec is validated before writing.
   */
  async createAccessRule(
    rule: {
      ruleId: string;
      type: RuleType;
      dbid?: string;
      action?: "allow" | "deny";
      users_hashes?: string[];
      /** Usernames to target; resolved to their (salted v2) hashes. */
      usernames?: string[];
      /** Group names to target; resolved to their (salted v2) hashes. */
      groups?: string[];
      withfields?: WithFieldClause[];
      description?: string;
      /** `doc_deposit` only (§6.10): largest number of recipient wraps per deposited document. */
      maxRecipients?: number;
      /** `doc_deposit` only (§6.10): allowed prefixes of deposited document ids. */
      docIdPrefixes?: string[];
    },
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void> {
    // Resolve any username/group names into hashes and merge with explicit
    // hashes / pseudo-tokens (§6.3). Names are hashed the same way as
    // membership entries so they intersect the acting user's identity set.
    const resolvedHashes = await this.resolveRuleTargetHashes(rule);

    const ruleDoc: AclRuleDoc = {
      form: ACCESS_CONTROL_FORM,
      type: rule.type,
      ruleId: rule.ruleId,
      description: rule.description,
      dbid: rule.dbid ?? "*",
      withfields: rule.withfields,
      users_hashes: Array.from(resolvedHashes),
      users_encrypted: await this.encryptRuleTargetsForTenant({
        usernames: rule.usernames ?? [],
        groups: rule.groups ?? [],
      }),
      action: rule.action ?? "allow",
      ...(rule.maxRecipients !== undefined ? { maxRecipients: rule.maxRecipients } : {}),
      ...(rule.docIdPrefixes !== undefined ? { docIdPrefixes: [...new Set(rule.docIdPrefixes)] } : {}),
    };
    // Fail fast on malformed clauses / operators (§6.3 closed set).
    validateAclRule(ruleDoc);

    const baseTenant = this.tenant as BaseMindooTenant;
    const directoryDB = await this.getDirectoryDB();
    const adminSigningKeyPair: SigningKeyPair = await this.adminKeyPair(administrationPrivateKey, administrationPrivateKeyPassword);
    const doc = await this.getOrCreateAclDoc(
      directoryDB,
      aclRuleDocId(rule.ruleId),
      adminSigningKeyPair,
      administrationPrivateKeyPassword,
    );
    await directoryDB.changeDoc(
      doc,
      async (d: MindooDoc) => {
        const data = d.getData();
        data.form = ACCESS_CONTROL_FORM;
        data.type = ruleDoc.type;
        data.ruleId = ruleDoc.ruleId;
        data.dbid = ruleDoc.dbid;
        data.action = ruleDoc.action;
        data.users_hashes = ruleDoc.users_hashes;
        data.users_encrypted = ruleDoc.users_encrypted;
        if (ruleDoc.description !== undefined) data.description = ruleDoc.description;
        if (ruleDoc.withfields !== undefined) data.withfields = ruleDoc.withfields;
        if (ruleDoc.maxRecipients !== undefined) data.maxRecipients = ruleDoc.maxRecipients;
        else if (data.maxRecipients !== undefined) delete data.maxRecipients;
        if (ruleDoc.docIdPrefixes?.length) data.docIdPrefixes = ruleDoc.docIdPrefixes;
        else if (data.docIdPrefixes !== undefined) delete data.docIdPrefixes;
      },
      {
        signingKeyPair: adminSigningKeyPair,
        signingKeyPassword: administrationPrivateKeyPassword,
      },
    );
    await this.updateUnifiedCache();
  }

  /**
   * List access-control rules currently in effect (§9), optionally filtered by
   * operation type and/or database. Rules with `dbid: "*"` match any database.
   */
  async listRules(
    filter?: { type?: RuleType; dbid?: string },
  ): Promise<Array<AclRuleDoc & { targets?: RuleTargets }>> {
    const head = await this.getDirectoryStateHead();
    const out: Array<AclRuleDoc & { targets?: RuleTargets }> = [];
    for (const [type, rules] of head.rulesByType) {
      if (filter?.type && filter.type !== type) continue;
      for (const rule of rules) {
        if (filter?.dbid && rule.dbid !== filter.dbid && rule.dbid !== "*") continue;
        const targets = await this.decryptRuleTargetsForTenant(rule.users_encrypted);
        out.push(targets ? { ...rule, targets } : rule);
      }
    }
    return out;
  }

  /** Delete an access-control rule by id (§9): a soft-delete of its document. */
  async deleteRule(
    ruleId: string,
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void> {
    const baseTenant = this.tenant as BaseMindooTenant;
    const directoryDB = await this.getDirectoryDB();
    const adminSigningKeyPair: SigningKeyPair = await this.adminKeyPair(administrationPrivateKey, administrationPrivateKeyPassword);
    try {
      await directoryDB.deleteDocument(aclRuleDocId(ruleId), {
        signingKeyPair: adminSigningKeyPair,
        signingKeyPassword: administrationPrivateKeyPassword,
      });
    } catch (error) {
      this.logger.debug(`deleteRule: rule ${ruleId} not found or already deleted: ${error}`);
    }
    await this.updateUnifiedCache();
  }

  /**
   * Add (or refresh) a trusted witness (§6.4). The witness document is keyed by
   * a fingerprint of its public key so add/remove are symmetric.
   */
  async addTrustedWitness(
    witness: { witnessPublicKey: string; serverUrl?: string },
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void> {
    const baseTenant = this.tenant as BaseMindooTenant;
    const directoryDB = await this.getDirectoryDB();
    const adminSigningKeyPair: SigningKeyPair = await this.adminKeyPair(administrationPrivateKey, administrationPrivateKeyPassword);
    // Trusted witnesses decide whose receipt times count (§6.13): root only.
    await this.rootKeyPair(administrationPrivateKey, administrationPrivateKeyPassword, "add trusted witnesses");
    const fingerprint = await this.sha256Hex(witness.witnessPublicKey);
    const doc = await this.getOrCreateAclDoc(
      directoryDB,
      aclTrustedWitnessDocId(fingerprint),
      adminSigningKeyPair,
      administrationPrivateKeyPassword,
    );
    await directoryDB.changeDoc(
      doc,
      async (d: MindooDoc) => {
        const data = d.getData();
        data.form = ACCESS_CONTROL_FORM;
        data.type = "trustedwitness";
        data.witnessPublicKey = witness.witnessPublicKey;
        if (witness.serverUrl !== undefined) data.serverUrl = witness.serverUrl;
      },
      { signingKeyPair: adminSigningKeyPair, signingKeyPassword: administrationPrivateKeyPassword },
    );
    await this.updateUnifiedCache();
  }

  /** Remove a trusted witness by its public key (§6.4): soft-deletes its document. */
  async removeTrustedWitness(
    witnessPublicKey: string,
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void> {
    const baseTenant = this.tenant as BaseMindooTenant;
    const directoryDB = await this.getDirectoryDB();
    const adminSigningKeyPair: SigningKeyPair = await this.adminKeyPair(administrationPrivateKey, administrationPrivateKeyPassword);
    await this.rootKeyPair(administrationPrivateKey, administrationPrivateKeyPassword, "remove trusted witnesses");
    const fingerprint = await this.sha256Hex(witnessPublicKey);
    try {
      await directoryDB.deleteDocument(aclTrustedWitnessDocId(fingerprint), {
        signingKeyPair: adminSigningKeyPair,
        signingKeyPassword: administrationPrivateKeyPassword,
      });
    } catch (error) {
      this.logger.debug(`removeTrustedWitness: witness not found: ${error}`);
    }
    await this.updateUnifiedCache();
  }

  /**
   * Add device key pairs to a user's grant (§6.5 key rollover / new device).
   * Pairs are merged by signing key (a pair with an already-present signing key
   * updates its encryption key/label). See {@link mergeKeyPairs}.
   */
  async addUserKeys(
    username: string,
    keyPairs: GrantKeyPair[],
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
    distributeKeyIds?: string[],
  ): Promise<void> {
    const now = semanticNow();
    const additions = keyPairs.map((pair) => {
      const trimmedLabel = typeof pair.label === "string" ? pair.label.trim() : "";
      const next: GrantKeyPair = {
        signingPublicKey: pair.signingPublicKey,
        encryptionPublicKey: pair.encryptionPublicKey,
        addedAt: pair.addedAt ?? now,
      };
      if (trimmedLabel.length > 0) next.label = trimmedLabel;
      if (pair.revoked) {
        next.revoked = true;
        if (typeof pair.revokedAt === "number") next.revokedAt = pair.revokedAt;
      }
      const wrapped =
        typeof pair.joinResponseWrapped === "string" ? pair.joinResponseWrapped.trim() : "";
      if (wrapped) next.joinResponseWrapped = wrapped;
      return next;
    });
    await this.editGrantArrays(
      username,
      administrationPrivateKey,
      administrationPrivateKeyPassword,
      (data) => {
        applyKeyPairFields(data, mergeKeyPairs(extractKeyPairs(data), additions));
      },
    );
    // Device enrollment no longer re-wraps named keys: wraps target User-Keys,
    // which do not change when a device is added. An existing approved device
    // wraps the User-Key for the new device instead.
    if (distributeKeyIds !== undefined && distributeKeyIds.length > 0) {
      await this.autoDistributeKeysToUser(
        username,
        distributeKeyIds,
        administrationPrivateKey,
        administrationPrivateKeyPassword,
      );
    }
  }

  /** Whether the grant lists exactly this active device, and with a join bootstrap. */
  async hasDeviceJoinBootstrap(device: PublicUserId): Promise<boolean> {
    return (await this.findGrantAccessDocuments(device.username)).some((grant) =>
      extractActiveKeyPairs(grant.getData()).some(
        (pair) =>
          signingKeysEqual(pair.signingPublicKey, device.userSigningPublicKey) &&
          pair.encryptionPublicKey === device.userEncryptionPublicKey &&
          !!pair.joinResponseWrapped,
      ),
    );
  }

  /**
   * Store a per-device RSA-hybrid join bootstrap (`username` + optional
   * `tenantLabel`) on the matching `userKeyPairs` entry. The blob is
   * `$publicinfos`-readable so device discovery can forward it; only the
   * device's encryption private key can unwrap it.
   */
  async attachDeviceJoinBootstrap(
    username: string,
    signingPublicKey: string,
    wrappedJoinResponse: string,
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void> {
    const wrapped = wrappedJoinResponse.trim();
    if (!wrapped) {
      throw new Error("Cannot attach device join bootstrap: wrappedJoinResponse is empty");
    }
    let found = false;
    await this.editGrantArrays(
      username,
      administrationPrivateKey,
      administrationPrivateKeyPassword,
      (data) => {
        const next = extractKeyPairs(data).map((pair) => {
          if (!signingKeysEqual(pair.signingPublicKey, signingPublicKey)) return pair;
          found = true;
          return { ...pair, joinResponseWrapped: wrapped };
        });
        applyKeyPairFields(data, next);
      },
    );
    if (!found) {
      throw new Error(
        `Cannot attach device join bootstrap: no granted device matches the signing key for "${username}"`,
      );
    }
  }

  /**
   * Revoke keys from a user's grant (§6.5 revoke a device/key). A device is
   * identified by its signing key; revoking a signing key marks its entire
   * paired entry revoked. `encryptionKeys` additionally targets any pair whose
   * encryption key matches (kept for callers that target encryption keys
   * directly).
   *
   * Revoked pairs are RETAINED on the grant document with `revoked: true` and a
   * `revokedAt` timestamp (instead of being deleted), so admin UIs can list and
   * optionally restore revoked devices. They are excluded from the active key
   * arrays (via {@link applyKeyPairFields}), so the server/auth treat them as
   * having no access — identical observable behavior to the previous
   * delete-based revocation.
   */
  async removeUserKeys(
    username: string,
    signingKeys: string[],
    encryptionKeys: string[],
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void> {
    const signingToRemove = new Set(signingKeys);
    const encToRemove = new Set(encryptionKeys);
    const revokedAt = semanticNow();
    await this.editGrantArrays(
      username,
      administrationPrivateKey,
      administrationPrivateKeyPassword,
      (data) => {
        const next = extractKeyPairs(data).map((pair) => {
          if (pair.revoked) return pair; // already revoked; keep timestamp
          const targeted =
            signingToRemove.has(pair.signingPublicKey) ||
            (pair.encryptionPublicKey.length > 0 && encToRemove.has(pair.encryptionPublicKey));
          if (!targeted) return pair;
          return { ...pair, revoked: true, revokedAt };
        });
        applyKeyPairFields(data, next);
      },
    );
  }

  /**
   * Set or clear the label of a device's key pair, identified by its signing
   * public key (§6.5). An empty/whitespace `label` clears it. No-op if no pair
   * with that signing key exists on the user's grant.
   */
  async setKeyPairLabel(
    username: string,
    signingPublicKey: string,
    label: string,
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void> {
    const trimmedLabel = typeof label === "string" ? label.trim() : "";
    await this.editGrantArrays(
      username,
      administrationPrivateKey,
      administrationPrivateKeyPassword,
      (data) => {
        const pairs = extractKeyPairs(data);
        let changed = false;
        const next = pairs.map((pair) => {
          if (pair.signingPublicKey !== signingPublicKey) return pair;
          changed = true;
          if (trimmedLabel.length > 0) {
            return { ...pair, label: trimmedLabel };
          }
          // Clear the label by dropping the field entirely, preserving any
          // retained-revocation flags (§6.5).
          const { label: _dropLabel, ...rest } = pair;
          return rest;
        });
        // Only rewrite when this grant actually carries the targeted key, to
        // avoid touching other grant documents for the same user.
        if (changed) applyKeyPairFields(data, next);
      },
    );
  }

  /**
   * Request a remote wipe of specific devices (§6.5). Targets devices by signing
   * public key; the values are stored self-contained in
   * `wipeRequestedForSigningKeys` so they survive key removal. This is an
   * explicit, opt-in directive and is independent of revocation.
   */
  async requestDeviceWipe(
    username: string,
    signingKeys: string[],
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void> {
    await this.editGrantArrays(
      username,
      administrationPrivateKey,
      administrationPrivateKeyPassword,
      (data) => {
        data.wipeRequestedForSigningKeys = unionStrings(
          extractWipeRequestedSigningKeys(data),
          signingKeys,
        );
      },
    );
  }

  /** Cancel a previously-requested device wipe for the given signing keys (§6.5). */
  async cancelDeviceWipe(
    username: string,
    signingKeys: string[],
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void> {
    const toCancel = new Set(signingKeys);
    await this.editGrantArrays(
      username,
      administrationPrivateKey,
      administrationPrivateKeyPassword,
      (data) => {
        data.wipeRequestedForSigningKeys = extractWipeRequestedSigningKeys(data).filter(
          (k) => !toCancel.has(k),
        );
      },
    );
  }

  /**
   * Read the current grant overview for a user, for prefilling an admin
   * "manage user" UI: the decrypted user-details payload (requires the tenant
   * default key, which the admin client holds), the active device key pairs,
   * and the retained revoked device key pairs (each with its `revokedAt` and
   * remote-wipe status). Devices are de-duplicated by signing key across the
   * user's grant documents (most recent wins).
   */
  async getUserGrantOverview(username: string): Promise<{
    details: DirectoryUserDetails | null;
    activeDevices: GrantKeyPairInfo[];
    revokedDevices: Array<GrantKeyPair & { wipeRequested: boolean }>;
  }> {
    const grants = await this.findGrantAccessDocuments(username);
    const active = new Map<string, GrantKeyPairInfo>();
    const revoked = new Map<string, GrantKeyPair & { wipeRequested: boolean }>();
    let details: DirectoryUserDetails | null = null;
    for (const grant of grants) {
      const data = grant.getData();
      const wipeRequestedKeys = new Set(extractWipeRequestedSigningKeys(data));
      for (const pair of extractActiveKeyPairs(data)) {
        active.set(pair.signingPublicKey, {
          ...pair,
          wipeRequested: wipeRequestedKeys.has(pair.signingPublicKey),
        });
        revoked.delete(pair.signingPublicKey);
      }
      for (const pair of extractRevokedKeyPairs(data)) {
        if (active.has(pair.signingPublicKey)) continue;
        revoked.set(pair.signingPublicKey, {
          ...pair,
          wipeRequested: wipeRequestedKeys.has(pair.signingPublicKey),
        });
      }
      if (typeof data.user_details_encrypted === "string" && data.user_details_encrypted) {
        const decoded = await this.decryptUserDetailsForTenant(data);
        if (decoded) details = decoded;
      }
    }
    return {
      details,
      activeDevices: Array.from(active.values()),
      revokedDevices: Array.from(revoked.values()),
    };
  }

  /**
   * Apply a batch of admin-signed edits to a user's grant in a single change per
   * grant document (docs/accesscontrol.md §6.5). In one pass this:
   *  - rewrites `user_details_encrypted` (when `changes.details` is supplied),
   *  - recomputes the `identity_hashes` bundle + version (the per-user backfill
   *    trigger for grants written before the bundle existed),
   *  - sets per-device labels (`deviceLabels`: signing key → label; empty clears),
   *  - revokes devices (`revokeSigningKeys`: marks `revoked:true` + `revokedAt`,
   *    retaining the pair) and restores devices (`restoreSigningKeys`: clears the
   *    revoked flags, moving the key back to active and dropping any wipe flag),
   *  - and sets the remote-wipe set (`wipeSigningKeys`, authoritative when
   *    supplied) minus any restored keys.
   *
   * This is the SDK primitive behind the Haven "Manage user" dialog's batched
   * Save: every staged change is committed atomically per grant document.
   */
  async updateUserGrant(
    username: string,
    changes: {
      details?: DirectoryUserDetails;
      deviceLabels?: Record<string, string>;
      revokeSigningKeys?: string[];
      restoreSigningKeys?: string[];
      wipeSigningKeys?: string[];
      /**
       * Device self-grant delegation (docs/userkeys.md §9): a public key
       * grants (or replaces) it, `null` revokes it, `undefined` leaves it.
       */
      deviceSelfGrant?: string | null;
    },
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void> {
    const revokeSet = new Set(changes.revokeSigningKeys ?? []);
    const restoreSet = new Set(changes.restoreSigningKeys ?? []);
    const labels = changes.deviceLabels ?? {};
    const now = semanticNow();

    // Precompute async-derived fields before the (sync) per-doc mutate.
    const userDetailsEncrypted = changes.details
      ? await this.encryptUserDetailsForTenant(
          this.buildUserDetailsPayload(username, changes.details),
        )
      : null;
    const identityHashes = await this.computeIdentityHashes(username);
    // Devices this person certified (userkeys.md §9.6) can be revoked and
    // wiped here like listed ones, although they are not on the grant.
    const certifiedByHash = new Map<string, DeviceCertificatePayload[]>();
    for (const grant of await this.findGrantAccessDocuments(username)) {
      const hash = grant.getData().username_hash;
      if (typeof hash === "string" && !certifiedByHash.has(hash)) {
        certifiedByHash.set(hash, await this.certificatesOfPerson(hash));
      }
    }

    await this.editGrantArrays(
      username,
      administrationPrivateKey,
      administrationPrivateKeyPassword,
      (data) => {
        if (userDetailsEncrypted !== null) {
          data.user_details_encrypted = userDetailsEncrypted;
          data.user_details_encrypted_key = DEFAULT_TENANT_KEY_ID;
        }
        // Recompute the $publicinfos-readable identity-hash bundle (§6.5).
        data.identity_hashes = identityHashes;
        data.identity_hashes_v = BaseMindooTenantDirectory.IDENTITY_VARIANTS_VERSION;

        // Per-device labels + revoke/restore flags, preserving retention.
        const next = extractKeyPairs(data).map((pair) => {
          let p: GrantKeyPair = pair;
          if (Object.prototype.hasOwnProperty.call(labels, pair.signingPublicKey)) {
            const trimmed = (labels[pair.signingPublicKey] ?? "").trim();
            if (trimmed.length > 0) {
              p = { ...p, label: trimmed };
            } else {
              const { label: _dropLabel, ...rest } = p;
              p = rest;
            }
          }
          if (restoreSet.has(pair.signingPublicKey)) {
            // Un-revoke: clear the retention flags, moving the key back to active.
            const { revoked: _r, revokedAt: _ra, ...rest } = p;
            p = rest;
          } else if (revokeSet.has(pair.signingPublicKey) && !p.revoked) {
            p = { ...p, revoked: true, revokedAt: now };
          }
          return p;
        });
        const certified =
          typeof data.username_hash === "string" ? certifiedByHash.get(data.username_hash) ?? [] : [];
        const isCertifiedOnly = (key: string) =>
          certified.some((c) => signingKeysEqual(c.deviceSigningPublicKey, key)) &&
          !extractActiveKeyPairs(data).some((pair) => signingKeysEqual(pair.signingPublicKey, key));
        for (const cert of certified) {
          const key = cert.deviceSigningPublicKey;
          if (!revokeSet.has(key) || next.some((p) => signingKeysEqual(p.signingPublicKey, key))) continue;
          next.push({
            signingPublicKey: key,
            encryptionPublicKey: cert.deviceEncryptionPublicKey,
            ...(cert.label ? { label: cert.label } : {}),
            revoked: true,
            revokedAt: now,
          });
        }
        // Restoring a certified device only lifts the revocation; it does not
        // turn it into a device listed on the grant.
        const kept = next.filter(
          (p) => !(restoreSet.has(p.signingPublicKey) && isCertifiedOnly(p.signingPublicKey) && !p.revoked),
        );
        applyKeyPairFields(data, kept);

        // Remote-wipe set: authoritative when supplied (else preserve existing),
        // restricted to keys present on this grant doc or certified by its
        // person, and never for restored keys.
        const present = new Set([
          ...kept.map((p) => p.signingPublicKey),
          ...certified.map((c) => c.deviceSigningPublicKey),
        ]);
        const desiredWipe = changes.wipeSigningKeys ?? extractWipeRequestedSigningKeys(data);
        data.wipeRequestedForSigningKeys = Array.from(
          new Set(desiredWipe.filter((k) => present.has(k) && !restoreSet.has(k))),
        );

        if (changes.deviceSelfGrant !== undefined) {
          const existing = extractDeviceSelfGrant(data);
          if (changes.deviceSelfGrant === null) {
            if (existing && existing.revokedAt === undefined) {
              data.deviceSelfGrant = { ...existing, revokedAt: now };
            }
          } else {
            const key = changes.deviceSelfGrant.trim();
            if (!key) throw new Error("deviceSelfGrant must be a PEM public key or null");
            if (
              !existing ||
              existing.revokedAt !== undefined ||
              existing.signingPublicKey.replace(/\s+/g, "") !== key.replace(/\s+/g, "")
            ) {
              data.deviceSelfGrant = { signingPublicKey: key, grantedAt: now };
            }
          }
        }
      },
    );
  }

  /**
   * Predict whether the current user may perform `op` on `dbid` (§9). Pure read;
   * evaluates Tier 1 + Tier 2 against the head directory state, treating the
   * caller as the prospective author. `candidateDoc` supplies the content that
   * `withfields` clauses are checked against; it stands for both the before and
   * the after state, so an `unchanged` clause always passes here (use
   * `MindooDB.canChange` to predict a concrete change). Without a
   * `candidateDoc`, `unchanged` fails closed.
   */
  async canDo(op: RuleType, dbid: string, candidateDoc?: Record<string, unknown>): Promise<AccessDecision> {
    const currentUser = await this.tenant.getCurrentUserId();
    return this.evaluateClientAccess({
      op,
      dbid,
      signingKey: currentUser.userSigningPublicKey,
      // Head selector, NOT Date.now(): un-witnessed directory revisions carry a
      // provisional trusted time stamped at fold time, which can land a tick
      // AFTER a wall clock captured here — an at-`now` query would then miss
      // just-synced policy docs and default-allow. Same rationale as the
      // provisional-entry judgment in BaseMindooDB materialization.
      trustedTime: Number.MAX_SAFE_INTEGER,
      isAuthor: true,
      beforeDoc: candidateDoc ?? null,
      afterDoc: candidateDoc ?? null,
    });
  }

  /**
   * Audit query (§9): would `username` have been allowed to perform `op` on
   * `dbid` at trusted time `at`? Evaluates against the directory state as it was
   * at `at`, so historical decisions can be explained.
   */
  async wasAllowedAt(
    op: RuleType,
    username: string,
    dbid: string,
    at: number,
    candidateDoc?: Record<string, unknown>,
  ): Promise<AccessDecision> {
    const node = await this.syncedDirectoryStateAt(at);
    const identity = await this.buildIdentitySet(username, {
      isAuthor: op === "doc_create",
      groupsByName: node.groupsByName,
    });
    return evaluateAccess({
      op,
      dbid,
      identity,
      node,
      beforeDoc: candidateDoc ?? null,
      afterDoc: candidateDoc ?? null,
      isServer: false,
    });
  }

  // -------------------------------------------------------------------------
  // Key distribution (admin-blind, declarative). ONE singleton document per key
  // (`acl_keydistribution_<keyId>`) is the source of truth for who holds the
  // key. A key-HOLDER wraps every key version to each recipient device's RSA
  // encryption public key; an ADMIN merely signs and writes the document, so an
  // admin outside the recipient set never sees plaintext. Syncing clients
  // reconcile their KeyBag against the head state (docs/accesscontrol.md §13).
  // -------------------------------------------------------------------------

  /**
   * All ACTIVE (non-revoked) RSA encryption public keys (PEM) for `username`
   * across the user's grant documents — one per active device. De-duplicated.
   */
  async getUserEncryptionPublicKeys(username: string): Promise<string[]> {
    const grants = await this.findGrantAccessDocuments(username);
    const keys = new Set<string>();
    for (const grant of grants) {
      for (const pem of extractEncryptionPublicKeys(grant.getData())) {
        if (pem) keys.add(pem);
      }
    }
    return Array.from(keys);
  }

  /**
   * Fingerprint of an RSA encryption public key (PEM): SHA-256 over the decoded
   * SPKI body, first 8 bytes as colon-separated hex. Matches Haven's
   * `getPublicKeyFingerprint`, so the device-map keys built here line up with
   * what Haven UIs display. Stable for a given key value across wrap (key-holder)
   * and reconcile (recipient) sides.
   */
  private async encryptionKeyFingerprint(pem: string): Promise<string> {
    const body = pem
      .replace(/-----BEGIN [^-]+-----/g, "")
      .replace(/-----END [^-]+-----/g, "")
      .replace(/\s+/g, "");
    let source: Uint8Array;
    try {
      source = body ? this.base64ToBytes(body) : new TextEncoder().encode(pem);
    } catch {
      source = new TextEncoder().encode(pem);
    }
    const subtle = this.tenant.getCryptoAdapter().getSubtle();
    const digest = await subtle.digest("SHA-256", source as unknown as BufferSource);
    return Array.from(new Uint8Array(digest).slice(0, 8))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join(":");
  }

  /**
   * Wrap every stored version of `keyId` (from the caller's KeyBag) to ALL
   * active encryption devices of `username`, producing the exact `pushto`
   * device-map shape used by both the distribution doc (`pushto_users_keys`) and
   * the request URI (`KeyDistributionRequest.pushto[].devices`):
   * `deviceEncKeyFingerprint -> { versionFingerprint -> wrappedKey(b64) }`.
   * Throws if the caller does not hold the key or the recipient has no active
   * encryption device.
   */
  async wrapKeyForUserDevices(keyId: string, username: string): Promise<KeyDistributionPushRecipient> {
    const baseTenant = this.tenant as BaseMindooTenant;
    const versions = await baseTenant.fingerprintKeyVersions(keyId);
    if (versions.length === 0) {
      throw new Error(`Cannot wrap key: key "${keyId}" is not in your KeyBag`);
    }
    const devicePems = await this.getUserEncryptionPublicKeys(username);
    if (devicePems.length === 0) {
      throw new Error(`Cannot wrap key: recipient "${username}" has no active encryption device`);
    }
    const rsa = new RSAEncryption(this.tenant.getCryptoAdapter(), this.logger.createChild("RSAEncryption"));
    const devices: Record<string, DeviceWrappedVersions> = {};
    for (const pem of devicePems) {
      const deviceFp = await this.encryptionKeyFingerprint(pem);
      const wrappedByVersion: DeviceWrappedVersions = {};
      for (const version of versions) {
        const wrapped = await rsa.encrypt(version.bytes, pem);
        wrappedByVersion[version.fingerprint] = this.bytesToBase64(wrapped);
      }
      devices[deviceFp] = wrappedByVersion;
    }
    return {
      username,
      username_hash: await this.hashUsernameForWrite(username),
      devices,
    };
  }

  /**
   * Wrap every stored version of `keyId` to the recipient's published User-Key
   * (one wrap per person, not per device). Throws if the caller does not hold
   * the key. Returns `null` when the recipient has no published (non-pending)
   * User-Key — callers treat that as a pending state, not an error.
   *
   * `publicKeyOverride` is the join-bootstrap exception: the admin wraps
   * `default` to the User-Key from the join request before the person has
   * written a device wrap.
   */
  async wrapKeyForUser(
    keyId: string,
    username: string,
    publicKeyOverride?: string,
  ): Promise<KeyDistributionPushRecipient | null> {
    const baseTenant = this.tenant as BaseMindooTenant;
    const versions = await baseTenant.fingerprintKeyVersions(keyId);
    if (versions.length === 0) {
      throw new Error(`Cannot wrap key: key "${keyId}" is not in your KeyBag`);
    }
    let publicKey = publicKeyOverride;
    let fingerprint: string | undefined;
    if (!publicKey) {
      const published = await baseTenant.getUserKeyManager().publishedUserKeyFor(username);
      // Wrap even while the User-Key document is still pending (no device
      // wraps yet). The public key is already the person's; later devices
      // unwrap `default` from this document after they import the User-Key.
      if (!published) {
        this.logger.warn(
          `wrapKeyForUser: no published User-Key for "${username}" — cannot wrap "${keyId}"`,
        );
        return null;
      }
      publicKey = published.publicKey;
      // Derive the map key from the PEM we actually encrypt to, never from the
      // document's fingerprint field. If the two ever disagree, the recipient
      // finds a wrap under its own fingerprint that its private key cannot
      // open — an undebuggable "wrong User-Key or corrupt wrap".
      const derived = await this.encryptionKeyFingerprint(publicKey);
      if (published.fingerprint && published.fingerprint !== derived) {
        this.logger.warn(
          `wrapKeyForUser: User-Key document for "${username}" is inconsistent — ` +
            `fingerprint field says ${published.fingerprint} but its publicKey hashes to ${derived}; ` +
            `wrapping "${keyId}" under ${derived}`,
        );
      }
      fingerprint = derived;
    }
    if (!fingerprint) {
      fingerprint = await this.encryptionKeyFingerprint(publicKey);
    }
    const rsa = new RSAEncryption(this.tenant.getCryptoAdapter(), this.logger.createChild("RSAEncryption"));
    const wrappedByVersion: DeviceWrappedVersions = {};
    for (const version of versions) {
      const wrapped = await rsa.encrypt(version.bytes, publicKey);
      wrappedByVersion[version.fingerprint] = this.bytesToBase64(wrapped);
    }
    return {
      username,
      username_hash: await this.hashUsernameForWrite(username),
      devices: { [fingerprint]: wrappedByVersion },
    };
  }

  /**
   * Whether the distribution of `keyId` reaches `username` through a User-Key:
   * one of their wrap entries is addressed to a fingerprint that is not an
   * encryption key of their own grant devices. False when the person is not in
   * `pushto`, has no wrap entries, or only has per-device wraps from before
   * User-Keys (docs/userkeys.md §4.5).
   */
  async isKeyDistributedViaUserKey(keyId: string, username: string): Promise<boolean> {
    await this.updateUnifiedCache();
    const entry = this.keyDistributionCache.get(keyId);
    if (!entry) return false;
    const myHashes = new Set(await this.usernameHashCandidates(username));
    const wrapFingerprints = Object.keys(entry.pushto_users_keys)
      .map((entryKey) => entryKey.split("|"))
      .filter(([hash, fingerprint]) => myHashes.has(hash) && Boolean(fingerprint))
      .map(([, fingerprint]) => fingerprint);
    if (wrapFingerprints.length === 0) return false;
    const deviceFingerprints = new Set<string>();
    for (const pem of await this.getUserEncryptionPublicKeys(username)) {
      deviceFingerprints.add(await this.encryptionKeyFingerprint(pem));
    }
    return wrapFingerprints.some((fingerprint) => !deviceFingerprints.has(fingerprint));
  }

  /**
   * The canonical write-time hash for `username` (the value stored in
   * `pushto_users_hashes` / `pullfrom_users_hashes`). Exposed so callers (the
   * Haven dialog/session) can build `pullfrom` entries for users they are
   * removing.
   */
  async getUsernameHash(username: string): Promise<string> {
    return this.hashUsernameForWrite(username);
  }

  /**
   * All hash forms a given username could be stored as (v1/v2/v3). Public so
   * User-Key lookup can scan `userdirectory` the same way grants are found.
   */
  async getUsernameHashCandidates(username: string): Promise<string[]> {
    return this.usernameHashCandidates(username);
  }

  /**
   * The version manifest (`{createdAt, fingerprint}`) of `keyId` from the
   * caller's KeyBag. The single source of truth for the distribution's
   * `keyVersions`. Empty when the key is not held.
   */
  async getKeyVersionManifest(keyId: string): Promise<KeyVersionRef[]> {
    const versions = await (this.tenant as BaseMindooTenant).fingerprintKeyVersions(keyId);
    return versions.map((v) => ({ createdAt: v.createdAt, fingerprint: v.fingerprint }));
  }

  /** Encrypt a UTF-8 string with the tenant default key, base64-encoded. */
  private async encryptToDefaultField(plaintext: string): Promise<string> {
    const payload = new TextEncoder().encode(plaintext);
    const encrypted = await this.tenant.encryptPayload(payload, DEFAULT_TENANT_KEY_ID);
    return this.uint8ArrayToBase64(encrypted);
  }

  /**
   * Admin-sign and upsert the singleton `acl_keydistribution_<keyId>` document
   * from a {@link KeyDistributionRequest} (built in-dialog or decoded from a
   * request URI). The full desired state is written each time. Validates the
   * structural invariants plus, against the directory, that every `pushto` user
   * has an active grant and every active device is covered by wrapped material.
   */
  async publishKeyDistribution(
    request: KeyDistributionRequest,
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void> {
    const keyId = request.keyId;

    // Fold per-recipient device maps into the doc's flat `<hash>|<deviceFp>` map.
    const pushtoUsersKeys: Record<string, DeviceWrappedVersions> = {};
    for (const p of request.pushto) {
      for (const [deviceFp, wrapped] of Object.entries(p.devices)) {
        pushtoUsersKeys[`${p.username_hash}|${deviceFp}`] = wrapped;
      }
    }
    const pushtoHashes = request.pushto.map((p) => p.username_hash);
    const pullfromHashes = request.pullfrom.map((p) => p.username_hash);

    validateKeyDistribution({
      keyId,
      keyVersions: request.keyVersions,
      pushto_users_hashes: pushtoHashes,
      pullfrom_users_hashes: pullfromHashes,
      pushto_users_keys: pushtoUsersKeys,
    });

    // Directory-level validation: every pushto user must have an active grant.
    // Coverage is per published User-Key epoch (or per device for service
    // accounts that have no User-Key).
    const manifestFps = new Set(request.keyVersions.map((v) => v.fingerprint));
    for (const p of request.pushto) {
      const userKeys = await this.getUserPublicKeys(p.username);
      if (!userKeys) {
        throw new Error(`Cannot publish: pushto user "${p.username}" has no active grant`);
      }
      const baseTenant = this.tenant as BaseMindooTenant;
      const published = await baseTenant.getUserKeyManager().publishedUserKeyFor(p.username);
      if (published) {
        // Pending documents are the join-bootstrap case: the admin wraps
        // `default` to the join-request User-Key before the person has written
        // a device wrap. Coverage is still per User-Key fingerprint.
        const wrapped = p.devices[published.fingerprint];
        if (!wrapped) {
          throw new Error(
            `Cannot publish: pushto user "${p.username}" has no wrap for their User-Key`,
          );
        }
        const covered = Object.keys(wrapped);
        if (covered.length !== manifestFps.size || covered.some((fp) => !manifestFps.has(fp))) {
          throw new Error(
            `Cannot publish: User-Key coverage for "${p.username}" does not match the version manifest`,
          );
        }
        continue;
      }
      const activePems = await this.getUserEncryptionPublicKeys(p.username);
      for (const pem of activePems) {
        const deviceFp = await this.encryptionKeyFingerprint(pem);
        const wrapped = p.devices[deviceFp];
        if (!wrapped) {
          throw new Error(
            `Cannot publish: pushto user "${p.username}" has an active device without wrapped key material (re-wrap required)`,
          );
        }
        const covered = Object.keys(wrapped);
        if (covered.length !== manifestFps.size || covered.some((fp) => !manifestFps.has(fp))) {
          throw new Error(
            `Cannot publish: device coverage for "${p.username}" does not match the version manifest`,
          );
        }
      }
    }

    const titleEncrypted = await this.encryptToDefaultField(request.title ?? keyId);
    const commentEncrypted = request.comment
      ? await this.encryptToDefaultField(request.comment)
      : undefined;
    const pushtoUsernamesEncrypted = await this.encryptToDefaultField(
      JSON.stringify(request.pushto.map((p) => p.username)),
    );
    const pullfromUsernamesEncrypted = await this.encryptToDefaultField(
      JSON.stringify(request.pullfrom.map((p) => p.username)),
    );

    const docId = aclKeyDistributionDocId(keyId);
    const baseTenant = this.tenant as BaseMindooTenant;
    const directoryDB = await this.getDirectoryDB();
    const adminSigningKeyPair: SigningKeyPair = await this.adminKeyPair(administrationPrivateKey, administrationPrivateKeyPassword);
    const doc = await this.getOrCreateAclDoc(
      directoryDB,
      docId,
      adminSigningKeyPair,
      administrationPrivateKeyPassword,
    );
    await directoryDB.changeDoc(
      doc,
      async (d: MindooDoc) => {
        const data = d.getData();
        data.form = ACCESS_CONTROL_FORM;
        data.type = KEY_DISTRIBUTION_TYPE;
        data.keyId = keyId;
        data.keyVersions = request.keyVersions.map((v) => ({
          createdAt: v.createdAt,
          fingerprint: v.fingerprint,
        }));
        data.preparedByPublicKey = request.preparedByPublicKey;
        data.title_encrypted = titleEncrypted;
        data.title_encrypted_key = "default";
        if (commentEncrypted !== undefined) {
          data.comment_encrypted = commentEncrypted;
          data.comment_encrypted_key = "default";
        } else {
          delete data.comment_encrypted;
          delete data.comment_encrypted_key;
        }
        // Only what differs: a list or map that is replaced wins as a whole when
        // two versions are merged, and somebody another administrator added at the
        // same time would lose the key. The names cannot be merged, see namesBehind.
        bringList(data, "pushto_users_hashes", pushtoHashes);
        data.pushto_users_encrypted = pushtoUsernamesEncrypted;
        data.pushto_users_encrypted_key = "default";
        bringMap(data, "pushto_users_keys", pushtoUsersKeys);
        bringList(data, "pullfrom_users_hashes", pullfromHashes);
        data.pullfrom_users_encrypted = pullfromUsernamesEncrypted;
        data.pullfrom_users_encrypted_key = "default";
      },
      {
        signingKeyPair: adminSigningKeyPair,
        signingKeyPassword: administrationPrivateKeyPassword,
      },
    );
    await this.updateUnifiedCache();
  }

  /**
   * Decrypt a `<field>_encrypted` JSON array of strings on a distribution doc.
   * Returns null when the field is missing/unreadable (e.g. the tenant default
   * key is not held).
   */
  private async decryptUsernameArray(
    data: Record<string, unknown>,
    fieldName: string,
  ): Promise<string[] | null> {
    const decoded = await decryptEncryptedField(this.tenant, data, fieldName);
    if (decoded === null) return null;
    try {
      const parsed = JSON.parse(decoded);
      if (Array.isArray(parsed)) {
        return parsed.filter((v): v is string => typeof v === "string");
      }
      return null;
    } catch {
      return null;
    }
  }

  /**
   * The names that belong to `hashes`. After two administrators changed a
   * distribution at the same time the hashes list everybody, but the names are one
   * encrypted text: that of one of them, or unreadable if a client merged both.
   * Whoever is not named there is looked up among the people with a grant. Null if
   * the names cannot be read and not everybody is found.
   */
  private async namesBehind(named: string[] | null, hashes: string[]): Promise<string[] | null> {
    const missing = new Set(hashes);
    const names: string[] = [];
    const take = async (name: string) => {
      const found = (await this.usernameHashCandidates(name)).filter((hash) => missing.delete(hash));
      if (found.length > 0) names.push(name);
    };
    for (const name of named ?? []) await take(name);
    if (missing.size > 0) {
      for (const { username } of [...this.personLookupCache.values()]) await take(username);
    }
    return named || missing.size === 0 ? names : null;
  }

  /** Parse a raw distribution doc's data into a {@link KeyDistributionView}. */
  private async toKeyDistributionView(data: Record<string, unknown>): Promise<KeyDistributionView | null> {
    if (data.type !== KEY_DISTRIBUTION_TYPE || typeof data.keyId !== "string") return null;
    const keyVersions = Array.isArray(data.keyVersions)
      ? (data.keyVersions as unknown[])
          .filter(
            (v): v is KeyVersionRef =>
              !!v && typeof (v as KeyVersionRef).fingerprint === "string",
          )
          .map((v) => ({ createdAt: Number(v.createdAt) || 0, fingerprint: v.fingerprint }))
      : [];
    const title = await decryptEncryptedField(this.tenant, data, "title_encrypted");
    const comment = await decryptEncryptedField(this.tenant, data, "comment_encrypted");
    const strings = (value: unknown): string[] =>
      Array.isArray(value) ? value.filter((h): h is string => typeof h === "string") : [];
    const pushtoHashes = strings(data.pushto_users_hashes);
    const pullfromHashes = strings(data.pullfrom_users_hashes);
    const pushtoUsernames = await this.namesBehind(
      await this.decryptUsernameArray(data, "pushto_users_encrypted"),
      pushtoHashes,
    );
    // Added by one administrator and removed by another at the same time: removing wins.
    const isPulled = await Promise.all(
      (pushtoUsernames ?? []).map(async (name) =>
        (await this.usernameHashCandidates(name)).some((hash) => pullfromHashes.includes(hash)),
      ),
    );
    return {
      keyId: data.keyId,
      title,
      comment,
      keyVersions,
      preparedByPublicKey: typeof data.preparedByPublicKey === "string" ? data.preparedByPublicKey : "",
      pushto_users_hashes: pushtoHashes,
      pushto_users_keys:
        data.pushto_users_keys && typeof data.pushto_users_keys === "object"
          ? (data.pushto_users_keys as Record<string, DeviceWrappedVersions>)
          : {},
      pullfrom_users_hashes: pullfromHashes,
      pushtoUsernames: pushtoUsernames?.filter((_, index) => !isPulled[index]) ?? null,
      pullfromUsernames: await this.namesBehind(
        await this.decryptUsernameArray(data, "pullfrom_users_encrypted"),
        pullfromHashes,
      ),
    };
  }

  /**
   * List all key-distribution documents at the directory head as
   * {@link KeyDistributionView}s (decrypting display fields when the tenant
   * default key is held; null-tolerant otherwise).
   */
  async listKeyDistributions(): Promise<KeyDistributionView[]> {
    const directoryDB = await this.getDirectoryDB();
    await directoryDB.syncStoreChanges();
    await this.updateUnifiedCache();
    const allIds = await directoryDB.getAllDocumentIds();
    const ids = allIds.filter((id) => id.startsWith(ACL_KEY_DISTRIBUTION_PREFIX));
    const views: KeyDistributionView[] = [];
    for (const id of ids) {
      let doc: MindooDoc;
      try {
        doc = await directoryDB.getDocument(id);
      } catch {
        continue;
      }
      if (!doc) continue;
      const view = await this.toKeyDistributionView(doc.getData());
      if (view) views.push(view);
    }
    return views;
  }

  /** Delete the singleton distribution document for `keyId` (admin-signed). */
  async deleteKeyDistribution(
    keyId: string,
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void> {
    const baseTenant = this.tenant as BaseMindooTenant;
    const directoryDB = await this.getDirectoryDB();
    const adminSigningKeyPair: SigningKeyPair = await this.adminKeyPair(administrationPrivateKey, administrationPrivateKeyPassword);
    try {
      await directoryDB.deleteDocument(aclKeyDistributionDocId(keyId), {
        signingKeyPair: adminSigningKeyPair,
        signingKeyPassword: administrationPrivateKeyPassword,
      });
    } catch (error) {
      this.logger.debug(`deleteKeyDistribution: ${keyId} not found or already deleted: ${error}`);
    }
    await this.updateUnifiedCache();
  }

  /**
   * Internal entry point for `MindooTenant.reconcileKeyDistributionsForCurrentUser`'s
   * import pass ({@link KeyBagReconciler}). Unlocks this directory's OWN tenant
   * session key and merges the key versions pushed to `username`. The key never
   * crosses an API boundary — callers cannot supply a foreign one. Returns the
   * imported/removed ids; both empty when the host is locked (no session key).
   */
  async reconcileImportedKeysForCurrentUser(
    username: string,
  ): Promise<{ imported: string[]; removed: string[] }> {
    const baseTenant = this.tenant as BaseMindooTenant;
    const keys: CryptoKey[] = [];
    const userKeys = await baseTenant.getUserKeyManager().getUserKeyCryptoKeysForReconcile();
    keys.push(...userKeys);
    const deviceKey = await baseTenant.getEncryptionPrivateKeyForReconcile();
    if (deviceKey) keys.push(deviceKey);
    if (keys.length === 0) {
      this.logger.debug(
        "reconcileImportedKeysForCurrentUser: no encryption key available; " +
          "skipping import pass (revoke pass still ran)",
      );
      return { imported: [], removed: [] };
    }
    let imported: string[] = [];
    let removed: string[] = [];
    // A wrap is addressed to exactly one of these keys, so every other candidate
    // fails on it by construction. Collect the misses and judge them only once
    // the whole pass is done, otherwise the losing candidates cry wolf on a key
    // that was delivered fine.
    const unopened = new Map<string, string[]>();
    for (const key of keys) {
      const result = await this.reconcileKeyDistributionsWithKey(username, key);
      imported = Array.from(new Set([...imported, ...result.imported]));
      removed = Array.from(new Set([...removed, ...result.removed]));
      for (const [keyId, reason] of result.unopened ?? []) {
        unopened.set(keyId, [...(unopened.get(keyId) ?? []), reason]);
      }
    }
    for (const [keyId, reasons] of unopened) {
      if (imported.includes(keyId)) continue;
      if (await baseTenant.hasDecryptionKey(keyId)) continue;
      this.logger.warn(
        `reconcileKeyDistributions: ${keyId} not unwrapped by any of the ${keys.length} ` +
          `available encryption key(s) (wrong User-Key or corrupt wrap): ${reasons.join(" || ")}`,
      );
    }
    return { imported, removed };
  }

  /**
   * Reconcile the local KeyBag against the directory head for `username`
   * (docs/accesscontrol.md §13), driven by an already-imported RSA-OAEP private
   * {@link CryptoKey} (usage `["decrypt"]`). Pure function of (head, bag):
   * idempotent and convergent, so an offline client catches up after one sync.
   * Private: the only callers are this class's own
   * {@link reconcileImportedKeysForCurrentUser}, which sources the key from the
   * tenant, so no foreign key is ever applied to the bag. Per
   * `acl_keydistribution_` doc:
   *
   *  - **pullfrom** (wins): remove the whole key id from the bag (all versions),
   *    matching the server's key-id-grain blacklist; a no-op when the bag does
   *    not hold it. The KeyBag change feed triggers visibility reconciliation,
   *    purging the scope once the key is gone. Never touches protected ids.
   *  - **pushto**: unwrap own device entries, VERIFY each unwrapped version's
   *    fingerprint against the manifest (reject + log on mismatch), and merge the
   *    missing versions (never destructive). Self-healing: a locally deleted
   *    pushed key is re-imported here.
   *
   * Returns the key ids imported and removed.
   */
  private async reconcileKeyDistributionsWithKey(
    username: string,
    encryptionPrivateCryptoKey: CryptoKey,
  ): Promise<{ imported: string[]; removed: string[]; unopened?: Map<string, string> }> {
    const directoryDB = await this.getDirectoryDB();
    await directoryDB.syncStoreChanges();
    await this.updateUnifiedCache();

    if (this.keyDistributionCache.size === 0) {
      this.logger.warn(
        "reconcileKeyDistributionsWithKey: directory has no key-distribution documents in cache",
      );
      return { imported: [], removed: [] };
    }
    if (!this.keyDistributionCache.has(DEFAULT_TENANT_KEY_ID)) {
      this.logger.warn(
        "reconcileKeyDistributionsWithKey: no acl_keydistribution_default in directory cache",
      );
    }

    const myHashes = new Set(await this.usernameHashCandidates(username));
    // Nameless / pre-adoption devices: also match via the grant's
    // identity_hashes / username_hash looked up by signing public key.
    try {
      const signingKey = (await this.tenant.getCurrentUserId()).userSigningPublicKey;
      const lookup = await this.getUserBySigningPublicKey(signingKey);
      if (lookup) {
        for (const h of await this.identityHashesForLookup(lookup)) {
          myHashes.add(h);
        }
      }
    } catch (error) {
      this.logger.debug(
        `reconcileKeyDistributionsWithKey: signing-key hash supplement failed: ${error}`,
      );
    }

    const baseTenant = this.tenant as BaseMindooTenant;

    const privateKey = encryptionPrivateCryptoKey;
    const rsa = new RSAEncryption(this.tenant.getCryptoAdapter(), this.logger.createChild("RSAEncryption"));

    const imported: string[] = [];
    const removed: string[] = [];
    // keyId -> why this candidate key could not open any of its wraps.
    const unopened = new Map<string, string>();

    for (const [keyId, entry] of this.keyDistributionCache.entries()) {
      if (PROTECTED_DISTRIBUTION_KEY_IDS.includes(keyId)) continue;

      const manifest: KeyVersionRef[] = entry.keyVersions;
      const meInPull = entry.pullfrom_users_hashes.some((h) => myHashes.has(h));
      const meInPush = entry.pushto_users_hashes.some((h) => myHashes.has(h));

      // Pull wins over push if a CRDT merge ever overlapped the lists. Revocation
      // removes the whole key id from the bag (matching the server's key-id-grain
      // blacklist); a no-op when the bag does not hold it.
      if (meInPull) {
        const didRemove = await baseTenant.removeNamedDecryptionKey(keyId);
        if (didRemove) removed.push(keyId);
        continue;
      }

      if (!meInPush) {
        if (keyId === DEFAULT_TENANT_KEY_ID) {
          // Debug only: the server's own identity is never in pushto, so on a
          // server this is logged for every tenant it opens.
          this.logger.debug(
            `reconcileKeyDistributions: "${keyId}" exists but current user is not in pushto ` +
              `(hashes=${entry.pushto_users_hashes.length})`,
          );
        }
        continue;
      }

      const wrappedMap = entry.pushto_users_keys;

      // Collect device entries addressed to me (by hash prefix). We do not know
      // which device is ours without trying, so attempt to unwrap each; only our
      // private key succeeds.
      const myEntries = Object.entries(wrappedMap).filter(([entryKey]) => {
        const hash = entryKey.split("|")[0];
        return myHashes.has(hash);
      });
      if (myEntries.length === 0) {
        this.logger.warn(
          `reconcileKeyDistributions: "${keyId}" lists this user in pushto but has no wrap entries for their hashes`,
        );
        continue;
      }

      const collected = new Map<string, { bytes: Uint8Array; keyVersionCreatedAt: number }>();
      // Why each candidate failed, so a "none unwrapped" warning can name the
      // cause instead of lumping a missing version in with a decrypt failure.
      const attempts: string[] = [];
      for (const [entryKey, wrappedByVersion] of myEntries) {
        for (const ref of manifest) {
          if (collected.has(ref.fingerprint)) continue;
          const wrappedB64 = wrappedByVersion[ref.fingerprint];
          if (typeof wrappedB64 !== "string") {
            attempts.push(
              `${entryKey}: no wrap for version ${ref.fingerprint}; entry carries [${Object.keys(wrappedByVersion).join(", ")}]`,
            );
            continue;
          }
          try {
            const bytes = await rsa.decrypt(this.base64ToBytes(wrappedB64), privateKey);
            const actualFp = await baseTenant.fingerprintKeyBytes(bytes);
            if (actualFp !== ref.fingerprint) {
              this.logger.warn(
                `reconcileKeyDistributions: fingerprint mismatch for ${keyId}@${ref.fingerprint} (got ${actualFp}); rejecting`,
              );
              attempts.push(`${entryKey}: unwrapped ${ref.fingerprint} but got key ${actualFp}`);
              continue;
            }
            collected.set(ref.fingerprint, { bytes, keyVersionCreatedAt: ref.createdAt });
          } catch (error) {
            // Byte length separates a truncated/corrupt wrap from a genuine
            // key mismatch: hybrid format is 2 + 384 (RSA-3072) + 12 + AES.
            const wrappedBytes = this.base64ToBytes(wrappedB64);
            const rsaBlockLength = (wrappedBytes[0] << 8) | wrappedBytes[1];
            attempts.push(
              `${entryKey}: RSA decrypt of version ${ref.fingerprint} failed ` +
                `(${error instanceof Error ? error.message || error.name : error}); ` +
                `wrap b64=${wrappedB64.length} bytes=${wrappedBytes.length} rsaBlock=${rsaBlockLength}`,
            );
          }
        }
        if (collected.size === manifest.length) break;
      }

      if (collected.size === 0) {
        // Not an error yet: the caller runs this pass once per candidate key
        // (every User-Key epoch, then the device key), so a wrap addressed to
        // the User-Key can never open with the device key. Only the caller knows
        // whether some other candidate succeeded, so report instead of warning.
        const addressedTo = myEntries.map(([entryKey]) => entryKey.split("|")[1] ?? "?");
        unopened.set(
          keyId,
          `${myEntries.length} wrap(s) for this user, none unwrapped; ` +
            `wraps addressed to [${addressedTo.join(", ")}], ` +
            `manifest versions [${manifest.map((ref) => ref.fingerprint).join(", ")}]; ` +
            `attempts: ${attempts.join(" | ")}`,
        );
        continue;
      }
      const count = await baseTenant.importDeliveredDecryptionKeyVersions(
        keyId,
        Array.from(collected.values()),
      );
      if (count > 0) imported.push(keyId);
    }

    return { imported, removed, unopened };
  }

  /**
   * Whether `keyId` is managed by a distribution at the directory head AND the
   * current/given user is in its `pushto` list (status is derived, never
   * persisted in the KeyBag).
   */
  async getManagedKeyIds(username: string): Promise<string[]> {
    const myHashes = new Set(await this.usernameHashCandidates(username));
    const views = await this.listKeyDistributions();
    return views
      .filter((v) => v.pushto_users_hashes.some((h) => myHashes.has(h)))
      .map((v) => v.keyId);
  }

  // -------------------------------------------------------------------------
  // App distribution (docs/accesscontrol.md §13). Mirrors key distribution; the
  // payload is a Haven application registration and recipient lists support
  // both users and groups, resolved client-side at reconcile time.
  // -------------------------------------------------------------------------

  /**
   * Admin-sign and upsert the singleton `acl_appdistribution_<appId>` document
   * from an {@link AppDistributionRequest} (built in-dialog or decoded from a
   * request URI). The full desired state is written each time. Validates the
   * structural invariants plus, against the directory, that every `pushto` user
   * has an active grant.
   */
  async publishAppDistribution(
    request: AppDistributionRequest,
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void> {
    const appId = request.appId;

    const pushtoUserHashes = await Promise.all(
      request.pushtoUsernames.map((u) => this.hashUsernameForWrite(u)),
    );
    const pullfromUserHashes = await Promise.all(
      request.pullfromUsernames.map((u) => this.hashUsernameForWrite(u)),
    );
    const pushtoGroupHashes = await Promise.all(
      request.pushtoGroups.map((g) => this.hashUsernameForWrite(this.normalizeGroupName(g))),
    );
    const pullfromGroupHashes = await Promise.all(
      request.pullfromGroups.map((g) => this.hashUsernameForWrite(this.normalizeGroupName(g))),
    );

    validateAppDistribution({
      appId,
      pushto_users_hashes: pushtoUserHashes,
      pullfrom_users_hashes: pullfromUserHashes,
      pushto_groups_hashes: pushtoGroupHashes,
      pullfrom_groups_hashes: pullfromGroupHashes,
    });

    // Directory-level validation: every pushto user must have an active grant.
    for (const username of request.pushtoUsernames) {
      const userKeys = await this.getUserPublicKeys(username);
      if (!userKeys) {
        throw new Error(`Cannot publish: pushto user "${username}" has no active grant`);
      }
    }

    const appidEncrypted = await this.encryptToDefaultField(appId);
    const versionEncrypted = await this.encryptToDefaultField(request.version ?? "");
    const titleEncrypted = await this.encryptToDefaultField(request.title ?? appId);
    const commentEncrypted = request.comment
      ? await this.encryptToDefaultField(request.comment)
      : undefined;
    const appdataEncrypted = await this.encryptToDefaultField(
      JSON.stringify(request.appData ?? {}),
    );
    const pushtoUsernamesEncrypted = await this.encryptToDefaultField(
      JSON.stringify(request.pushtoUsernames),
    );
    const pushtoGroupsEncrypted = await this.encryptToDefaultField(
      JSON.stringify(request.pushtoGroups),
    );
    const pullfromUsernamesEncrypted = await this.encryptToDefaultField(
      JSON.stringify(request.pullfromUsernames),
    );
    const pullfromGroupsEncrypted = await this.encryptToDefaultField(
      JSON.stringify(request.pullfromGroups),
    );

    const docId = aclAppDistributionDocId(appId);
    const baseTenant = this.tenant as BaseMindooTenant;
    const directoryDB = await this.getDirectoryDB();
    const adminSigningKeyPair: SigningKeyPair = await this.adminKeyPair(administrationPrivateKey, administrationPrivateKeyPassword);
    const doc = await this.getOrCreateAclDoc(
      directoryDB,
      docId,
      adminSigningKeyPair,
      administrationPrivateKeyPassword,
    );
    await directoryDB.changeDoc(
      doc,
      async (d: MindooDoc) => {
        const data = d.getData();
        data.form = ACCESS_CONTROL_FORM;
        data.type = APP_DISTRIBUTION_TYPE;
        data.appId = appId;
        data.appid_encrypted = appidEncrypted;
        data.appid_encrypted_key = "default";
        data.version_encrypted = versionEncrypted;
        data.version_encrypted_key = "default";
        data.title_encrypted = titleEncrypted;
        data.title_encrypted_key = "default";
        if (commentEncrypted !== undefined) {
          data.comment_encrypted = commentEncrypted;
          data.comment_encrypted_key = "default";
        } else {
          delete data.comment_encrypted;
          delete data.comment_encrypted_key;
        }
        data.appdata_encrypted = appdataEncrypted;
        data.appdata_encrypted_key = "default";
        data.preparedByPublicKey = request.preparedByPublicKey;
        data.pushto_users_hashes = pushtoUserHashes;
        data.pushto_users_encrypted = pushtoUsernamesEncrypted;
        data.pushto_users_encrypted_key = "default";
        data.pushto_groups_hashes = pushtoGroupHashes;
        data.pushto_groups_encrypted = pushtoGroupsEncrypted;
        data.pushto_groups_encrypted_key = "default";
        data.pullfrom_users_hashes = pullfromUserHashes;
        data.pullfrom_users_encrypted = pullfromUsernamesEncrypted;
        data.pullfrom_users_encrypted_key = "default";
        data.pullfrom_groups_hashes = pullfromGroupHashes;
        data.pullfrom_groups_encrypted = pullfromGroupsEncrypted;
        data.pullfrom_groups_encrypted_key = "default";
      },
      {
        signingKeyPair: adminSigningKeyPair,
        signingKeyPassword: administrationPrivateKeyPassword,
      },
    );
    await this.updateUnifiedCache();
  }

  /** Parse a raw app-distribution doc's data into an {@link AppDistributionView}. */
  private async toAppDistributionView(
    data: Record<string, unknown>,
  ): Promise<AppDistributionView | null> {
    if (data.type !== APP_DISTRIBUTION_TYPE || typeof data.appId !== "string") return null;
    const stringArray = (value: unknown): string[] =>
      Array.isArray(value) ? value.filter((h): h is string => typeof h === "string") : [];
    const title = await decryptEncryptedField(this.tenant, data, "title_encrypted");
    const comment = await decryptEncryptedField(this.tenant, data, "comment_encrypted");
    const version = await decryptEncryptedField(this.tenant, data, "version_encrypted");
    let appData: unknown | null = null;
    const appdataDecoded = await decryptEncryptedField(this.tenant, data, "appdata_encrypted");
    if (appdataDecoded !== null) {
      try {
        appData = JSON.parse(appdataDecoded);
      } catch {
        appData = null;
      }
    }
    return {
      appId: data.appId,
      title,
      comment,
      version,
      appData,
      preparedByPublicKey:
        typeof data.preparedByPublicKey === "string" ? data.preparedByPublicKey : "",
      pushto_users_hashes: stringArray(data.pushto_users_hashes),
      pushto_groups_hashes: stringArray(data.pushto_groups_hashes),
      pullfrom_users_hashes: stringArray(data.pullfrom_users_hashes),
      pullfrom_groups_hashes: stringArray(data.pullfrom_groups_hashes),
      pushtoUsernames: await this.decryptUsernameArray(data, "pushto_users_encrypted"),
      pushtoGroups: await this.decryptUsernameArray(data, "pushto_groups_encrypted"),
      pullfromUsernames: await this.decryptUsernameArray(data, "pullfrom_users_encrypted"),
      pullfromGroups: await this.decryptUsernameArray(data, "pullfrom_groups_encrypted"),
    };
  }

  /**
   * List all app-distribution documents at the directory head as
   * {@link AppDistributionView}s (decrypting display fields when the tenant
   * default key is held; null-tolerant otherwise).
   */
  async listAppDistributions(): Promise<AppDistributionView[]> {
    const directoryDB = await this.getDirectoryDB();
    await directoryDB.syncStoreChanges();
    await this.updateUnifiedCache();
    const allIds = await directoryDB.getAllDocumentIds();
    const ids = allIds.filter((id) => id.startsWith(ACL_APP_DISTRIBUTION_PREFIX));
    const views: AppDistributionView[] = [];
    for (const id of ids) {
      let doc: MindooDoc;
      try {
        doc = await directoryDB.getDocument(id);
      } catch {
        continue;
      }
      if (!doc) continue;
      const view = await this.toAppDistributionView(doc.getData());
      if (view) views.push(view);
    }
    return views;
  }

  /** Delete the singleton distribution document for `appId` (admin-signed). */
  async deleteAppDistribution(
    appId: string,
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void> {
    const baseTenant = this.tenant as BaseMindooTenant;
    const directoryDB = await this.getDirectoryDB();
    const adminSigningKeyPair: SigningKeyPair = await this.adminKeyPair(administrationPrivateKey, administrationPrivateKeyPassword);
    try {
      await directoryDB.deleteDocument(aclAppDistributionDocId(appId), {
        signingKeyPair: adminSigningKeyPair,
        signingKeyPassword: administrationPrivateKeyPassword,
      });
    } catch (error) {
      this.logger.debug(`deleteAppDistribution: ${appId} not found or already deleted: ${error}`);
    }
    await this.updateUnifiedCache();
  }

  /**
   * Build the set of recipient-matching hashes for `username`: the user's own
   * username-hash candidates plus the hash candidates of every group the user
   * belongs to (resolved against the directory head). App-distribution
   * `pushto`/`pullfrom` group hashes are written as the v3 hash of the
   * normalized group name, which is exactly the v3 candidate of the group name,
   * so a member intersects a group target here.
   */
  private async appDistributionIdentityHashes(username: string): Promise<Set<string>> {
    const hashes = new Set<string>(await this.usernameHashCandidates(username));
    const groups = await this.resolveGroupsForUser(username);
    for (const group of groups) {
      for (const h of await this.usernameHashCandidates(group)) {
        hashes.add(h);
      }
    }
    return hashes;
  }

  /**
   * The per-user app-distribution reconcile plan at the directory head
   * (docs/accesscontrol.md §13): `have` is every app the user is entitled to
   * (matched by `pushto` user/group and NOT by `pullfrom` — pull wins on any
   * overlap), `notHave` is every other distributed app id (the user must not
   * keep it). Drives the Haven install/update/remove pass after a directory
   * sync. Idempotent and convergent.
   */
  async getAppDistributionsForCurrentUser(
    username: string,
  ): Promise<AppDistributionReconcilePlan> {
    const myHashes = await this.appDistributionIdentityHashes(username);
    const views = await this.listAppDistributions();
    const have: AppDistributionReconcilePlan["have"] = [];
    const notHave: string[] = [];
    for (const view of views) {
      const meInPull =
        view.pullfrom_users_hashes.some((h) => myHashes.has(h)) ||
        view.pullfrom_groups_hashes.some((h) => myHashes.has(h));
      const meInPush =
        view.pushto_users_hashes.some((h) => myHashes.has(h)) ||
        view.pushto_groups_hashes.some((h) => myHashes.has(h));
      if (meInPush && !meInPull) {
        have.push({
          appId: view.appId,
          title: view.title ?? "",
          version: view.version ?? "",
          appData: view.appData,
        });
      } else {
        notHave.push(view.appId);
      }
    }
    return { have, notHave };
  }

  /**
   * The app ids the active/given user is entitled to receive via `pushto` at the
   * directory head (status is derived, never persisted). Convenience wrapper
   * over {@link getAppDistributionsForCurrentUser}.
   */
  async getManagedAppIds(username: string): Promise<string[]> {
    const plan = await this.getAppDistributionsForCurrentUser(username);
    return plan.have.map((entry) => entry.appId);
  }

  // -------------------------------------------------------------------------
  // Sync setup policy. Mirrors app distribution; the payload is a list of
  // database ids the targeted clients should have on their Haven Sync page,
  // and the per-policy `mode` controls whether the seeding is just initial
  // (user may change/disable) or permanently enforced (locked to bidirectional).
  // Reconciled client-side after the directory syncs; no server enforcement.
  // -------------------------------------------------------------------------

  /**
   * Admin-sign and upsert the `acl_syncsetuppolicy_<policyId>` document from a
   * {@link SyncSetupPolicyRequest} (built in-dialog or decoded from a request
   * URI). The full desired state is written each time. Validates the structural
   * invariants plus, against the directory, that every `pushto` user has an
   * active grant.
   */
  async publishSyncSetupPolicy(
    request: SyncSetupPolicyRequest,
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void> {
    const policyId = request.policyId;
    const mode: SyncSetupPolicyMode = request.mode === "permanent" ? "permanent" : "initial";
    const databaseIds = Array.isArray(request.databaseIds)
      ? request.databaseIds.map((id) => id.trim()).filter((id) => id.length > 0)
      : [];

    const pushtoUserHashes = await Promise.all(
      request.pushtoUsernames.map((u) => this.hashUsernameForWrite(u)),
    );
    const pullfromUserHashes = await Promise.all(
      request.pullfromUsernames.map((u) => this.hashUsernameForWrite(u)),
    );
    const pushtoGroupHashes = await Promise.all(
      request.pushtoGroups.map((g) => this.hashUsernameForWrite(this.normalizeGroupName(g))),
    );
    const pullfromGroupHashes = await Promise.all(
      request.pullfromGroups.map((g) => this.hashUsernameForWrite(this.normalizeGroupName(g))),
    );

    validateSyncSetupPolicy({
      policyId,
      mode,
      databaseIds,
      pushto_users_hashes: pushtoUserHashes,
      pullfrom_users_hashes: pullfromUserHashes,
      pushto_groups_hashes: pushtoGroupHashes,
      pullfrom_groups_hashes: pullfromGroupHashes,
    });

    // Directory-level validation: every pushto user must have an active grant.
    for (const username of request.pushtoUsernames) {
      const userKeys = await this.getUserPublicKeys(username);
      if (!userKeys) {
        throw new Error(`Cannot publish: pushto user "${username}" has no active grant`);
      }
    }

    const policyidEncrypted = await this.encryptToDefaultField(policyId);
    const titleEncrypted = await this.encryptToDefaultField(request.title ?? policyId);
    const commentEncrypted = request.comment
      ? await this.encryptToDefaultField(request.comment)
      : undefined;
    const databaseidsEncrypted = await this.encryptToDefaultField(JSON.stringify(databaseIds));
    const pushtoUsernamesEncrypted = await this.encryptToDefaultField(
      JSON.stringify(request.pushtoUsernames),
    );
    const pushtoGroupsEncrypted = await this.encryptToDefaultField(
      JSON.stringify(request.pushtoGroups),
    );
    const pullfromUsernamesEncrypted = await this.encryptToDefaultField(
      JSON.stringify(request.pullfromUsernames),
    );
    const pullfromGroupsEncrypted = await this.encryptToDefaultField(
      JSON.stringify(request.pullfromGroups),
    );

    const docId = aclSyncSetupPolicyDocId(policyId);
    const baseTenant = this.tenant as BaseMindooTenant;
    const directoryDB = await this.getDirectoryDB();
    const adminSigningKeyPair: SigningKeyPair = await this.adminKeyPair(administrationPrivateKey, administrationPrivateKeyPassword);
    const doc = await this.getOrCreateAclDoc(
      directoryDB,
      docId,
      adminSigningKeyPair,
      administrationPrivateKeyPassword,
    );
    await directoryDB.changeDoc(
      doc,
      async (d: MindooDoc) => {
        const data = d.getData();
        data.form = ACCESS_CONTROL_FORM;
        data.type = SYNC_SETUP_POLICY_TYPE;
        data.policyId = policyId;
        data.policyid_encrypted = policyidEncrypted;
        data.policyid_encrypted_key = "default";
        data.mode = mode;
        data.title_encrypted = titleEncrypted;
        data.title_encrypted_key = "default";
        if (commentEncrypted !== undefined) {
          data.comment_encrypted = commentEncrypted;
          data.comment_encrypted_key = "default";
        } else {
          delete data.comment_encrypted;
          delete data.comment_encrypted_key;
        }
        data.databaseids_encrypted = databaseidsEncrypted;
        data.databaseids_encrypted_key = "default";
        data.preparedByPublicKey = request.preparedByPublicKey;
        data.pushto_users_hashes = pushtoUserHashes;
        data.pushto_users_encrypted = pushtoUsernamesEncrypted;
        data.pushto_users_encrypted_key = "default";
        data.pushto_groups_hashes = pushtoGroupHashes;
        data.pushto_groups_encrypted = pushtoGroupsEncrypted;
        data.pushto_groups_encrypted_key = "default";
        data.pullfrom_users_hashes = pullfromUserHashes;
        data.pullfrom_users_encrypted = pullfromUsernamesEncrypted;
        data.pullfrom_users_encrypted_key = "default";
        data.pullfrom_groups_hashes = pullfromGroupHashes;
        data.pullfrom_groups_encrypted = pullfromGroupsEncrypted;
        data.pullfrom_groups_encrypted_key = "default";
      },
      {
        signingKeyPair: adminSigningKeyPair,
        signingKeyPassword: administrationPrivateKeyPassword,
      },
    );
    await this.updateUnifiedCache();
  }

  /** Parse a raw sync-setup-policy doc's data into a {@link SyncSetupPolicyView}. */
  private async toSyncSetupPolicyView(
    data: Record<string, unknown>,
  ): Promise<SyncSetupPolicyView | null> {
    if (data.type !== SYNC_SETUP_POLICY_TYPE || typeof data.policyId !== "string") return null;
    const stringArray = (value: unknown): string[] =>
      Array.isArray(value) ? value.filter((h): h is string => typeof h === "string") : [];
    const title = await decryptEncryptedField(this.tenant, data, "title_encrypted");
    const comment = await decryptEncryptedField(this.tenant, data, "comment_encrypted");
    let databaseIds: string[] | null = null;
    const databaseIdsDecoded = await decryptEncryptedField(this.tenant, data, "databaseids_encrypted");
    if (databaseIdsDecoded !== null) {
      try {
        const parsed = JSON.parse(databaseIdsDecoded);
        databaseIds = Array.isArray(parsed)
          ? parsed.filter((id): id is string => typeof id === "string")
          : null;
      } catch {
        databaseIds = null;
      }
    }
    return {
      policyId: data.policyId,
      mode: data.mode === "permanent" ? "permanent" : "initial",
      title,
      comment,
      databaseIds,
      preparedByPublicKey:
        typeof data.preparedByPublicKey === "string" ? data.preparedByPublicKey : "",
      pushto_users_hashes: stringArray(data.pushto_users_hashes),
      pushto_groups_hashes: stringArray(data.pushto_groups_hashes),
      pullfrom_users_hashes: stringArray(data.pullfrom_users_hashes),
      pullfrom_groups_hashes: stringArray(data.pullfrom_groups_hashes),
      pushtoUsernames: await this.decryptUsernameArray(data, "pushto_users_encrypted"),
      pushtoGroups: await this.decryptUsernameArray(data, "pushto_groups_encrypted"),
      pullfromUsernames: await this.decryptUsernameArray(data, "pullfrom_users_encrypted"),
      pullfromGroups: await this.decryptUsernameArray(data, "pullfrom_groups_encrypted"),
    };
  }

  /**
   * List all sync-setup-policy documents at the directory head as
   * {@link SyncSetupPolicyView}s (decrypting display fields when the tenant
   * default key is held; null-tolerant otherwise).
   */
  async listSyncSetupPolicies(): Promise<SyncSetupPolicyView[]> {
    const directoryDB = await this.getDirectoryDB();
    await directoryDB.syncStoreChanges();
    await this.updateUnifiedCache();
    const allIds = await directoryDB.getAllDocumentIds();
    const ids = allIds.filter((id) => id.startsWith(ACL_SYNC_SETUP_POLICY_PREFIX));
    const views: SyncSetupPolicyView[] = [];
    for (const id of ids) {
      let doc: MindooDoc;
      try {
        doc = await directoryDB.getDocument(id);
      } catch {
        continue;
      }
      if (!doc) continue;
      const view = await this.toSyncSetupPolicyView(doc.getData());
      if (view) views.push(view);
    }
    return views;
  }

  /** Delete the sync-setup-policy document for `policyId` (admin-signed). */
  async deleteSyncSetupPolicy(
    policyId: string,
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void> {
    const baseTenant = this.tenant as BaseMindooTenant;
    const directoryDB = await this.getDirectoryDB();
    const adminSigningKeyPair: SigningKeyPair = await this.adminKeyPair(administrationPrivateKey, administrationPrivateKeyPassword);
    try {
      await directoryDB.deleteDocument(aclSyncSetupPolicyDocId(policyId), {
        signingKeyPair: adminSigningKeyPair,
        signingKeyPassword: administrationPrivateKeyPassword,
      });
    } catch (error) {
      this.logger.debug(`deleteSyncSetupPolicy: ${policyId} not found or already deleted: ${error}`);
    }
    await this.updateUnifiedCache();
  }

  /**
   * The per-user sync-setup reconcile plan at the directory head: the union of
   * databases the user is targeted for across all policies (matched by `pushto`
   * user/group), each carrying the effective lock state. A database is locked
   * when a `permanent` policy targets it AND the user is not released via
   * `pullfrom`; lock wins on overlap. A user only present in `pullfrom` (never
   * in `pushto`) is not targeted. Drives the Haven Sync-page seed/lock pass
   * after a directory sync. Idempotent and convergent.
   */
  async getSyncSetupForCurrentUser(
    username: string,
  ): Promise<SyncSetupPolicyReconcilePlan> {
    const myHashes = await this.appDistributionIdentityHashes(username);
    const views = await this.listSyncSetupPolicies();
    const lockByDb = new Map<string, boolean>();
    for (const view of views) {
      const meInPush =
        view.pushto_users_hashes.some((h) => myHashes.has(h)) ||
        view.pushto_groups_hashes.some((h) => myHashes.has(h));
      if (!meInPush) continue;
      const meInPull =
        view.pullfrom_users_hashes.some((h) => myHashes.has(h)) ||
        view.pullfrom_groups_hashes.some((h) => myHashes.has(h));
      const locked = view.mode === "permanent" && !meInPull;
      for (const databaseId of view.databaseIds ?? []) {
        const id = databaseId.trim();
        if (!id) continue;
        lockByDb.set(id, (lockByDb.get(id) ?? false) || locked);
      }
    }
    const databases = Array.from(lockByDb.entries()).map(([databaseId, locked]) => ({
      databaseId,
      locked,
    }));
    return { databases };
  }

  /**
   * The decryption key ids revoked for `username` at the directory head: every
   * `acl_keydistribution_<keyId>` whose `pullfrom_users_hashes` matches one of
   * the user's hash candidates (docs/accesscontrol.md §13). Protected ids (the
   * tenant default / public-infos keys) are never reported. Read straight from
   * the {@link keyDistributionCache} (O(cache size), no doc scan) so the sync
   * server can apply the per-user blacklist on every pull/push, and the client
   * can bulk-remove these ids from its KeyBag.
   */
  async getRevokedDecryptionKeyIdsForUser(username: string): Promise<string[]> {
    await this.updateUnifiedCache();
    const myHashes = new Set(await this.usernameHashCandidates(username));
    return this.collectRevokedKeyIdsForHashes(myHashes);
  }

  /**
   * Signing-key variant of {@link getRevokedDecryptionKeyIdsForUser}, for the
   * sync server which authenticates principals by signing public key. The tenant
   * admin and any non-user (service) key are never revoked, so they get an empty
   * list.
   *
   * Matching is done purely in hash space against the grant's precomputed,
   * `$publicinfos`-readable `identity_hashes` bundle (docs/accesscontrol.md §6.5,
   * §13). This is the ONLY form that works on a real sync server: the server
   * holds only the `$publicinfos` key, never the tenant default key, so it can
   * NEVER decrypt `user_details_encrypted` — {@link getUserBySigningPublicKey}
   * returns the bare `username_hash` as `username`. Re-hashing that single hash
   * (routing through {@link getRevokedDecryptionKeyIdsForUser}, the old behavior)
   * produces hash-of-hash values that cannot match the multi-variant
   * `pullfrom_users_hashes`, so the blacklist silently did nothing on the server.
   * The precomputed bundle, written from the cleartext name at grant time, is
   * server-readable and carries every variant.
   */
  async getRevokedDecryptionKeyIdsForSigningKey(signingKey: string): Promise<string[]> {
    if (await this.isAdminKeyNow(signingKey)) return [];
    const lookup = await this.getUserBySigningPublicKey(signingKey);
    if (!lookup) return [];
    const myHashes = await this.identityHashesForLookup(lookup);
    if (myHashes.size === 0) return [];
    return this.collectRevokedKeyIdsForHashes(myHashes);
  }

  /**
   * The hash set identifying a looked-up grant, for hash-space matching against
   * directory rules / blacklists (docs/accesscontrol.md §6.5). Prefers the
   * precomputed `$publicinfos`-readable `identity_hashes` bundle (the v1/v2/v3
   * hashes of every DN-hierarchy username variant), so it works on a sync server
   * that cannot read the cleartext name. Legacy grants written before the bundle
   * existed (`identityHashesV` 0/absent) carry only the single exact-match
   * `username_hash`; when the cleartext name IS available (a client that holds
   * the tenant key) we additionally recompute the scheme variants so matching is
   * no weaker than before the bundle existed.
   */
  private async identityHashesForLookup(lookup: DirectoryUserLookup): Promise<Set<string>> {
    const hashes = new Set<string>(lookup.identityHashes ?? []);
    if ((lookup.identityHashesV ?? 0) === 0 && lookup.username) {
      for (const h of await this.usernameHashCandidates(lookup.username)) {
        hashes.add(h);
      }
    }
    return hashes;
  }

  /**
 * Hash-space core of the revoked-key blacklist (docs/accesscontrol.md §13):
 * every `acl_keydistribution_<keyId>` whose `pullfrom_users_hashes` intersects
 * `myHashes`. Protected id `$publicinfos` is never reported. Reads straight from
 * {@link keyDistributionCache} (O(cache size), no doc scan); the caller must have
 * refreshed it first (both entry points do, via `updateUnifiedCache` /
 * `getUserBySigningPublicKey`).
 */
  private collectRevokedKeyIdsForHashes(myHashes: Set<string>): string[] {
    const revoked: string[] = [];
    for (const [keyId, entry] of this.keyDistributionCache.entries()) {
      if (PROTECTED_DISTRIBUTION_KEY_IDS.includes(keyId)) continue;
      if (entry.pullfrom_users_hashes.some((h) => myHashes.has(h))) {
        revoked.push(keyId);
      }
    }
    return revoked;
  }

  /** Encode bytes as base64 (mirrors RSAEncryption's transport encoding). */
  private bytesToBase64(bytes: Uint8Array): string {
    let binary = "";
    for (let i = 0; i < bytes.length; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary);
  }

  /** Decode a base64 string into bytes. */
  private base64ToBytes(base64: string): Uint8Array {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }

  /**
   * Load the user's active grant document and apply an admin-signed edit to its
   * key/wipe arrays. Shared by {@link addUserKeys}, {@link removeUserKeys},
   * {@link requestDeviceWipe}, and {@link cancelDeviceWipe}.
   */
  private async editGrantArrays(
    username: string,
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
    mutate: (data: Record<string, unknown>) => void,
    only?: (data: Record<string, unknown>) => boolean,
  ): Promise<void> {
    const all = await this.findGrantAccessDocuments(username);
    if (all.length === 0) {
      throw new Error(`No active grant found for user "${username}"`);
    }
    const grants = only ? all.filter((grant) => only(grant.getData())) : all;
    if (grants.length === 0) return;
    const baseTenant = this.tenant as BaseMindooTenant;
    const directoryDB = await this.getDirectoryDB();
    const adminSigningKeyPair: SigningKeyPair = await this.adminKeyPair(administrationPrivateKey, administrationPrivateKeyPassword);
    for (const grant of grants) {
      const doc = await directoryDB.getDocument(grant.getId());
      await directoryDB.changeDoc(
        doc,
        async (d: MindooDoc) => {
          mutate(d.getData());
        },
        { signingKeyPair: adminSigningKeyPair, signingKeyPassword: administrationPrivateKeyPassword },
      );
    }
    await this.updateUnifiedCache();
  }

  /** Load an ACL document by its fixed id, creating it (admin-signed) if absent. */
  private async getOrCreateAclDoc(
    directoryDB: MindooDB,
    docId: string,
    adminSigningKeyPair: SigningKeyPair,
    administrationPrivateKeyPassword: string,
  ): Promise<MindooDoc> {
    try {
      const existing = await directoryDB.getDocument(docId);
      if (existing) return existing;
    } catch {
      // Not found; fall through to create.
    }
    return directoryDB.createDocument({
      id: docId,
      signingKeyPair: adminSigningKeyPair,
      signingKeyPassword: administrationPrivateKeyPassword,
      decryptionKeyId: PUBLIC_INFOS_KEY_ID,
    });
  }

  /**
   * Resolve the identity set for a signing key (admin, granted user, or trusted
   * non-user key), shared by the server and client evaluation paths.
   *
   * With `groupsByName`, group memberships are resolved in those groups (the
   * verdict on a stored entry), else in the current ones (what somebody may do
   * now: read gates, deposits, pushes, team databases, assistant use).
   */
  private async identitySetForSigningKey(
    signingKey: string,
    node: DirectoryStateNode,
    opts: { isAuthor?: boolean; trustedTime?: number; groupsByName?: GroupsByName },
  ): Promise<IdentitySet> {
    // The tenant admin key is the root of trust and is resolved even without a
    // grant document (it authors the directory itself). Delegated admin keys
    // (§6.13) count while their window covers the evaluation time.
    const isAdmin = isAdminInNode(
      node,
      this.getRootAdminPublicKey(),
      signingKey,
      adminDecisionTime(opts.trustedTime ?? Number.MAX_SAFE_INTEGER, semanticNow()),
    );

    // Audit #4 (revocation lag): resolve the acting identity strictly from the
    // directory state at the entry's trusted time `T`. A signing key that was
    // not an ACTIVE grant at `T` carries only the pseudo-tokens
    // (`$everyone`/`$author`), even though the live `userLookupCache`
    // intentionally still remembers its username/group label after revocation.
    // Without this gate, a just-revoked key would keep matching username/group
    // allow-rules until the trust cache refreshed (up to
    // DIRECTORY_SYNC_INTERVAL_MS later). The `node` is the time-`T` snapshot
    // whose `bySigningKey` only contains keys whose grant is active at `T`.
    // A certified device (userkeys.md §9.6) acts for its person like a listed one.
    const signer = await this.resolveSignerInNode(
      node,
      signingKey,
      opts.trustedTime ?? node.trustedTimeUpperBound,
    );

    // Resolve the author's username from their signing key. Trusted non-user
    // keys (e.g. server-to-server sync identities) have no grant; treat them as
    // an empty identity that still carries `$everyone`/`$author`. Keys that were
    // revoked (or not yet granted) at `T` are likewise reduced to the minimal
    // identity so they cannot match name/group rules.
    // The person is the one the key belonged to at `T`: it may have been revoked
    // since, or belong to somebody else by now.
    const lookup = isAdmin || !signer ? null : await this.lookupOfSigner(signingKey, signer.grant.usernameHash);

    if (!lookup) {
      return this.minimalIdentitySet({ isAdmin, isAuthor: opts.isAuthor });
    }

    // A client holding the tenant default key decrypts `user_details_encrypted`,
    // so `lookup.username` is the cleartext name (`details` is populated). Build
    // the full identity set, including the cleartext usernames/groups needed for
    // Tier 2 `${user.*}` placeholder resolution.
    if (lookup.details !== null && lookup.username) {
      return this.buildIdentitySet(lookup.username, {
        isAdmin,
        isAuthor: opts.isAuthor,
        groupsByName: opts.groupsByName,
      });
    }

    // A $publicinfos-only sync server can NEVER decrypt `user_details_encrypted`
    // (it is under the tenant default key), so `getUserBySigningPublicKey`
    // degrades `username` to the bare `username_hash`. Re-hashing that single
    // hash (the old `buildIdentitySet(username)` path) produces hash-of-hash
    // values that match no rule, silently breaking server-side Tier 1
    // username/group rule matching. Build the matching hashes from the
    // precomputed, $publicinfos-readable `identity_hashes` bundle instead, which
    // carries every DN-variant hash (docs/accesscontrol.md §6.5, §7). The server
    // ignores Tier 2 (placeholder) rules, so the empty cleartext
    // usernames/groups are never read here.
    return this.buildIdentitySetFromHashes(
      await this.identityHashesForLookup(lookup),
      { isAdmin, isAuthor: opts.isAuthor, groupsByName: opts.groupsByName },
    );
  }

  /** The person with this `username_hash`, who was behind `signingKey`. */
  private async lookupOfSigner(signingKey: string, usernameHash: string): Promise<DirectoryUserLookup | null> {
    // Also brings the caches up to date.
    const byKey = await this.getUserBySigningPublicKey(signingKey);
    return this.personLookupCache.get(usernameHash) ?? byKey;
  }

  /**
   * The identity set for a key with no resolvable username (admin or a trusted
   * service key): only the pseudo-tokens apply.
   */
  private minimalIdentitySet(opts: { isAdmin?: boolean; isAuthor?: boolean }): IdentitySet {
    const hashes = new Set<string>();
    hashes.add(PSEUDO_TOKEN_EVERYONE);
    if (opts.isAdmin) hashes.add(PSEUDO_TOKEN_ADMIN);
    if (opts.isAuthor) hashes.add(PSEUDO_TOKEN_AUTHOR);
    return { username: "", usernames: [], groups: [], hashes };
  }

  /**
   * Build an identity set for access evaluation purely from a set of identity
   * hashes (docs/accesscontrol.md §6.5/§7), without the cleartext username. Used
   * on a $publicinfos-only sync server, which cannot read the cleartext name but
   * must still match Tier 1 username/group rules in hash space. Group membership
   * is resolved from the hashes (group docs store `members_hashes` and a
   * `$publicinfos`-readable `groupName`), and each resolved group's name hashes
   * are folded in so group-targeted rules match. Cleartext
   * `username`/`usernames`/`groups` are left empty: the server defers every
   * Tier 2 (placeholder) rule to clients, so they are never read here.
   */
  private async buildIdentitySetFromHashes(
    userHashes: Set<string>,
    opts: { isAdmin?: boolean; isAuthor?: boolean; groupsByName?: GroupsByName },
  ): Promise<IdentitySet> {
    if (!opts.groupsByName) await this.updateUnifiedCache();
    const hashes = new Set<string>(userHashes);
    const groups = await this.resolveGroupsFromVariantHashes(userHashes, opts.groupsByName);
    for (const group of groups) {
      for (const h of await this.usernameHashCandidates(group)) {
        hashes.add(h);
      }
    }
    hashes.add(PSEUDO_TOKEN_EVERYONE);
    if (opts.isAdmin) hashes.add(PSEUDO_TOKEN_ADMIN);
    if (opts.isAuthor) hashes.add(PSEUDO_TOKEN_AUTHOR);
    return { username: "", usernames: [], groups, hashes };
  }
  
  /**
   * Normalize group name to lowercase for case-insensitive comparison.
   */
  private normalizeGroupName(name: string): string {
    // NFKC-normalize before lowercasing so visually-equivalent Unicode group
    // names collapse to one key (homoglyph/normalization defense). ASCII names
    // are unchanged. Shared with the `memberOfFieldGroup` operator (§6.3).
    return normalizeAclGroupName(name);
  }

  /**
   * Generate username variants with wildcards for hierarchical matching.
   * For example: "CN=john/OU=team1/O=example.com" becomes an array containing:
   * - The original username
   * - Wildcard variants like "*\/OU=team1/O=example.com", "*\/O=example.com", and "*"
   */
  private generateUsernameVariants(username: string): string[] {
    const variants: string[] = [username]; // Start with original username
    
    // Parse the username format: CN=<name>/OU=<ou>/O=<org> (may have multiple OU components)
    // Split by '/' to get components
    const parts = username.split('/');
    
    // Generate variants by replacing prefixes with a single wildcard
    // For "CN=john/OU=team1/O=example.com":
    // - */OU=team1/O=example.com (skip CN)
    // - */O=example.com (skip CN and OU)
    for (let i = 1; i < parts.length; i++) {
      const suffixParts = parts.slice(i);
      variants.push('*/' + suffixParts.join('/'));
    }
    
    // Always add the final wildcard
    variants.push('*');
    
    return variants;
  }

  /**
   * Recursively resolve all groups that contain the given username (directly or via nested groups).
   * This resolves upwards: if user is in group A, and group A is in group B, then user is also in group B.
   * Stops on cycles with a console warning.
   *
   * @param groupsByName Groups of a past directory state; the current ones when omitted.
   */
  private async resolveGroupsForUser(username: string, groupsByName?: GroupsByName): Promise<string[]> {
    // Generate username variants for matching and compute their hashes.
    // Include both legacy (v1) and salted (v2) hash forms for every variant so
    // membership written under either scheme is matched (docs/accesscontrol.md §6.5).
    const usernameVariants = this.generateUsernameVariants(username);
    const variantHashes = new Set(
      (await Promise.all(usernameVariants.map(v => this.usernameHashCandidates(v)))).flat()
    );
    return this.resolveGroupsFromVariantHashes(variantHashes, groupsByName);
  }

  /**
   * Hash-space core of {@link resolveGroupsForUser}: given the set of a user's
   * username-variant hashes (v1+v2 of every DN-hierarchy variant), recursively
   * resolve all groups that contain the user (directly or via nested groups).
   * Works purely from hashes, so the server can resolve group membership for a
   * key-based reader using the precomputed `identity_hashes` bundle — no
   * cleartext username required (docs/accesscontrol.md §6.5).
   */
  private async resolveGroupsFromVariantHashes(
    variantHashes: Set<string>,
    groupsByName?: GroupsByName,
  ): Promise<string[]> {
    const resultGroups = new Set<string>();

    let groups: Array<[name: string, memberHashes: readonly string[]]>;
    if (groupsByName) {
      groups = Array.from(groupsByName, ([name, group]) => [name, group.memberHashes]);
    } else {
      // Sync changes and update cache
      const directoryDB = await this.getDirectoryDB();
      await directoryDB.syncStoreChanges();
      await this.updateUnifiedCache();
      groups = Array.from(this.groupsCache, ([name, group]) => [name, group.members_hashes]);
    }

    // First pass: find all groups that directly contain the user or username variants (by hash)
    const directGroups = new Set<string>();
    for (const [groupName, memberHashes] of groups) {
      for (const memberHash of memberHashes) {
        if (variantHashes.has(memberHash)) {
          directGroups.add(groupName);
          resultGroups.add(groupName);
          break;
        }
      }
    }
    
    // Second pass: find parent groups (groups that contain the user's groups)
    // Groups can be nested - a group name can be a member of another group
    // Keep iterating until no new groups are found
    let groupsToCheck = new Set(directGroups);
    const visitedGroups = new Set<string>(); // Track visited groups for cycle detection
    
    while (groupsToCheck.size > 0) {
      const nextGroups = new Set<string>();
      
      for (const childGroup of groupsToCheck) {
        // Skip if already checked (cycle detection)
        if (visitedGroups.has(childGroup)) {
          this.logger.warn(`Cycle detected in group resolution: ${childGroup} already visited, stopping recursion`);
          continue;
        }
        visitedGroups.add(childGroup);
        
        // Hash the child group name for comparison (both legacy + salted forms).
        const childGroupHashes = await this.usernameHashCandidates(childGroup);
        
        // Find all groups that contain this child group as a member (by hash)
        for (const [parentGroupName, parentMemberHashes] of groups) {
          if (resultGroups.has(parentGroupName)) {
            continue; // Already found this group
          }
          
          if (childGroupHashes.some(h => parentMemberHashes.includes(h))) {
            resultGroups.add(parentGroupName);
            nextGroups.add(parentGroupName);
          }
        }
      }
      
      groupsToCheck = nextGroups;
    }
    
    return Array.from(resultGroups);
  }

  /**
   * Get a user's public keys from the directory.
   * Used for authentication (signature verification) and encryption (transport encryption).
   * 
   * @param username The username to look up (format: "CN=<username>/O=<tenantId>")
   * @return The user's public keys, or null if user not found or has been revoked
   */
  async getUserPublicKeys(username: string): Promise<{
    signingPublicKey: string;
    encryptionPublicKey: string;
    details?: DirectoryUserDetails | null;
  } | null> {
    this.logger.debug(`Getting public keys for username: ${username}`);
    
    // Find all grant access documents for this user, then keep only those that
    // still carry signing keys. Revocation removes keys in place (§6.5), so a
    // grant with an empty key array is a revoked grant and must be ignored.
    const grantDocs = await this.findGrantAccessDocuments(username);
    const activeDocs = grantDocs.filter(
      (doc) => extractSigningPublicKeys(doc.getData()).length > 0,
    );
    
    if (activeDocs.length === 0) {
      this.logger.debug(`No active grant access documents found for username: ${username}`);
      return null;
    }
    
    // Use the most recent active grant access document (most recent registration).
    // In most cases there should only be one active grant access document per user.
    const doc = activeDocs[activeDocs.length - 1];
    const data = doc.getData();
    
    // Prefer the array key form, falling back to the legacy scalar fields (§6.5).
    const signingPublicKey = extractSigningPublicKeys(data)[0] ?? null;
    const encryptionPublicKey = extractEncryptionPublicKeys(data)[0] ?? null;
    
    if (typeof signingPublicKey !== "string" || typeof encryptionPublicKey !== "string") {
      this.logger.error(`Invalid key data in grant access document for username: ${username}`);
      return null;
    }
    
    this.logger.debug(`Found public keys for username: ${username}`);
    const cachedLookup = this.userLookupCache.get(signingPublicKey);
    return {
      signingPublicKey,
      encryptionPublicKey,
      details: cachedLookup?.details ?? null,
    };
  }

  /** See {@link MindooTenantDirectory.listDiscoverySigningKeys}. */
  async listDiscoverySigningKeys(): Promise<string[]> {
    const directoryDB = await this.getDirectoryDB();
    await directoryDB.syncStoreChanges();
    await this.updateUnifiedCache();
    const keys = new Set<string>(this.userLookupCache.keys());
    for (const key of (await this.loadDeviceCertificateIndex()).keys()) keys.add(key);
    // Delegated admin keys authenticate without a grant (accesscontrol.md §6.13).
    for (const admin of await this.listAdminKeys()) keys.add(admin.signingPublicKey);
    return [...keys];
  }

  async getUserBySigningPublicKey(publicKey: string): Promise<DirectoryUserLookup | null> {
    const directoryDB = await this.getDirectoryDB();
    await directoryDB.syncStoreChanges();
    await this.updateUnifiedCache();
    const exact = this.userLookupCache.get(publicKey);
    if (exact) return exact;
    // Auth/JWT/client transport may re-wrap PEM line endings; match the grant
    // entry whose signing key is the same key material.
    const needle = publicKey.replace(/\s+/g, "");
    if (!needle) return null;
    for (const [key, lookup] of this.userLookupCache) {
      if (key.replace(/\s+/g, "") === needle) return lookup;
    }
    // A device the person certified (userkeys.md §9.6). Like the cache above,
    // this keeps naming the person after the device was revoked; callers that
    // need "active" check the signing-key universe or resolveSignerToGrant.
    const certified = await this.certifiedGrantInNode(
      await this.getDirectoryStateHead(),
      publicKey,
      Number.MAX_SAFE_INTEGER,
      { enforceRevocation: false },
    );
    if (!certified) return null;
    const personKeys = [
      ...certified.grant.signingKeys,
      ...(certified.grant.revokedSigningKeys ?? []),
    ];
    for (const personKey of personKeys) {
      const lookup =
        this.userLookupCache.get(personKey) ??
        [...this.userLookupCache.entries()].find(([k]) => signingKeysEqual(k, personKey))?.[1];
      if (lookup) {
        // Device-specific fields come from the certificate; a join response
        // wrapped for another device of the person must not be handed out.
        const { joinResponseWrapped: _other, ...personLookup } = lookup as DirectoryUserLookup & {
          joinResponseWrapped?: string;
        };
        return {
          ...personLookup,
          signingPublicKey: certified.cert.deviceSigningPublicKey,
          encryptionPublicKey: certified.cert.deviceEncryptionPublicKey,
        };
      }
    }
    return null;
  }

  /**
   * Resolve the full set of signing keys relevant to authenticating a device for
   * `username` (docs/accesscontrol.md §6.5):
   *  - `active`: keys currently granted (the device may sync normally), and
   *  - `wipeRequested`: keys an admin has targeted for remote wipe.
   *
   * The two sets are independent: a stolen device may still be active yet
   * wipe-targeted, or revoked (removed from `active`) yet still wipe-targeted.
   * The server uses this to let a wipe-targeted (possibly revoked) device
   * authenticate just far enough to receive the wipe directive.
   */
  async getUserSigningKeyUniverse(
    username: string,
  ): Promise<{ active: string[]; wipeRequested: string[]; revoked: string[] }> {
    const grants = await this.findGrantAccessDocuments(username);
    const active = new Set<string>();
    const wipeRequested = new Set<string>();
    const revokedPairs = new Set<string>();
    const hashes = new Set<string>();
    for (const grant of grants) {
      const data = grant.getData();
      for (const key of extractSigningPublicKeys(data)) active.add(key);
      for (const key of extractWipeRequestedSigningKeys(data)) wipeRequested.add(key);
      for (const pair of extractRevokedKeyPairs(data)) revokedPairs.add(pair.signingPublicKey);
      if (typeof data.username_hash === "string") hashes.add(data.username_hash);
    }
    // Devices the person certified count as active (userkeys.md §9.6).
    for (const hash of hashes) {
      for (const cert of await this.listCertifiedDevices(hash)) active.add(cert.deviceSigningPublicKey);
    }
    // A key revoked on one grant but active on another (or restored) is active.
    const revoked = [...revokedPairs].filter((key) => ![...active].some((other) => signingKeysEqual(other, key)));
    return { active: Array.from(active), wipeRequested: Array.from(wipeRequested), revoked };
  }

  async getDeviceRevokedAt(signingKey: string): Promise<number | null> {
    const head = await this.getDirectoryStateHead();
    if (await this.resolveSignerInNode(head, signingKey, Number.MAX_SAFE_INTEGER)) return null;
    let latest: number | null = null;
    for (const user of head.usersByHash.values()) {
      if (!user.revokedSigningKeys?.some((key) => signingKeysEqual(key, signingKey))) continue;
      for (const grant of await this.findGrantAccessDocuments(user.usernameHash)) {
        for (const pair of extractRevokedKeyPairs(grant.getData())) {
          if (!signingKeysEqual(pair.signingPublicKey, signingKey)) continue;
          // Without a time the device counts as revoked just now.
          latest = Math.max(latest ?? 0, pair.revokedAt ?? Number.MAX_SAFE_INTEGER);
        }
      }
    }
    return latest;
  }

  /**
   * List a user's currently-granted device key pairs (§6.5), each with its
   * optional label and current remote-wipe status. Returns one entry per
   * signing key (revoked keys are excluded). Used by admin UIs to pick specific
   * devices to revoke or relabel. Grant documents are processed oldest→newest,
   * so the most recent label/encryption key for a signing key wins.
   */
  async getUserKeyPairs(username: string): Promise<GrantKeyPairInfo[]> {
    const grants = await this.findGrantAccessDocuments(username);
    const bySigningKey = new Map<string, GrantKeyPairInfo>();
    for (const grant of grants) {
      const data = grant.getData();
      const wipeRequestedKeys = new Set(extractWipeRequestedSigningKeys(data));
      // Active devices only: revoked pairs are retained on the document but
      // excluded here, preserving the "currently-granted devices" semantics.
      for (const pair of extractActiveKeyPairs(data)) {
        bySigningKey.set(pair.signingPublicKey, {
          ...pair,
          wipeRequested: wipeRequestedKeys.has(pair.signingPublicKey),
        });
      }
    }
    return Array.from(bySigningKey.values());
  }

  /**
   * If `signingKey` is the target of an admin-requested remote wipe (§6.5),
   * return the id of the admin-signed grant document carrying the directive so
   * the sync server can serve only that document to the targeted device. Returns
   * null when the key is not wipe-targeted.
   */
  async getWipeGrantDocId(signingKey: string): Promise<string | null> {
    const directoryDB = await this.getDirectoryDB();
    await directoryDB.syncStoreChanges();
    await this.updateUnifiedCache();
    return this.wipeKeyToGrantDocId.get(signingKey) ?? null;
  }

  /**
   * Check if a user has been revoked.
   * A user is considered revoked if they have no active (non-revoked) grant access documents.
   * 
   * @param username The username to check (format: "CN=<username>/O=<tenantId>")
   * @return True if the user has been revoked, false if they have active access
   */
  async isUserRevoked(username: string): Promise<boolean> {
    this.logger.debug(`Checking if user is revoked: ${username}`);

    // Revocation removes the signing keys from the grant document(s) rather
    // than creating a separate revoke document (docs/accesscontrol.md §6.5).
    // A user is revoked when no grant document retains any signing key. Users
    // who were never granted access (no grant documents at all) are likewise
    // reported as having no active access.
    const grantDocs = await this.findGrantAccessDocuments(username);
    const hasActiveKey = grantDocs.some(
      (doc) => extractSigningPublicKeys(doc.getData()).length > 0,
    );
    const isRevoked = !hasActiveKey;

    this.logger.debug(`User ${username} revoked: ${isRevoked}`);
    return isRevoked;
  }

  /**
   * Publish an admin-signed document-history purge request (docs/accesscontrol.md
   * §13). Maps an unsigned {@link DocHistoryPurgeRequest} (built in-dialog or
   * decoded from an `mdb://doc-history-purge/...` URI) to a
   * {@link DocHistoryPurgeDoc} stored at the fixed id
   * `acl_dochistorypurge_<requestId>` (one doc per request; append-only audit
   * record). The doc shell is `$publicinfos`-readable so the sync server can read
   * the cleartext `dbId` + `docIds` routing fields and execute the purge on its
   * own stores; only `reason` is encrypted with the tenant `default` key.
   */
  async publishDocHistoryPurge(
    request: DocHistoryPurgeRequest,
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void> {
    validateDocHistoryPurge({
      requestId: request.requestId,
      dbId: request.dbId,
      docIds: request.docIds,
    });

    this.logger.info(
      `Publishing doc history purge request ${request.requestId} for ${request.docIds.length} doc(s) in ${request.dbId}`,
    );

    const reasonEncrypted = request.reason
      ? await this.encryptToDefaultField(request.reason)
      : undefined;

    const docId = aclDocHistoryPurgeDocId(request.requestId);
    const requestedAt = semanticNow();
    const baseTenant = this.tenant as BaseMindooTenant;
    const directoryDB = await this.getDirectoryDB();
    const adminSigningKeyPair: SigningKeyPair = await this.adminKeyPair(administrationPrivateKey, administrationPrivateKeyPassword);
    const doc = await this.getOrCreateAclDoc(
      directoryDB,
      docId,
      adminSigningKeyPair,
      administrationPrivateKeyPassword,
    );
    await directoryDB.changeDoc(
      doc,
      async (d: MindooDoc) => {
        const data = d.getData();
        data.form = ACCESS_CONTROL_FORM;
        data.type = DOC_HISTORY_PURGE_TYPE;
        data.requestId = request.requestId;
        data.dbId = request.dbId;
        data.docIds = [...request.docIds];
        if (reasonEncrypted !== undefined) {
          data.reason_encrypted = reasonEncrypted;
          data.reason_encrypted_key = "default";
        } else {
          delete data.reason_encrypted;
          delete data.reason_encrypted_key;
        }
        data.preparedByPublicKey = request.preparedByPublicKey;
        data.requestedAt = requestedAt;
      },
      {
        signingKeyPair: adminSigningKeyPair,
        signingKeyPassword: administrationPrivateKeyPassword,
      },
    );
    this.logger.info(`Created purge request ${request.requestId} in ${request.dbId}`);
  }

  /** Parse a raw purge-request doc's data into a {@link DocHistoryPurgeView}. */
  private async toDocHistoryPurgeView(
    data: Record<string, unknown>,
    purgeRequestDocId: string,
  ): Promise<DocHistoryPurgeView | null> {
    if (data.type !== DOC_HISTORY_PURGE_TYPE) return null;
    const dbId = data.dbId;
    if (typeof dbId !== "string") return null;
    const docIds = Array.isArray(data.docIds)
      ? data.docIds.filter((id): id is string => typeof id === "string")
      : [];
    if (docIds.length === 0) return null;
    const reason = await decryptEncryptedField(this.tenant, data, "reason_encrypted");
    return {
      requestId:
        typeof data.requestId === "string" ? data.requestId : purgeRequestDocId,
      dbId,
      docIds,
      reason,
      preparedByPublicKey:
        typeof data.preparedByPublicKey === "string" ? data.preparedByPublicKey : "",
      requestedAt: typeof data.requestedAt === "number" ? data.requestedAt : 0,
      purgeRequestDocId,
    };
  }

  /**
   * List all purge-request documents at the directory head as
   * {@link DocHistoryPurgeView}s (decrypting `reason` when the tenant default
   * key is held; null-tolerant otherwise).
   */
  async listDocHistoryPurges(): Promise<DocHistoryPurgeView[]> {
    const directoryDB = await this.getDirectoryDB();
    await directoryDB.syncStoreChanges();
    const allIds = await directoryDB.getAllDocumentIds();
    const ids = allIds.filter((id) => id.startsWith(ACL_DOC_HISTORY_PURGE_PREFIX));
    const views: DocHistoryPurgeView[] = [];
    for (const id of ids) {
      let doc: MindooDoc;
      try {
        doc = await directoryDB.getDocument(id);
      } catch {
        continue;
      }
      if (!doc) continue;
      const view = await this.toDocHistoryPurgeView(doc.getData(), id);
      if (view) views.push(view);
    }
    return views;
  }

  /** Delete a still-pending purge request document (admin-signed). */
  async deleteDocHistoryPurge(
    requestId: string,
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void> {
    const baseTenant = this.tenant as BaseMindooTenant;
    const directoryDB = await this.getDirectoryDB();
    const adminSigningKeyPair: SigningKeyPair = await this.adminKeyPair(administrationPrivateKey, administrationPrivateKeyPassword);
    try {
      await directoryDB.deleteDocument(aclDocHistoryPurgeDocId(requestId), {
        signingKeyPair: adminSigningKeyPair,
        signingKeyPassword: administrationPrivateKeyPassword,
      });
    } catch (error) {
      this.logger.debug(
        `deleteDocHistoryPurge: ${requestId} not found or already deleted: ${error}`,
      );
    }
  }

  async getRequestedDocHistoryPurges(): Promise<Array<{
    requestId: string;
    dbId: string;
    docIds: string[];
    reason?: string;
    requestedAt: number;
    purgeRequestDocId: string;
  }>> {
    const views = await this.listDocHistoryPurges();
    return views.map((view) => ({
      requestId: view.requestId,
      dbId: view.dbId,
      docIds: view.docIds,
      reason: view.reason ?? undefined,
      requestedAt: view.requestedAt,
      purgeRequestDocId: view.purgeRequestDocId,
    }));
  }

  async getTenantSettings(): Promise<MindooDoc | null> {
    const directoryDB = await this.getDirectoryDB();
    await directoryDB.syncStoreChanges();
    
    // Update unified cache if directory has new changes
    await this.updateUnifiedCache();
    
    return this.tenantSettingsCache;
  }

  async getDBSettings(dbId: string): Promise<MindooDoc | null> {
    const directoryDB = await this.getDirectoryDB();
    await directoryDB.syncStoreChanges();
    
    // Update unified cache if directory has new changes
    await this.updateUnifiedCache();
    
    return this.dbSettingsCache.get(dbId) || null;
  }

  async listKnownDBIds(): Promise<string[]> {
    const directoryDB = await this.getDirectoryDB();
    await directoryDB.syncStoreChanges();

    await this.updateUnifiedCache();

    const known = new Set<string>([DIRECTORY_DB_ID, USER_DIRECTORY_DB_ID]);
    for (const dbId of this.dbSettingsCache.keys()) {
      known.add(dbId);
    }

    return Array.from(known).sort();
  }

  async changeTenantSettings(
    changeFunc: (doc: MindooDoc) => void | Promise<void>,
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string
  ): Promise<void> {
    const baseTenant = this.tenant as BaseMindooTenant;
    const directoryDB = await this.getDirectoryDB();
    
    const adminSigningKeyPair: SigningKeyPair = await this.adminKeyPair(administrationPrivateKey, administrationPrivateKeyPassword);
    
    // Get cached settings doc or create new one
    let settingsDoc = await this.getTenantSettings();
    
    if (!settingsDoc) {
      // Create new document
      settingsDoc = await directoryDB.createDocumentWithSigningKey(
        adminSigningKeyPair,
        administrationPrivateKeyPassword
      );
    }
    
    // Apply changes and ensure form field is correct
    await directoryDB.changeDoc(
      settingsDoc,
      async (d: MindooDoc) => {
        // Call user's change function
        await changeFunc(d);
        
        // Ensure form field is always correct (overwrite if user changed it)
        d.getData().form = "tenantsettings";
      },
      {
        signingKeyPair: adminSigningKeyPair,
        signingKeyPassword: administrationPrivateKeyPassword,
      },
    );
    
    // Invalidate cache
    this.tenantSettingsCache = null;
    this.invalidateUnifiedCache();
  }

  async changeDBSettings(
    dbId: string,
    changeFunc: (doc: MindooDoc) => void | Promise<void>,
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string
  ): Promise<void> {
    const baseTenant = this.tenant as BaseMindooTenant;
    const directoryDB = await this.getDirectoryDB();
    
    const adminSigningKeyPair: SigningKeyPair = await this.adminKeyPair(administrationPrivateKey, administrationPrivateKeyPassword);
    
    // Get cached settings doc for this dbId or create new one
    let settingsDoc = await this.getDBSettings(dbId);
    
    if (!settingsDoc) {
      // Create new document
      settingsDoc = await directoryDB.createDocumentWithSigningKey(
        adminSigningKeyPair,
        administrationPrivateKeyPassword
      );
    }
    
    // Apply changes and ensure form and dbid fields are correct
    await directoryDB.changeDoc(
      settingsDoc,
      async (d: MindooDoc) => {
        // Call user's change function
        await changeFunc(d);
        
        // Ensure form and dbid fields are always correct (overwrite if user changed them)
        const data = d.getData();
        data.form = "dbsettings";
        data.dbid = dbId;
      },
      {
        signingKeyPair: adminSigningKeyPair,
        signingKeyPassword: administrationPrivateKeyPassword,
      },
    );
    
    // Invalidate cache for this dbId
    this.dbSettingsCache.delete(dbId);
    this.invalidateUnifiedCache();
  }

  async getGroups(): Promise<string[]> {
    const directoryDB = await this.getDirectoryDB();
    await directoryDB.syncStoreChanges();
    
    // Update unified cache to ensure we have latest data
    await this.updateUnifiedCache();
    
    // Return array of group names (keys from groupsCache)
    return Array.from(this.groupsCache.keys());
  }

  async getGroupMembers(groupName: string): Promise<string[]> {
    const normalizedGroupName = this.normalizeGroupName(groupName);
    
    const directoryDB = await this.getDirectoryDB();
    await directoryDB.syncStoreChanges();
    
    // Update unified cache to ensure we have latest data
    await this.updateUnifiedCache();
    
    // Look up group in cache
    const groupData = this.groupsCache.get(normalizedGroupName);
    if (!groupData) {
      return [];
    }
    
    const members = new Set<string>();
    for (const encryptedMember of groupData.members_encrypted) {
      const decryptedMember = await this.decryptGroupMemberForTenant(encryptedMember);
      if (decryptedMember) {
        members.add(decryptedMember);
      }
    }
    return Array.from(members);
  }

  async getGroupMailAddress(groupName: string): Promise<string | null> {
    const doc = await this.loadGroupDoc(groupName);
    const encrypted = doc ? (doc.getData() as Record<string, unknown>).mail_encrypted : undefined;
    return typeof encrypted === "string" && encrypted ? this.decryptGroupMemberForTenant(encrypted) : null;
  }

  async listGroupMailAddresses(): Promise<Array<{ groupName: string; address: string }>> {
    const result: Array<{ groupName: string; address: string }> = [];
    for (const groupName of await this.getGroups()) {
      const address = await this.getGroupMailAddress(groupName);
      if (address) result.push({ groupName, address });
    }
    return result.sort((a, b) => a.groupName.localeCompare(b.groupName));
  }

  async setGroupMailAddress(
    groupName: string,
    address: string | null,
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void> {
    const normalizedGroupName = this.normalizeGroupName(groupName);
    const trimmed = address?.trim().toLowerCase() ?? "";
    if (trimmed && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
      throw new Error(`"${address}" is not a mail address`);
    }
    const doc = await this.loadGroupDoc(normalizedGroupName);
    if (!doc) throw new Error(`Group "${normalizedGroupName}" does not exist`);
    const directoryDB = await this.getDirectoryDB();
    const adminSigningKeyPair: SigningKeyPair = await this.adminKeyPair(administrationPrivateKey, administrationPrivateKeyPassword);
    const encrypted = trimmed ? await this.encryptGroupMemberForTenant(trimmed) : "";
    await directoryDB.changeDoc(
      doc,
      (d: MindooDoc) => {
        const data = d.getData();
        if (encrypted) data.mail_encrypted = encrypted;
        else delete data.mail_encrypted;
      },
      { signingKeyPair: adminSigningKeyPair, signingKeyPassword: administrationPrivateKeyPassword },
    );
    this.groupsCache.delete(normalizedGroupName);
    this.invalidateUnifiedCache();
  }

  async getGroupTeamMailboxId(groupName: string): Promise<string | null> {
    const directoryDB = await this.getDirectoryDB();
    await directoryDB.syncStoreChanges();
    await this.updateUnifiedCache();
    return this.groupsCache.get(this.normalizeGroupName(groupName))?.team_mailbox_id ?? null;
  }

  async listTeamMailboxes(): Promise<Array<{ groupName: string; mailboxId: string }>> {
    const directoryDB = await this.getDirectoryDB();
    await directoryDB.syncStoreChanges();
    await this.updateUnifiedCache();
    const result: Array<{ groupName: string; mailboxId: string }> = [];
    for (const [groupName, data] of this.groupsCache) {
      if (data.team_mailbox_id) result.push({ groupName, mailboxId: data.team_mailbox_id });
    }
    return result.sort((a, b) => a.groupName.localeCompare(b.groupName));
  }

  async setGroupTeamMailboxId(
    groupName: string,
    mailboxId: string | null,
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string,
  ): Promise<void> {
    const normalizedGroupName = this.normalizeGroupName(groupName);
    if (mailboxId !== null && !TEAM_MAILBOX_ID_REGEX.test(mailboxId)) {
      throw new Error(`"${mailboxId}" is not a team mailbox id (8 to 40 lowercase letters and digits)`);
    }
    const doc = await this.loadGroupDoc(normalizedGroupName);
    if (!doc) throw new Error(`Group "${normalizedGroupName}" does not exist`);
    if (mailboxId) {
      for (const [name, data] of this.groupsCache) {
        if (name !== normalizedGroupName && data.team_mailbox_id === mailboxId) {
          throw new Error(`Team mailbox ${mailboxId} already belongs to group "${name}"`);
        }
      }
    }
    const directoryDB = await this.getDirectoryDB();
    const adminSigningKeyPair: SigningKeyPair = await this.adminKeyPair(administrationPrivateKey, administrationPrivateKeyPassword);
    await directoryDB.changeDoc(
      doc,
      (d: MindooDoc) => {
        const data = d.getData();
        // Plain: the server matches team database ids to their group (§6.11).
        if (mailboxId) data.team_mailbox_id = mailboxId;
        else delete data.team_mailbox_id;
      },
      { signingKeyPair: adminSigningKeyPair, signingKeyPassword: administrationPrivateKeyPassword },
    );
    this.groupsCache.delete(normalizedGroupName);
    this.invalidateUnifiedCache();
  }

  /** The group whose team mailbox is `mailboxId` (normalized name), or null. */
  private async teamMailboxGroup(mailboxId: string): Promise<string | null> {
    await this.updateUnifiedCache();
    for (const [name, data] of this.groupsCache) {
      if (data.team_mailbox_id === mailboxId) return name;
    }
    return null;
  }

  /** The (merged) group's document, or null. */
  private async loadGroupDoc(groupName: string): Promise<MindooDoc | null> {
    const directoryDB = await this.getDirectoryDB();
    await directoryDB.syncStoreChanges();
    await this.updateUnifiedCache();
    const cached = this.groupsCache.get(this.normalizeGroupName(groupName));
    if (!cached) return null;
    try {
      return await directoryDB.getDocument(cached.docId);
    } catch {
      return null;
    }
  }

  async addUsersToGroup(
    groupName: string,
    username: string[],
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string
  ): Promise<void> {
    const normalizedGroupName = this.normalizeGroupName(groupName);
    
    const baseTenant = this.tenant as BaseMindooTenant;
    const directoryDB = await this.getDirectoryDB();
    
    const adminSigningKeyPair: SigningKeyPair = await this.adminKeyPair(administrationPrivateKey, administrationPrivateKeyPassword);
    
    // Compute hashes (salted v2 for new writes) and encrypted values for all
    // new usernames. Reads match both v1 and v2 forms (docs/accesscontrol.md §6.5).
    const newMembersHashes = await Promise.all(username.map(u => this.hashUsernameForWrite(u)));
    const newMembersEncrypted = await Promise.all(username.map(u => this.encryptGroupMemberForTenant(u)));
    
    // Bring the cache up to date first: a stale miss (e.g. right after the
    // previous call invalidated it) would create a second document for an
    // existing group name.
    await directoryDB.syncStoreChanges();
    await this.updateUnifiedCache();

    // Get the actual document from the database (using cached docId if available)
    const cachedGroup = this.groupsCache.get(normalizedGroupName);
    let groupDoc: MindooDoc;
    
    if (cachedGroup) {
      // Load the actual document from the database
      groupDoc = await directoryDB.getDocument(cachedGroup.docId);
    } else {
      // Create new document with PUBLIC_INFOS_KEY_ID for server access
      groupDoc = await directoryDB.createDocumentWithSigningKey(
        adminSigningKeyPair,
        administrationPrivateKeyPassword,
        PUBLIC_INFOS_KEY_ID
      );
    }
    
    // Apply changes and ensure form, type, and groupName fields are correct
    await directoryDB.changeDoc(
      groupDoc,
      async (d: MindooDoc) => {
        const data = d.getData();
        
        // Insert into the lists instead of writing new ones: a list that is
        // replaced wins as a whole when two versions are merged, and somebody
        // another administrator added at the same time would be lost. It also
        // keeps the change small, however large the group is.
        if (!Array.isArray(data.members_hashes)) data.members_hashes = [];
        if (!Array.isArray(data.members_encrypted)) data.members_encrypted = [];
        const hashes = data.members_hashes as unknown[];
        const encrypted = data.members_encrypted as unknown[];
        const known = new Set<unknown>(hashes);
        const added = newMembersHashes
          .map((hash, index) => ({ hash, encrypted: newMembersEncrypted[index] }))
          .filter(({ hash }) => !known.has(hash) && known.add(hash));
        if (added.length > 0) {
          hashes.push(...added.map((member) => member.hash));
          encrypted.push(...added.map((member) => member.encrypted));
        }
        
        // Ensure form, type, and groupName fields are always correct
        data.form = "group";
        data.type = "group";
        data.groupName = normalizedGroupName;
      },
      {
        signingKeyPair: adminSigningKeyPair,
        signingKeyPassword: administrationPrivateKeyPassword,
      },
    );
    
    // Invalidate cache for this group
    this.groupsCache.delete(normalizedGroupName);
    this.invalidateUnifiedCache();
  }

  async removeUsersFromGroup(
    groupName: string,
    username: string[],
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string
  ): Promise<void> {
    const normalizedGroupName = this.normalizeGroupName(groupName);
    
    const baseTenant = this.tenant as BaseMindooTenant;
    const directoryDB = await this.getDirectoryDB();
    
    // Sync and update cache to get latest group
    await directoryDB.syncStoreChanges();
    await this.updateUnifiedCache();
    
    // Get group from cache
    const cachedGroup = this.groupsCache.get(normalizedGroupName);
    if (!cachedGroup) {
      // Group doesn't exist, nothing to do
      return;
    }
    
    const adminSigningKeyPair: SigningKeyPair = await this.adminKeyPair(administrationPrivateKey, administrationPrivateKeyPassword);
    
    // Compute hashes of usernames to remove. Include both legacy (v1) and
    // salted (v2) forms so members stored under either scheme are removed.
    const hashesToRemove = new Set(
      (await Promise.all(username.map(u => this.usernameHashCandidates(u)))).flat()
    );
    
    // Membership is the union over every document carrying this group name,
    // so the users must be removed from all of them, not only the latest.
    const groupDocIds = new Set<string>([cachedGroup.docId]);
    for (const [docId, entry] of this.groupDocsById) {
      if (entry.normalizedName === normalizedGroupName && !entry.deleted) {
        groupDocIds.add(docId);
      }
    }

    for (const groupDocId of groupDocIds) {
      const groupDoc = await directoryDB.getDocument(groupDocId);
      // The two lists have the same order unless administrators changed them at
      // the same time, so the encrypted names are matched by what they say. Only
      // a name that cannot be read is matched by its position.
      const before = groupDoc.getData();
      const listed = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
      const hashesBefore = listed(before.members_hashes);
      const encryptedBefore = listed(before.members_encrypted);
      const encryptedToRemove = new Set<unknown>();
      await Promise.all(
        encryptedBefore.map(async (value, index) => {
          const name = typeof value === "string" ? await this.decryptGroupMemberForTenant(value) : null;
          const gone = name
            ? (await this.usernameHashCandidates(name)).some((hash) => hashesToRemove.has(hash))
            : hashesBefore.length === encryptedBefore.length && hashesToRemove.has(hashesBefore[index] as string);
          if (gone) encryptedToRemove.add(value);
        }),
      );

      await directoryDB.changeDoc(
        groupDoc,
        async (d: MindooDoc) => {
          const data = d.getData();
        
          if (!Array.isArray(data.members_hashes) || !Array.isArray(data.members_encrypted)) {
            return;
          }
        
          // Take out single entries, see addUsersToGroup.
          const removeFrom = (list: unknown[], gone: Set<unknown>) => {
            for (let i = list.length - 1; i >= 0; i--) {
              if (gone.has(list[i])) list.splice(i, 1);
            }
          };
          removeFrom(data.members_hashes, hashesToRemove);
          removeFrom(data.members_encrypted, encryptedToRemove);
        
          // Ensure form, type, and groupName fields are always correct
          data.form = "group";
          data.type = "group";
          data.groupName = normalizedGroupName;
        },
        {
          signingKeyPair: adminSigningKeyPair,
          signingKeyPassword: administrationPrivateKeyPassword,
        },
      );
    }
    
    // Invalidate cache for this group
    this.groupsCache.delete(normalizedGroupName);
    this.invalidateUnifiedCache();
  }

  async deleteGroup(
    groupName: string,
    administrationPrivateKey: EncryptedPrivateKey,
    administrationPrivateKeyPassword: string
  ): Promise<void> {
    const normalizedGroupName = this.normalizeGroupName(groupName);
    
    const baseTenant = this.tenant as BaseMindooTenant;
    const directoryDB = await this.getDirectoryDB();
    
    // Sync and update cache to get latest group
    await directoryDB.syncStoreChanges();
    await this.updateUnifiedCache();
    
    // Get group from cache
    const cachedGroup = this.groupsCache.get(normalizedGroupName);
    if (!cachedGroup) {
      // Group doesn't exist, nothing to do
      return;
    }
    
    const adminSigningKeyPair: SigningKeyPair = await this.adminKeyPair(administrationPrivateKey, administrationPrivateKeyPassword);
    
    // Delete the document using the proper API
    await directoryDB.deleteDocument(cachedGroup.docId, {
      signingKeyPair: adminSigningKeyPair,
      signingKeyPassword: administrationPrivateKeyPassword,
    });
    
    // Remove from cache
    this.groupsCache.delete(normalizedGroupName);
    this.invalidateUnifiedCache();
  }

  async getUserNamesList(username: string): Promise<string[]> {
    // Generate username variants (wildcards)
    const usernameVariants = this.generateUsernameVariants(username);
    const result = new Set<string>(usernameVariants);
    
    // Find all groups containing the username (directly or via nested groups)
    const groups = await this.resolveGroupsForUser(username);
    
    // Add all groups to result
    for (const group of groups) {
      result.add(group);
    }
    
    return Array.from(result);
  }

  /**
   * Current username-hash scheme version written on new directory documents.
   * v1 = unsalted `SHA-256(lower(username))` (legacy);
   * v2 = tenant-salted `SHA-256(tenantId + "/" + lower(username))`;
   * v3 = tenant-salted over the **NFKC-normalized** lowercase username,
   *      `SHA-256(tenantId + "/" + lower(NFKC(username)))`.
   * v3 defends against Unicode homoglyph/normalization tricks (e.g. fullwidth
   * or decomposed forms that look identical but hash differently), so an
   * attacker cannot register a visually-equal variant of a privileged name and
   * have it treated as a distinct identity. See docs/accesscontrol.md §6.5
   * ("Username hashing"). Matching keeps v1/v2/v3 candidates so documents
   * written under any prior scheme still resolve (backward compatible).
   */
  private static readonly USERNAME_HASH_VERSION = 3;

  /**
   * Version of the identity-hash bundle (`identity_hashes`) variant-generation
   * algorithm (docs/accesscontrol.md §6.5). This is a SEPARATE axis from
   * {@link USERNAME_HASH_VERSION} (which versions only the hash scheme): it
   * tracks how completely {@link generateUsernameVariants} enumerated the
   * DN-hierarchy wildcards. Bump it whenever `generateUsernameVariants` is
   * extended so readers can detect stale bundles and trigger a backfill.
   */
  private static readonly IDENTITY_VARIANTS_VERSION = 1;

  /**
   * Compute the precomputed identity-hash bundle for a cleartext username
   * (docs/accesscontrol.md §6.5): the flattened, deduped v1+v2 hashes of every
   * DN-hierarchy variant from {@link generateUsernameVariants}. Stored on the
   * grant doc so the server can match wildcard/group read rules in hash space
   * without ever holding the cleartext name. Only username variant hashes are
   * included; group membership stays dynamic (resolved at read time).
   */
  private async computeIdentityHashes(username: string): Promise<string[]> {
    const variants = this.generateUsernameVariants(username);
    const hashes = new Set<string>();
    for (const variant of variants) {
      for (const h of await this.usernameHashCandidates(variant)) {
        hashes.add(h);
      }
    }
    return Array.from(hashes);
  }

  /**
   * Legacy (v1) username hash: `SHA-256(lower(username))`, hex-encoded.
   *
   * Retained because pre-existing directory documents (and clients that predate
   * the salted scheme) store this form, and lookups must keep matching them.
   *
   * @param username The username to hash
   * @return The hex-encoded SHA-256 hash of the lowercase username
   */
  private async hashUsername(username: string): Promise<string> {
    return this.sha256Hex(username.toLowerCase());
  }

  /**
   * Salted (v2) username hash: `SHA-256(tenantId + "/" + lower(username))`,
   * hex-encoded. The tenant id salt prevents precomputed/rainbow-table attacks
   * and cross-tenant hash correlation. New documents write this form
   * (docs/accesscontrol.md §6.5).
   */
  private async hashUsernameSalted(username: string): Promise<string> {
    return this.sha256Hex(`${this.tenant.getId()}/${username.toLowerCase()}`);
  }

  /**
   * NFKC-normalized salted (v3) username hash:
   * `SHA-256(tenantId + "/" + lower(NFKC(username)))`, hex-encoded. NFKC
   * canonicalizes Unicode so visually-equivalent or differently-encoded forms
   * collapse to one hash, blocking homoglyph/normalization impersonation. New
   * documents write this form. For pure-ASCII usernames it equals v2, so
   * existing common cases are unaffected.
   */
  private async hashUsernameSaltedNormalized(username: string): Promise<string> {
    return this.sha256Hex(`${this.tenant.getId()}/${username.normalize("NFKC").toLowerCase()}`);
  }

  /**
   * The canonical hash to WRITE on new directory documents (currently v3,
   * NFKC-normalized salted).
   */
  private async hashUsernameForWrite(username: string): Promise<string> {
    return this.hashUsernameSaltedNormalized(username);
  }

  /**
   * All hash forms a given username could be stored as, for MATCHING/lookup.
   * Returns the legacy (v1), salted (v2) and NFKC-normalized salted (v3) hashes
   * so that documents written under any scheme are found. Deduplicated.
   */
  private async usernameHashCandidates(username: string): Promise<string[]> {
    // Every access decision hashes the names and groups of its signer again.
    const known = this.usernameHashCandidatesCache.get(username);
    if (known) return known.slice();
    const [legacy, salted, saltedNormalized] = await Promise.all([
      this.hashUsername(username),
      this.hashUsernameSalted(username),
      this.hashUsernameSaltedNormalized(username),
    ]);
    const hashes = Array.from(new Set([legacy, salted, saltedNormalized]));
    if (this.usernameHashCandidatesCache.size >= MAX_USERNAME_HASHES_CACHED) this.usernameHashCandidatesCache.clear();
    this.usernameHashCandidatesCache.set(username, hashes);
    return hashes.slice();
  }

  /** Hex-encoded SHA-256 of a UTF-8 string. */
  private async sha256Hex(value: string): Promise<string> {
    const encoder = new TextEncoder();
    const data = encoder.encode(value);
    const subtle = this.tenant.getCryptoAdapter().getSubtle();
    const hashBuffer = await subtle.digest('SHA-256', data);
    return Array.from(new Uint8Array(hashBuffer))
      .map(b => b.toString(16).padStart(2, '0'))
      .join('');
  }

  private buildUserDetailsPayload(
    username: string,
    userDetails?: DirectoryUserDetails,
  ): DirectoryUserDetails {
    const details: DirectoryUserDetails = { username };
    if (!userDetails) {
      return details;
    }

    for (const [key, value] of Object.entries(userDetails)) {
      if (key === "username" || typeof value !== "string" || !value.trim()) {
        continue;
      }
      details[key] = value;
    }

    return details;
  }

  private async encryptUserDetailsForTenant(userDetails: DirectoryUserDetails): Promise<string> {
    const encoder = new TextEncoder();
    const payload = encoder.encode(JSON.stringify(userDetails));
    const encrypted = await this.tenant.encryptPayload(payload, DEFAULT_TENANT_KEY_ID);
    return this.uint8ArrayToBase64(encrypted);
  }

  /**
   * Decrypt the `user_details_encrypted` blob on a grant document. Uses the
   * shared `_encrypted` / `_encrypted_key` field convention so the key id is
   * resolved from the optional `user_details_encrypted_key` companion field,
   * defaulting to the tenant default key for legacy grants that lack it.
   */
  private async decryptUserDetailsForTenant(data: Record<string, unknown>): Promise<DirectoryUserDetails | null> {
    const decoded = await decryptEncryptedField(this.tenant, data, "user_details_encrypted");
    if (decoded === null) {
      return null;
    }
    try {
      const parsed = JSON.parse(decoded) as Record<string, unknown>;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return null;
      }

      const details: DirectoryUserDetails = {};
      for (const [key, value] of Object.entries(parsed)) {
        if (typeof value === "string" && value.trim()) {
          details[key] = value;
        }
      }

      return Object.keys(details).length ? details : null;
    } catch (error) {
      this.logger.debug("Could not parse tenant-readable user details, treating entry as legacy or inaccessible", error);
      return null;
    }
  }

  private async buildUserLookups(data: Record<string, unknown>): Promise<DirectoryUserLookup[]> {
    // One lookup per active device key pair so transport wrap / auth always
    // use the encryption key that belongs to the authenticating signing key
    // (§6.5 multi-device). extractActiveKeyPairs already falls back through
    // the legacy array/scalar forms.
    const pairs = extractActiveKeyPairs(data);
    if (pairs.length === 0) {
      return [];
    }
    const person = await this.buildPersonLookup(data);
    return pairs.map((pair) => ({
      ...person,
      signingPublicKey: pair.signingPublicKey,
      encryptionPublicKey: pair.encryptionPublicKey,
      ...(pair.joinResponseWrapped
        ? { joinResponseWrapped: pair.joinResponseWrapped }
        : {}),
    }));
  }

  /** What a grant says about the person, without the keys of a device. */
  private async buildPersonLookup(data: Record<string, unknown>): Promise<DirectoryUserLookup> {
    const encryptedDetails = typeof data.user_details_encrypted === "string" ? data.user_details_encrypted : null;
    const details = encryptedDetails ? await this.decryptUserDetailsForTenant(data) : null;
    const username = details?.username
      ?? (typeof data.username_hash === "string" ? data.username_hash : "");

    // Surface the precomputed identity-hash bundle (§6.5). Legacy grants written
    // before the bundle existed have neither field; fall back to the single
    // username_hash (exact-match only, version 0) so the reader can flag the
    // grant for backfill.
    const usernameHash = typeof data.username_hash === "string" ? data.username_hash : null;
    const identityHashes = Array.isArray(data.identity_hashes)
      ? data.identity_hashes.filter((h): h is string => typeof h === "string" && h.length > 0)
      : usernameHash
        ? [usernameHash]
        : [];
    const identityHashesV = typeof data.identity_hashes_v === "number"
      ? data.identity_hashes_v
      : 0;

    return {
      username,
      signingPublicKey: "",
      encryptionPublicKey: "",
      details,
      identityHashes,
      identityHashesV,
    };
  }

  private async encryptGroupMemberForTenant(plaintext: string): Promise<string> {
    const encoder = new TextEncoder();
    const encrypted = await this.tenant.encryptPayload(encoder.encode(plaintext), DEFAULT_TENANT_KEY_ID);
    return this.uint8ArrayToBase64(encrypted);
  }

  /**
   * Encrypt a rule's cleartext targets (usernames + groups) with the tenant
   * default key so admin UIs can display who a rule targets without reversing
   * the salted hashes. Mirrors {@link encryptUserDetailsForTenant}: the blob is
   * opaque to the sync server (it never holds the tenant key) but readable by
   * tenant clients. Returns "" when there is nothing cleartext to store (e.g. a
   * rule authored from raw hashes / pseudo-tokens only).
   */
  /**
   * Resolve a rule's targets (explicit `users_hashes` + named `usernames` /
   * `groups`) to the salted hash set evaluation matches against. Usernames are
   * hashed as-is; **group names are normalized (lowercased) first** so they
   * match the identity set, which hashes the normalized group names returned by
   * {@link resolveGroupsForUser} (the group cache is keyed by
   * {@link normalizeGroupName}). Without this, a mixed-case group target like
   * "Analysts" would never intersect a member's identity (hashed as "analysts").
   */
  private async resolveRuleTargetHashes(rule: {
    users_hashes?: string[];
    usernames?: string[];
    groups?: string[];
  }): Promise<Set<string>> {
    const resolvedHashes = new Set<string>(rule.users_hashes ?? []);
    for (const name of rule.usernames ?? []) {
      resolvedHashes.add(await this.hashUsernameForWrite(name));
    }
    for (const group of rule.groups ?? []) {
      resolvedHashes.add(await this.hashUsernameForWrite(this.normalizeGroupName(group)));
    }
    return resolvedHashes;
  }

  private async encryptRuleTargetsForTenant(targets: RuleTargets): Promise<string> {
    const usernames = targets.usernames.filter((u) => typeof u === "string" && u.trim());
    const groups = targets.groups.filter((g) => typeof g === "string" && g.trim());
    if (usernames.length === 0 && groups.length === 0) {
      return "";
    }
    const payload = new TextEncoder().encode(JSON.stringify({ usernames, groups }));
    const encrypted = await this.tenant.encryptPayload(payload, DEFAULT_TENANT_KEY_ID);
    return this.uint8ArrayToBase64(encrypted);
  }

  /**
   * Decrypt a rule's {@link RuleTargets} display blob. Returns `null` for an
   * empty/unreadable blob (e.g. a client lacking the tenant default key), in
   * which case callers fall back to showing the raw `users_hashes`.
   */
  private async decryptRuleTargetsForTenant(encryptedBase64: string): Promise<RuleTargets | null> {
    if (!encryptedBase64) return null;
    try {
      const encrypted = this.base64ToUint8Array(encryptedBase64);
      const decrypted = await this.tenant.decryptPayload(encrypted, DEFAULT_TENANT_KEY_ID);
      const parsed = JSON.parse(new TextDecoder().decode(decrypted)) as Record<string, unknown>;
      const usernames = Array.isArray(parsed.usernames)
        ? parsed.usernames.filter((u): u is string => typeof u === "string")
        : [];
      const groups = Array.isArray(parsed.groups)
        ? parsed.groups.filter((g): g is string => typeof g === "string")
        : [];
      return { usernames, groups };
    } catch (error) {
      this.logger.debug("Could not decrypt rule targets, falling back to hashes", error);
      return null;
    }
  }

  private async decryptGroupMemberForTenant(encryptedBase64: string): Promise<string | null> {
    try {
      const encrypted = this.base64ToUint8Array(encryptedBase64);
      const decrypted = await this.tenant.decryptPayload(encrypted, DEFAULT_TENANT_KEY_ID);
      const member = new TextDecoder().decode(decrypted).trim();
      return member || null;
    } catch (error) {
      this.logger.debug("Could not decrypt group member entry, skipping unreadable member", error);
      return null;
    }
  }

  /**
   * Convert a Uint8Array to a base64 string.
   */
  private uint8ArrayToBase64(bytes: Uint8Array): string {
    let binary = "";
    for (let i = 0; i < bytes.length; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary);
  }

  private base64ToUint8Array(base64: string): Uint8Array {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }
}
const GUEST_TICKET_ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

function guestTicketPem(spki: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < spki.length; i++) binary += String.fromCharCode(spki[i]);
  const b64 = btoa(binary);
  const lines = b64.match(/.{1,64}/g) ?? [b64];
  return `-----BEGIN PUBLIC KEY-----\n${lines.join("\n")}\n-----END PUBLIC KEY-----`;
}

function base64UrlNoPad(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** A copy of the `voice` part, so callers cannot change the cached head. */
function copyVoicePolicy(voice: LlmVoicePolicy): LlmVoicePolicy {
  return {
    ...(voice.allowedProviders ? { allowedProviders: [...voice.allowedProviders] } : {}),
    ...(voice.allowedEndpoints ? { allowedEndpoints: [...voice.allowedEndpoints] } : {}),
    ...(voice.allowedRegions ? { allowedRegions: [...voice.allowedRegions] } : {}),
    ...(voice.localOnly !== undefined ? { localOnly: voice.localOnly } : {}),
    ...(voice.denyUse !== undefined ? { denyUse: voice.denyUse } : {}),
  };
}
