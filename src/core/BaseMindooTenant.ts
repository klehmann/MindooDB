import type { SelfGrantKeyRecord } from "./userkeys/selfGrantKeyRecord";
import type { MaterializationPool } from "./materialize/pool";
import type { TimeBasis } from "./query/types";
import { fingerprintPublicKeyPem } from "./userkeys/fingerprint";
import { INVITATION_DOC_ID_PREFIX, JOIN_REQUESTS_DB_ID } from "./joinrequests/types";
import {
  MindooTenant,
  EncryptedPrivateKey,
  MindooDB,
  ContentAddressedStore,
  ContentAddressedStoreFactory,
  OpenStoreOptions,
  StoreKind,
  OpenDBOptions,
  CloseDBOptions,
  MindooTenantFactory,
  MindooTenantDirectory,
  StoreEntryMetadata,
  SigningKeyPair,
  JoinRequest,
  JoinResponse,
  JoinResponseEncryptedDocKey,
  JoinResponseEncryptedDocKeyVersion,
  ApproveJoinRequestOptions,
  ApproveAdminRequestOptions,
  ConnectToServerOptions,
  DEFAULT_TENANT_KEY_ID,
  GUEST_SHARE_KEY_ID_PREFIX,
  PublishToServerOptions,
  PUBLIC_INFOS_KEY_ID,
  DIRECTORY_DB_ID,
  USER_DIRECTORY_DB_ID,
} from "./types";
import { PrivateUserId, PublicUserId, usernamesEqual } from "./userid";
import { CryptoAdapter } from "./crypto/CryptoAdapter";
import { authChallengeSigningBytes } from "./crypto/AuthChallenge";
import { KeyBag, type KeyBagChangeCursor } from "./keys/KeyBag";
import { BaseMindooDB } from "./BaseMindooDB";
import { LayeredContentAddressedStore } from "./appendonlystores/LayeredContentAddressedStore";
import { DraftNotAllowedError, TouchedDocSet, scanAllMetadata, type DraftDatabaseContext } from "./drafts/DraftDatabaseContext";
import type { CreateStoreResult } from "./appendonlystores/types";
import type { MindooDraft, MindooDraftInfo } from "./types";
import { TenantDraft, type DraftTenantHost } from "./drafts/TenantDraft";
import { DraftSummaryStore } from "./drafts/DraftSummaryStore";
import { DraftFullTextIndex } from "./drafts/DraftFullTextIndex";
import { getFulltextTable } from "./cache/FulltextTable";
import { getDocStateTable } from "./cache/DocStateTable";
import { generateObjectId } from "./utils/idGeneration";
import { DEVICE_CERT_DOC_ID_PREFIX } from "./userkeys/deviceCertificate";
import { BaseMindooTenantDirectory } from "./BaseMindooTenantDirectory";
import { extractRevokedKeyPairs, extractWipeRequestedSigningKeys } from "./accesscontrol/grantKeys";
import { PAPER_RESCUE_DOC_ID_PREFIX, PaperRescueManager } from "./recovery/PaperRescueDevice";
import { RECOVERY_CONTACTS_DOC_ID_PREFIX } from "./recovery/RecoveryContactsDocument";
import { RecoveryContactsManager, approveOwnRescueDevices } from "./recovery/RecoveryContactsManager";
import { SHARED_ADMIN_KEY_DOC_ID_PREFIX, SharedAdminKeyManager } from "./recovery/SharedAdminKeyManager";
import { computeRecoveryProtectionState } from "./recovery/recoveryProtection";
import { UserKeyManager } from "./userkeys/UserKeyManager";
import type {
  PendingUserKeyDevice,
  UserKeyEnrollmentStatus,
} from "./userkeys/types";
import { currentUserKeyEpoch, USERKEY_DOC_ID_PREFIX } from "./userkeys/types";
import { asUserKeyPayload } from "./userkeys/validateUserKeyDocument";
import { allRecipientWraps, hasRecipientWraps, isSealedKeyId } from "./userkeys/sealedTypes";
import type { EntryRecipients } from "./userkeys/sealedTypes";
import { newestRecipientBlock, resolveRecipientSpecs, sealToTargets } from "./userkeys/recipients";
import type { RecipientOptions, RecipientSpec } from "./userkeys/sealedTypes";
import {
  SEALED_VALUE_VERSION,
  encryptSealedValueContent,
  openSealedValueWithKeys,
  type SealedValue,
} from "./userkeys/sealedValues";
import { openBundleRangeWithExtra } from "./userkeys/sealedCrypto";

/** Compare form of raw key bytes. */
function bytesKey(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
  return out;
}
import { KeyBagReconciler } from "./accesscontrol/keyBagReconciler";
import { MindooDocSigner } from "./crypto/MindooDocSigner";
import { RSAEncryption } from "./crypto/RSAEncryption";
import { wrapDeviceJoinBootstrap } from "./join/deviceJoinBootstrap";
import { decryptPrivateKey as decryptPrivateKeyWithPassword } from "./crypto/privateKeyEncryption";
import { isIrohLocator, parseIrohLocator } from "./appendonlystores/network/irohLocator";
import {
  importEd25519PublicKeyFromPem,
  verifyEntrySignatureWithImportedKey,
} from "./crypto/EntrySignature";
import { buildDomainStatementBytes } from "./crypto/DomainStatement";
import { entryTrustedTime } from "./storeEntryTime";
import { computeContentHash } from "./utils/idGeneration";
import { semanticNow } from "./utils/timeSource";
import { Ed25519WitnessProvider } from "./accesscontrol/timestamp/Ed25519WitnessProvider";
import { ensureTenantSetupAdministrator, readTenantSetupLabel } from "./tenantSetup";
import { DeviceAccessRevokedError, SymmetricKeyNotFoundError } from "./errors";
import { Logger, MindooLogger, getDefaultLogLevel, LogLevel } from "./logging";
import { encodeMindooURI, isMindooURI } from "./uri/MindooURI";
import { decodeJoinRequestUri } from "./uri/joinRequestUri";
import {
  decodeAdminRequestUri,
  encodeAdminResponseUri,
  type AdminRequest,
  type AdminResponse,
} from "./uri/adminUri";
import { InMemoryLocalCacheStore, type LocalCacheStore } from "./cache/LocalCacheStore";
import { EncryptedLocalCacheStore } from "./cache/EncryptedLocalCacheStore";
import { CacheManager } from "./cache/CacheManager";
import { getSummaryTable } from "./cache/SummaryTable";
import { validateDatabaseId } from "./databaseIdValidation";
import { BackgroundTaskTracker } from "./BackgroundTaskTracker";
import { SingleFlight } from "./utils/singleFlight";
import { DirectoryAdminKeyResolver } from "./accesscontrol/directoryAdminResolver";
import { signingKeysEqual } from "./accesscontrol/DirectoryStateNode";
import { extractActiveKeyPairs } from "./accesscontrol/grantKeys";
import * as shares from "./personalShares";
import * as teamShares from "./teamShares";
import { createFetchKey, type CreateFetchKeyOptions, type FetchKey } from "./fetchkeys/FetchKey";
import { namedExport } from "./utils/dynamicImportInterop";

/**
 * BaseMindooTenant is a platform-agnostic implementation of MindooTenant
 * that works in both browser and server environments.
 * 
 * It uses a CryptoAdapter to abstract platform-specific crypto operations,
 * allowing the same implementation to work in browsers and Node.js.
 * 
 * Dependencies:
 * - Web Crypto API: Available in both browser (window.crypto) and Node.js (crypto.webcrypto)
 *   - AES-256-GCM encryption (widely supported)
 *   - Ed25519 signing/verification (Node.js 15+, Chrome 92+)
 *   - RSA/ECDH encryption (for encrypting named symmetric keys map)
 *   - PBKDF2 key derivation (for password-based key derivation)
 */
/** Least time between two uncached lookups of the sealed-block unwrap keys. */
const FRESH_UNWRAP_KEYS_INTERVAL_MS = 30_000;

/** Documents in `userdirectory` that count although an admin has revoked the device that wrote them. */
const OUTLIVE_THEIR_DEVICE = [
  USERKEY_DOC_ID_PREFIX,
  SHARED_ADMIN_KEY_DOC_ID_PREFIX,
  RECOVERY_CONTACTS_DOC_ID_PREFIX,
  PAPER_RESCUE_DOC_ID_PREFIX,
  DEVICE_CERT_DOC_ID_PREFIX,
];

export class BaseMindooTenant implements MindooTenant {
  private factory: MindooTenantFactory;
  private tenantId: string;
  private administrationPublicKey: string; // Administration public key (Ed25519, PEM format)
  private administrationEncryptionPublicKey: string; // Administration encryption public key (RSA-OAEP, PEM format)
  private currentUser: PrivateUserId;
  /** Open withDecryptedKeyReuse scopes and their shared decryptions. */
  private decryptedKeyReuseScopes = 0;
  private decryptedKeyReuse: WeakMap<EncryptedPrivateKey, Map<string, Promise<ArrayBuffer>>> | null = null;
  private currentUserPassword: string; // Password to decrypt user's private keys
  protected cryptoAdapter: CryptoAdapter;
  private keyBag: KeyBag;
  private storeFactory: ContentAddressedStoreFactory;
  private databaseCache: Map<string, MindooDB> = new Map();
  private databaseOpenInFlight: Map<string, Promise<MindooDB>> = new Map();
  private directoryCache: MindooTenantDirectory | null = null;
  private remoteStoreCache: Map<string, Promise<ContentAddressedStore>> = new Map();
  /**
   * Cursor into the local KeyBag changes feed. Tracks the last event
   * consumed by {@link reconcileKeyBagChanges} so we can replay only the
   * deltas and stay idempotent across both live notifications and
   * explicit reconcile calls.
   */
  private keyBagChangeCursor: KeyBagChangeCursor | null = null;
  /**
   * Disposer returned by {@link KeyBag.onChanges} for live notifications.
   * `null` once the tenant has been torn down via {@link disposeCacheManager}.
   */
  private unsubscribeKeyBagChanges: (() => void) | null = null;
  /**
   * Single-flight for {@link reconcileKeyBagChanges}. Concurrent calls
   * coalesce so live listener firings and explicit calls cannot race; a call
   * arriving mid-run gets one follow-up run, so a KeyBag change made while
   * databases were being reconciled is not left unconsumed.
   */
  private readonly keyBagReconcile = new SingleFlight(() => this.runKeyBagReconcile());

  // Cache for decrypted keys (to avoid repeated decryption)
  private decryptedTenantKeyCache?: Uint8Array;
  private decryptedUserSigningKeyCache?: CryptoKey;
  private decryptedUserEncryptionKeyCache?: CryptoKey;
  /**
   * Cache of imported AES-GCM `CryptoKey`s, keyed by usage + raw key bytes
   * (hex). `subtle.importKey` costs a WebCrypto round trip per call, which
   * adds up on bulk writes/reads (one import per store entry). Because the
   * cache is content-addressed by the key bytes, rotated key versions miss
   * the cache naturally — no explicit invalidation is needed.
   */
  private readonly importedAesKeyCache = new Map<string, CryptoKey>();
  /**
   * Cache of imported Ed25519 verify `CryptoKey`s, keyed by the PEM public
   * key. Signature verification runs once per entry when materializing
   * documents, so the per-call SPKI import is on the hot read path.
   */
  private readonly importedVerifyKeyCache = new Map<string, CryptoKey>();
  private static readonly MAX_IMPORTED_KEY_CACHE_ENTRIES = 128;
  private logger: Logger;

  // Single-flight for the SDK-driven key-distribution reconcile (§13), fired on
  // directory bring-up and after each directory pull. A trigger arriving
  // mid-run (e.g. a pull that brought a new distribution) gets one follow-up
  // run instead of being dropped. The driver's own re-trigger (directory
  // bring-up inside getDirectoryDB) is fire-and-forget, never awaited inside
  // the run, so it queues a follow-up rather than waiting for itself.
  private readonly keyDistributionReconcile = new SingleFlight(async () => {
    try {
      await this.reconcileKeyDistributionsForCurrentUser();
    } catch (error) {
      this.logger.warn(`reconcileKeyDistributionsForCurrentUserSafe: ${error}`);
    }
  });
  private userKeyReconcileScheduled = false;
  /** Fire-and-forget work of this tenant; see {@link whenBackgroundIdle}. */
  private readonly backgroundTasks = new BackgroundTaskTracker();
  private readonly userKeys = new UserKeyManager(this);
  private readonly recoveryContacts = new RecoveryContactsManager(this, this.userKeys);
  private readonly paperRescue = new PaperRescueManager(this, this.userKeys);
  private readonly sharedAdminKeys = new SharedAdminKeyManager(this, this.userKeys);
  private readonly sealedGenerations = new Map<string, Uint8Array[]>();
  /** Per sealed key id: the bundle of the recipient block last opened. */
  private readonly sealedBlocks = new Map<string, string>();
  /** Per sealed key id: the epoch of each cached generation (same order). */
  private readonly sealedEpochs = new Map<string, number[]>();
  /** Per sealed key id: newest block for which the whole key document history was explored. */
  private readonly sealedDeep = new Map<string, string>();
  /** Per sealed key id: older recipient blocks already tried. */
  private readonly sealedExplored = new Map<string, Set<string>>();
  /**
   * Per sealed key id: extra decryption keys outside the series (source ->
   * keys with their epoch). Two replicas (or two concurrent writers on one)
   * that create the same id with `assumeUniqueId` each seal their own document
   * key; two members that rotate the same series while apart each seal their
   * own new generation. Both stay in the document, so both keys are needed to
   * read what was written with them (see {@link ingestForkedSealedCreates}).
   * Sources: a block's bundle, `extra:<bundle>` for a block's `extra` field,
   * `displaced` for a generation a concurrent block replaced in the series.
   */
  private readonly sealedForkKeys = new Map<string, Map<string, Array<{ epoch: number; key: Uint8Array }>>>();
  /**
   * Private halves of deposit keys this session can open, by fingerprint
   * (see userkeys/depositKeys.ts). Held in memory only, like the sealed series:
   * a database registers one when it can read the deposit key document and
   * unregisters it when it loses access to the group.
   */
  private readonly depositUnwrapKeys = new Map<string, CryptoKey>();

  // Local cache support
  private cacheManager: CacheManager | null = null;

  /**
   * Optional map of additional trusted signing public keys.
   * Keys in this map are checked BEFORE the MindooTenantDirectory when validating
   * public signing keys. This is useful for server-to-server sync where
   * trusted server identities are configured out-of-band (e.g. server-env.json)
   * rather than registered in the directory database.
   *
   * Map key: signing public key (Ed25519, PEM format)
   * Map value: true if trusted, false if explicitly revoked
   */
  private additionalTrustedKeys?: ReadonlyMap<string, boolean>;

  constructor(
    factory: MindooTenantFactory,
    tenantId: string,
    administrationPublicKey: string,
    administrationEncryptionPublicKey: string,
    currentUser: PrivateUserId,
    currentUserPassword: string,
    keyBag: KeyBag,
    storeFactory: ContentAddressedStoreFactory,
    cryptoAdapter: CryptoAdapter,
    logger?: Logger,
    additionalTrustedKeys?: ReadonlyMap<string, boolean>,
    localCacheStore?: LocalCacheStore,
    /**
     * Optional pre-derived crypto material for the current user. When the
     * caller has already decrypted the user's signing/encryption private
     * keys (e.g. once at login) and/or derived the cache encryption key,
     * passing them here skips the per-instance PBKDF2 + decrypt path. The
     * `currentUserPassword` argument may then be empty and is never used
     * downstream (as long as the requested key is already present in the
     * cache).
     */
    preDecryptedMaterial?: {
      signingKey?: CryptoKey;
      encryptionKey?: CryptoKey;
      cacheEncryptionKey?: CryptoKey;
      userKeyPrivateBytes?: Uint8Array;
    },
  ) {
    this.factory = factory;
    this.tenantId = tenantId;
    this.administrationPublicKey = administrationPublicKey;
    this.administrationEncryptionPublicKey = administrationEncryptionPublicKey;
    this.currentUser = currentUser;
    this.currentUserPassword = currentUserPassword;
    this.keyBag = keyBag;
    this.storeFactory = storeFactory;
    this.additionalTrustedKeys = additionalTrustedKeys;
    if (!cryptoAdapter) {
      throw new Error("BaseMindooTenant requires a CryptoAdapter instance.");
    }
    this.cryptoAdapter = cryptoAdapter;
    // Create logger if not provided (for backward compatibility)
    this.logger =
      logger ||
      new MindooLogger(getDefaultLogLevel(), `Tenant:${tenantId}`, true);
    // Hook the local KeyBag changes feed:
    //  - Snapshot the cursor so any pre-existing key state is treated as
    //    "already seen" and only future mutations trigger reconciliation.
    //  - Subscribe to live events scoped to this tenant; missed events
    //    are still recovered when callers invoke
    //    {@link reconcileKeyBagChanges} explicitly (it replays from the
    //    cursor regardless of whether the listener fired).
    this.keyBagChangeCursor = this.keyBag.getLatestChangeCursor();
    this.unsubscribeKeyBagChanges = this.keyBag.onChanges((event) => {
      if (event.type !== "doc" || event.tenantId !== this.tenantId) {
        return;
      }
      // Fire-and-forget: errors are surfaced via the reconcile path itself.
      // We intentionally do not await here to keep the mutation call site
      // synchronous from the listener's perspective.
      this.trackBackgroundTask(
        this.reconcileKeyBagChanges().catch((error) => {
          this.logger.warn(`reconcileKeyBagChanges: ${error}`);
        }),
      );
    });

    // Pre-warm the per-user CryptoKey caches so getDecryptedSigningKey()
    // and getDecryptedEncryptionKey() never run PBKDF2 + decryptPrivateKey
    // when the caller has already derived these keys at login.
    if (preDecryptedMaterial?.signingKey) {
      this.decryptedUserSigningKeyCache = preDecryptedMaterial.signingKey;
    }
    if (preDecryptedMaterial?.encryptionKey) {
      this.decryptedUserEncryptionKeyCache = preDecryptedMaterial.encryptionKey;
    }
    if (preDecryptedMaterial?.userKeyPrivateBytes) {
      this.userKeys.seedDecryptedUserKeyBytes(preDecryptedMaterial.userKeyPrivateBytes);
    }

    // Set up cache if a local cache store is provided. When a pre-derived
    // cache encryption key is available, prefer that to skip the password
    // path and avoid retaining the plaintext password inside the encrypted
    // cache wrapper. Without either, a persistent cache would be encrypted
    // with a key everybody can derive, so it stays in memory instead.
    if (localCacheStore) {
      let encryptedStore: LocalCacheStore;
      if (localCacheStore.encryptedAtRest === true) {
        // Encrypted by the store itself (SQLCipher): no second layer.
        encryptedStore = localCacheStore;
      } else if (preDecryptedMaterial?.cacheEncryptionKey) {
        encryptedStore = new EncryptedLocalCacheStore(localCacheStore, {
          cacheKey: preDecryptedMaterial.cacheEncryptionKey,
          cryptoAdapter: this.cryptoAdapter,
          logger: this.logger.createChild("EncryptedCache"),
        });
      } else if (currentUserPassword) {
        encryptedStore = new EncryptedLocalCacheStore(
          localCacheStore,
          currentUserPassword,
          this.cryptoAdapter,
          this.logger.createChild("EncryptedCache"),
          currentUser.userSigningKeyPair.publicKey,
        );
      } else {
        this.logger.warn(
          "No cache encryption key and no password: the local cache is kept in memory only. " +
            "Pass preDecryptedUserKeys.cacheEncryptionKey to persist it encrypted.",
        );
        encryptedStore = new InMemoryLocalCacheStore();
      }
      this.cacheManager = new CacheManager(
        encryptedStore,
        undefined,
        this.logger.createChild("CacheManager"),
      );
    }
  }

  /**
   * Initialize the tenant.
   */
  async initialize(): Promise<void> {
    this.logger.info(`Initializing tenant ${this.tenantId}`);
    // KeyBag is already loaded by the caller before passing it to the constructor
    const keyCount = (await this.keyBag.listKeys()).length;
    this.logger.info(`Tenant initialized with ${keyCount} keys in KeyBag`);
  }

  /**
   * Get the CacheManager for this tenant (null if caching is disabled).
   */
  getCacheManager(): CacheManager | null {
    return this.cacheManager;
  }

  /**
   * Flush and dispose the cache manager.
   * Should be called when the tenant is being closed.
   */
  async disposeCacheManager(): Promise<void> {
    // Unsubscribe from KeyBag changes alongside cache teardown. Callers
    // already use `disposeCacheManager` as the "tenant is closing" signal,
    // so this keeps lifecycle hooks in one place. Safe to call multiple
    // times - the disposer is nulled out after the first call.
    this.unsubscribeKeyBagChanges?.();
    this.unsubscribeKeyBagChanges = null;
    // Background catch-ups write into the cache; let them finish before the
    // final flush instead of racing the teardown.
    await this.whenBackgroundIdle();
    if (this.cacheManager) {
      await this.cacheManager.dispose();
      this.cacheManager = null;
    }
  }

  /** Imported HMAC subkeys of {@link computeKeyedHash}, keyed by key id + purpose. */
  private keyedHashKeyCache: Map<string, Promise<CryptoKey>> = new Map();

  async computeKeyedHash(decryptionKeyId: string, purpose: string, data: string): Promise<string> {
    const subtle = this.cryptoAdapter.getSubtle();
    const cacheKey = `${decryptionKeyId}\u0000${purpose}`;
    let subkeyPromise = this.keyedHashKeyCache.get(cacheKey);
    if (!subkeyPromise) {
      subkeyPromise = (async () => {
        const symmetricKey = await this.getSymmetricKey(decryptionKeyId);
        // Key separation: never use the encryption key itself as HMAC key,
        // derive a purpose-bound subkey from it first.
        const rootKey = await subtle.importKey(
          "raw",
          symmetricKey.slice(),
          { name: "HMAC", hash: "SHA-256" },
          false,
          ["sign"],
        );
        const subkeyBytes = new Uint8Array(
          await subtle.sign("HMAC", rootKey, new TextEncoder().encode(`mindoodb/keyed-hash/v1/${purpose}`)),
        );
        return subtle.importKey("raw", subkeyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
      })();
      // A failed derivation (missing key) must not stick in the cache.
      subkeyPromise.catch(() => this.keyedHashKeyCache.delete(cacheKey));
      this.keyedHashKeyCache.set(cacheKey, subkeyPromise);
    }
    const subkey = await subkeyPromise;
    const mac = new Uint8Array(await subtle.sign("HMAC", subkey, new TextEncoder().encode(data)));
    let hex = "";
    for (let i = 0; i < mac.length; i++) {
      hex += mac[i].toString(16).padStart(2, "0");
    }
    return hex;
  }

  getCryptoAdapter(): CryptoAdapter {
    return this.cryptoAdapter;
  }

  private normalizeTimeTravelDate(value: OpenDBOptions["timeTravelDate"]): number | null {
    if (value == null || value === "") {
      return null;
    }
    const timestamp = value instanceof Date ? value.getTime() : typeof value === "number" ? value : Date.parse(value);
    if (!Number.isFinite(timestamp)) {
      throw new Error(`Invalid timeTravelDate: ${String(value)}`);
    }
    return timestamp;
  }

  getCurrentPrivateUser(): PrivateUserId {
    return this.currentUser;
  }

  getCurrentUserPassword(): string {
    return this.currentUserPassword;
  }

  getUserKeyManager(): UserKeyManager {
    return this.userKeys;
  }

  /**
   * The document store of `dbId` without opening (materializing) the
   * database: the open database's store, or a store handle from the factory.
   * For readers that only scan entries, such as the device-certificate index.
   */
  getDocStoreForDb(dbId: string): ContentAddressedStore {
    const live = this.databaseCache.get(dbId);
    if (live) return (live as BaseMindooDB).getStore();
    return this.storeFactory.createStore(dbId).docStore;
  }

  isDatabaseOpen(dbId: string): boolean {
    return this.databaseCache.has(dbId) || this.databaseOpenInFlight.has(dbId);
  }

  /** Fully initialized (not merely in-flight). See UserKeyManager.canReconcileAgainstUserDirectory. */
  isDatabaseReady(dbId: string): boolean {
    return this.databaseCache.has(dbId);
  }

  /**
   * Coalesce grant-driven user-key compares onto one run after the current
   * `updateUnifiedCache` stack unwinds. Calling reconcile synchronously from
   * the cache pass re-enters the cache via `findGrantAccessDocuments` and
   * unbounded-allocates.
   */
  scheduleUserKeyReconcile(): void {
    if (this.userKeys.isReconciling() || this.userKeyReconcileScheduled) return;
    this.userKeyReconcileScheduled = true;
    this.trackBackgroundTask(
      Promise.resolve().then(() => {
        this.userKeyReconcileScheduled = false;
        if (this.userKeys.isReconciling()) return;
        return this.reconcileUserKeysSafe();
      }),
    );
  }

  /**
   * Register fire-and-forget work so {@link whenBackgroundIdle} and shutdown
   * wait for it. The task must handle its own errors.
   */
  trackBackgroundTask(task: Promise<unknown>): void {
    this.backgroundTasks.run(task);
  }

  /**
   * Resolve once neither this tenant nor any of its open databases has
   * background work left (trust/key reconciles, auto-follow catch-ups,
   * pending change events), including work that finishing tasks start.
   *
   * @internal Shutdown and test hook.
   */
  async whenBackgroundIdle(): Promise<void> {
    for (;;) {
      let waited = await this.backgroundTasks.settle();
      for (const db of Array.from(this.databaseCache.values())) {
        const idle = (db as { whenBackgroundIdle?: () => Promise<boolean> }).whenBackgroundIdle;
        if (idle && (await idle.call(db))) {
          waited = true;
        }
      }
      if (!waited) {
        return;
      }
    }
  }

  noteUserDirectoryFetched(): void {
    this.userKeys.noteUserDirectoryFetched();
  }

  noteUserDirectoryFetchFailed(error: unknown): void {
    this.userKeys.noteUserDirectoryFetchFailed(error);
  }

  async listPendingUserKeyDevices(): Promise<PendingUserKeyDevice[]> {
    return this.userKeys.listPendingUserKeyDevices();
  }

  async listUserKeyDevices(): Promise<import("./userkeys/types").UserKeyDeviceRow[]> {
    return this.userKeys.listUserKeyDevices();
  }

  async approveUserKeyDevice(fingerprint: string): Promise<void> {
    return this.userKeys.approveUserKeyDevice(fingerprint);
  }

  async declineUserKeyDevice(fingerprint: string): Promise<void> {
    return this.userKeys.declineUserKeyDevice(fingerprint);
  }

  async undoDeclineUserKeyDevice(fingerprint: string): Promise<void> {
    return this.userKeys.undoDeclineUserKeyDevice(fingerprint);
  }

  async rotateUserKey(): Promise<void> {
    return this.userKeys.rotateUserKey();
  }

  async getDeviceSelfGrantPublicKey(): Promise<string | null> {
    return this.userKeys.getDeviceSelfGrantPublicKey();
  }

  /**
   * The self-grant key one of `username`'s active devices published in
   * `userdirectory` (docs/userkeys.md §9.4), or `null`. Admin use: pass its
   * `selfGrantPublicKey` to `directory.setDeviceSelfGrant`.
   */
  async findPublishedDeviceSelfGrantKey(username: string): Promise<SelfGrantKeyRecord | null> {
    return this.userKeys.findPublishedDeviceSelfGrantKey(username);
  }

  async issueDeviceCertificate(
    device: { signingPublicKey: string; encryptionPublicKey: string },
    label?: string,
  ): Promise<{ docId: string; certificate: import("./userkeys/deviceCertificate").DeviceCertificatePayload }> {
    return this.userKeys.issueDeviceCertificate(device, label);
  }

  async revokeOwnDeviceCertificate(fingerprint: string): Promise<number> {
    return this.userKeys.revokeOwnDeviceCertificate(fingerprint);
  }

  async listOwnDeviceCertificates(): Promise<
    Array<{
      docId: string;
      fingerprint: string;
      certificate: import("./userkeys/deviceCertificate").DeviceCertificatePayload;
    }>
  > {
    return this.userKeys.listOwnDeviceCertificates();
  }

  // ==================== Recovery contacts (docs/userkeys.md §12) ====================

  async setupRecoveryContacts(
    contacts: string[],
    options?: import("./recovery/RecoveryContactsManager").SetupRecoveryContactsOptions,
  ): Promise<import("./recovery/RecoveryContactsManager").SetupRecoveryContactsResult> {
    return this.recoveryContacts.setup(contacts, options);
  }

  async getRecoveryContactsSetup(): Promise<import("./recovery/RecoveryContactsDocument").RecoveryContactsSetup | null> {
    return this.recoveryContacts.getSetup();
  }

  async removeRecoveryContacts(options?: { withdrawRescueDevices?: string[] }): Promise<number> {
    return this.recoveryContacts.remove(options);
  }

  async listRecoveryContactRequests(): Promise<import("./recovery/RecoveryContactsManager").RecoveryContactRequest[]> {
    return this.recoveryContacts.listRequests();
  }

  async createRecoveryHelperPackage(
    person: string,
    options?: { serverUrl?: string },
  ): Promise<import("./recovery/recoveryPackage").RecoveryHelperPackage> {
    return this.recoveryContacts.createHelperPackage(person, options);
  }

  async canIssueDeviceCertificates(): Promise<boolean> {
    return this.userKeys.canIssueDeviceCertificates();
  }

  async listRescueDeviceSigningKeys(): Promise<Array<{ username: string; signingPublicKey: string }>> {
    const paper = (await this.paperRescue.listAll()).map((r) => ({
      username: r.payload.username,
      signingPublicKey: r.payload.rescueDevice.signingPublicKey,
    }));
    return [...(await this.recoveryContacts.rescueDeviceSigningKeys()), ...paper];
  }

  async createPaperRescueDevice(options?: {
    label?: string;
    allowAdminApproval?: boolean;
  }): Promise<import("./recovery/PaperRescueDevice").CreatePaperRescueResult> {
    return this.paperRescue.create(options);
  }

  async listPaperRescueDevices(): Promise<import("./recovery/PaperRescueDevice").PaperRescueRecord[]> {
    return this.paperRescue.list();
  }

  async removePaperRescueDevices(): Promise<number> {
    return this.paperRescue.remove();
  }

  // ==================== Administrator key in parts (docs/userkeys.md §13) ====================

  async shareAdminKey(input: import("./recovery/SharedAdminKeyManager").ShareAdminKeyInput): Promise<import("./recovery/SharedAdminKeyManager").ShareAdminKeyResult> {
    return this.sharedAdminKeys.share(input);
  }

  async listSharedAdminKeys(): Promise<import("./recovery/SharedAdminKeyManager").SharedAdminKey[]> {
    return this.sharedAdminKeys.list();
  }

  async listAdminKeyPartHolders(docId: string): Promise<import("./recovery/SharedAdminKeyManager").AdminKeyPartHolder[]> {
    return this.sharedAdminKeys.listHolders(docId);
  }

  async giveAdminKeyPart(docId: string, secret: string, deviceFingerprint: string): Promise<void> {
    return this.sharedAdminKeys.givePart(docId, secret, deviceFingerprint);
  }

  async saveOwnAdminKeyPart(docId: string, part: import("./recovery/adminKeyParts").AdminKeyPart): Promise<void> {
    return this.sharedAdminKeys.saveOwnPart(docId, part);
  }

  async getOwnAdminKeyPart(docId: string): Promise<import("./recovery/adminKeyParts").AdminKeyPart | null> {
    return this.sharedAdminKeys.ownPart(docId);
  }

  async openSharedAdminKey(docId: string, otherPart: import("./recovery/adminKeyParts").AdminKeyPart): Promise<string> {
    return this.sharedAdminKeys.open(docId, otherPart);
  }

  async requestAdminKeyPart(docId: string, reason: string): Promise<import("./recovery/SharedAdminKeyManager").PendingAdminKeyRequest> {
    return this.sharedAdminKeys.request(docId, reason);
  }

  async listAdminKeyPartRequests(): Promise<import("./recovery/SharedAdminKeyManager").AdminKeyPartRequest[]> {
    return this.sharedAdminKeys.listRequests();
  }

  async answerAdminKeyPartRequest(requestId: string, allow: boolean): Promise<void> {
    return this.sharedAdminKeys.answer(requestId, allow);
  }

  async readAdminKeyPartAnswer(request: import("./recovery/SharedAdminKeyManager").PendingAdminKeyRequest): Promise<import("./recovery/SharedAdminKeyManager").AdminKeyPartAnswer> {
    return this.sharedAdminKeys.readAnswer(request);
  }

  async withdrawAdminKeyPartRequest(request: import("./recovery/SharedAdminKeyManager").PendingAdminKeyRequest): Promise<void> {
    return this.sharedAdminKeys.withdraw(request);
  }

  async reconcileUserKeys(options?: { allowSelfCreate?: boolean }): Promise<UserKeyEnrollmentStatus> {
    const status = await this.userKeys.reconcile(options);
    if (status.state === "approved") await this.approveOwnRescueDevicesSafe();
    return status;
  }

  /**
   * Wrap the User-Key to this person's own admin-approved rescue devices that
   * reached the grant (docs/userkeys.md §12.9). Runs after every reconcile;
   * the attestation in their `rcv_`/`rpp_` document is what allows skipping
   * the approval dialog.
   */
  async approveOwnRescueDevices(): Promise<number> {
    if (!(await this.hasDecryptionKey(DEFAULT_TENANT_KEY_ID))) return 0;
    const contacts = await this.recoveryContacts.ownRescueDevices();
    if (!contacts.usernameHash) return 0;
    const paper = (await this.paperRescue.list()).map((r) => r.payload.rescueDevice);
    return approveOwnRescueDevices(this.userKeys, contacts.usernameHash, [...contacts.refs, ...paper]);
  }

  private async approveOwnRescueDevicesSafe(): Promise<void> {
    try {
      const approved = await this.approveOwnRescueDevices();
      if (approved > 0) this.logger.info(`Wrapped the User-Key to ${approved} own rescue device(s)`);
    } catch (error) {
      this.logger.warn(`approveOwnRescueDevices: ${error}`);
    }
  }

  async getRecoveryContactsStatus(): Promise<import("./recovery/RecoveryContactsManager").RescueDeviceStatus | null> {
    return this.recoveryContacts.status();
  }

  async getPaperRescueStatus(): Promise<import("./recovery/RecoveryContactsManager").RescueDeviceStatus | null> {
    return this.paperRescue.status();
  }

  /**
   * How well this person's User-Key is protected against losing devices
   * (docs/recovery.md §7): own devices holding it, recovery contacts, paper
   * rescue device, and whether losing this device would lose the key.
   */
  async getRecoveryProtectionState(): Promise<import("./recovery/recoveryProtection").RecoveryProtectionState> {
    const directory = (await this.openDirectory()) as BaseMindooTenantDirectory;
    return computeRecoveryProtectionState({
      userKeys: this.userKeys,
      directory,
      selfGrant: () => this.userKeys.canIssueDeviceCertificates(),
      contactsSetup: () => this.recoveryContacts.getSetup(),
      contactsStatus: () => this.recoveryContacts.status(),
      paperRecords: () => this.paperRescue.list(),
      paperStatus: () => this.paperRescue.status(),
    });
  }

  async reconcileUserKeysSafe(): Promise<void> {
    try {
      await this.userKeys.reconcile();
    } catch (error) {
      this.logger.warn(`reconcileUserKeysSafe: ${error}`);
    }
  }

  async getUserKeyEnrollmentStatus(): Promise<UserKeyEnrollmentStatus> {
    return this.userKeys.getEnrollmentStatus();
  }

  async ensureLocalUserKeyPair(): Promise<void> {
    await this.userKeys.ensureLocalUserKeyPair(this.currentUser, this.currentUserPassword);
  }

  /**
   * `generations` newest first. `block` is the recipient block they were sealed
   * into, so ingesting that same block again is skipped. `epochs` labels each
   * generation; by default they are the contiguous run that ends at the block's
   * epoch (or at `generations.length` without a block).
   */
  rememberSealedGenerations(
    keyId: string,
    generations: Uint8Array[],
    block?: EntryRecipients,
    epochs?: number[],
  ): void {
    const top = block?.epoch && block.epoch >= generations.length ? block.epoch : generations.length;
    this.sealedGenerations.set(keyId, generations);
    this.sealedEpochs.set(keyId, epochs ?? generations.map((_, index) => top - index));
    if (block) this.sealedBlocks.set(keyId, block.bundle);
    else this.sealedBlocks.delete(keyId);
  }

  /** The cached series with its epochs, newest first. */
  getSealedSeries(keyId: string): Array<{ epoch: number; key: Uint8Array }> {
    const generations = this.sealedGenerations.get(keyId) ?? [];
    const epochs = this.sealedEpochs.get(keyId) ?? generations.map((_, index) => generations.length - index);
    return generations.map((key, index) => ({ epoch: epochs[index], key }));
  }

  /**
   * Whether this session lacks some generation of a sealed key series (added
   * without the history, or away for a while): documents encrypted with a
   * missing generation are not readable although the key id is known.
   */
  isPartialSealedSeries(keyId: string): boolean {
    const epochs = this.sealedEpochs.get(keyId);
    if (!epochs?.length) return false;
    return epochs.length < Math.max(...epochs);
  }

  /**
   * True while a partial series has not been completed from the key document's
   * whole history yet: the older recipient blocks may hold more generations
   * for this reader than the newest one (see {@link ingestSealedFromEntries}).
   */
  needsDeepSealedIngest(keyId: string): boolean {
    return (
      this.isPartialSealedSeries(keyId) &&
      this.sealedDeep.get(keyId) !== this.sealedBlocks.get(keyId)
    );
  }

  getSealedGenerations(keyId: string): Uint8Array[] {
    return this.sealedGenerations.get(keyId) ?? [];
  }

  async getSealedUnwrapKeyStamp(): Promise<string> {
    const userKeys = await this.userKeys.userKeyUnwrapStamp();
    const deviceKey = await this.getEncryptionPrivateKeyForReconcile();
    return `u:${userKeys}|d:${deviceKey ? 1 : 0}|p:${[...this.depositUnwrapKeys.keys()].sort().join(",")}`;
  }

  async getSealedUnwrapFingerprints(): Promise<ReadonlySet<string> | null> {
    const userKeys = await this.userKeys.userKeyUnwrapStamp();
    if (!userKeys || userKeys === "local") return null;
    const fingerprints = new Set(userKeys.split(","));
    fingerprints.add(
      await fingerprintPublicKeyPem(
        this.currentUser.userEncryptionKeyPair.publicKey,
        this.cryptoAdapter.getSubtle(),
      ),
    );
    for (const fingerprint of this.depositUnwrapKeys.keys()) fingerprints.add(fingerprint);
    return fingerprints;
  }

  private async sealedUnwrapKeys(options?: { fresh?: boolean }): Promise<CryptoKey[]> {
    if (options?.fresh) this.lastFreshSealedUnwrapKeysAt = Date.now();
    return [
      ...(await this.userKeys.getUserKeyCryptoKeysForReconcile(options)),
      await this.getEncryptionPrivateKeyForReconcile(),
      ...this.depositUnwrapKeys.values(),
    ].filter((k): k is CryptoKey => !!k);
  }

  /**
   * The grant (`grantaccess` document id) this device acts under: the
   * `<grantDocId>` of the current user's personal databases, or null.
   */
  async getOwnGrantDocId(): Promise<string | null> {
    const me = await this.getCurrentUserId();
    const directory = await this.openDirectory();
    const grants = await directory.findGrantAccessDocuments!(me.username);
    const live = grants.filter((doc) => !doc.isDeleted());
    const mine = live.find((doc) => {
      const data = doc.getData() as Record<string, unknown>;
      return extractActiveKeyPairs(data).some((pair) => signingKeysEqual(pair.signingPublicKey, me.userSigningPublicKey));
    });
    return (mine ?? live[0])?.getId() ?? null;
  }

  /**
   * Publish who may sync this person's mailbox, calendar, contacts and outbox,
   * and the deposit keys depositors seal to (docs/accesscontrol.md §6.11,
   * "Delegation"). Replaces the previous record (a new one with the next
   * revision; older ones of this person are deleted). The record is
   * `$publicinfos`: the sync server enforces it and the mail gateway reads the
   * deposit keys. Who can decrypt is decided by the group documents in those
   * databases, which the caller updates together with this.
   */
  /**
   * A fresh symmetric key for a document shared with a guest through a read
   * ticket (docs/accesscontrol.md §6.14): stored in this device's key bag
   * under `keyId` (save the key bag afterwards), returned once as
   * `contentKey` (base64url) for the link fragment. Create the shared
   * document with `decryptionKeyId: keyId`; only holders of the link (and
   * this key bag) can decrypt it.
   */
  async createGuestShareKey(): Promise<{ keyId: string; contentKey: string }> {
    const key = this.cryptoAdapter.getRandomValues(new Uint8Array(32));
    const idBytes = this.cryptoAdapter.getRandomValues(new Uint8Array(12));
    const keyId = `${GUEST_SHARE_KEY_ID_PREFIX}${Array.from(idBytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
    await this.keyBag.set("doc", this.tenantId, keyId, key, Date.now());
    let binary = "";
    for (let i = 0; i < key.length; i++) binary += String.fromCharCode(key[i]);
    const contentKey = btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    return { keyId, contentKey };
  }

  async importGuestShareKey(keyId: string, contentKey: string): Promise<void> {
    if (!keyId.startsWith(GUEST_SHARE_KEY_ID_PREFIX) || !/^[0-9a-f]{24}$/.test(keyId.slice(GUEST_SHARE_KEY_ID_PREFIX.length))) {
      throw new Error("importGuestShareKey: not a guest share key id");
    }
    const b64 = contentKey.replace(/-/g, "+").replace(/_/g, "/");
    const binary = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
    const key = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) key[i] = binary.charCodeAt(i);
    if (key.length !== 32) throw new Error("importGuestShareKey: the key must be 32 bytes");
    if (await this.keyBag.get("doc", this.tenantId, keyId)) return;
    await this.keyBag.set("doc", this.tenantId, keyId, key, Date.now());
  }

  async publishPersonalShares(input: {
    depositKeys?: Record<string, shares.PersonalShareDepositKey>;
    delegates?: shares.PersonalShareDelegate[];
  }): Promise<shares.PersonalSharesRecord> {
    const grant = await this.getOwnGrantDocId();
    if (!grant) throw new Error("publishPersonalShares: no grant for the current user");
    const own = await this.listOwnPersonalShareDocs(grant);
    const current = shares.newestPersonalShares(own);
    const record: shares.PersonalSharesRecord = {
      form: shares.PERSONAL_SHARES_FORM,
      grant,
      revision: (current?.record.revision ?? 0) + 1,
      depositKeys: input.depositKeys ?? current?.record.depositKeys ?? {},
      delegates: input.delegates ?? current?.record.delegates ?? [],
      writtenAt: Date.now(),
    };
    shares.validatePersonalShares(record);
    const db = await this.openDB(USER_DIRECTORY_DB_ID);
    await db.createDocument({
      idPrefix: shares.PERSONAL_SHARES_DOC_ID_PREFIX.slice(0, -1),
      decryptionKeyId: PUBLIC_INFOS_KEY_ID,
      initialValues: JSON.parse(JSON.stringify(record)) as Record<string, unknown>,
    });
    for (const old of own) {
      try {
        await db.deleteDocument(old.docId);
      } catch {
        // already gone
      }
    }
    return record;
  }

  async publishTeamShares(
    mailboxId: string,
    depositKeys: Record<string, shares.PersonalShareDepositKey>,
  ): Promise<teamShares.TeamSharesRecord> {
    const directory = await this.openDirectory();
    const current = await directory.getTeamShares?.(mailboxId);
    const record: teamShares.TeamSharesRecord = {
      form: teamShares.TEAM_SHARES_FORM,
      mailboxId,
      revision: (current?.revision ?? 0) + 1,
      depositKeys: { ...(current?.depositKeys ?? {}), ...depositKeys },
      writtenAt: Date.now(),
    };
    for (const [prefix, key] of Object.entries(record.depositKeys)) {
      if (prefix !== "tmail_" && prefix !== "tcal_") throw new Error(`team shares: "${prefix}" is not a team database prefix`);
      if (!key?.publicKey || !key?.fingerprint) throw new Error(`team shares: deposit key for "${prefix}" is incomplete`);
    }
    const db = await this.openDB(USER_DIRECTORY_DB_ID);
    await db.syncStoreChanges();
    // Own older records of this team go; other members' records stay theirs.
    const me = await this.getCurrentUserId();
    const old: string[] = [];
    for (const id of await db.getAllDocumentIds({ idPrefix: teamShares.TEAM_SHARES_DOC_ID_PREFIX.slice(0, -1) })) {
      try {
        const doc = await db.getDocument(id);
        const parsed = teamShares.parseTeamShares(doc.getData() as Record<string, unknown>);
        const create = (await db.getStore().findNewEntriesForDoc([], id)).find((m) => m.entryType === "doc_create");
        if (parsed?.mailboxId === mailboxId && create?.createdByPublicKey === me.userSigningPublicKey) old.push(id);
      } catch {
        // not readable
      }
    }
    await db.createDocument({
      idPrefix: teamShares.TEAM_SHARES_DOC_ID_PREFIX.slice(0, -1),
      decryptionKeyId: PUBLIC_INFOS_KEY_ID,
      initialValues: JSON.parse(JSON.stringify(record)) as Record<string, unknown>,
    });
    for (const id of old) {
      try {
        await db.deleteDocument(id);
      } catch {
        // already gone
      }
    }
    return record;
  }

  /** This person's current delegation record from the local `userdirectory`, or null. */
  async getOwnPersonalShares(): Promise<shares.PersonalSharesRecord | null> {
    const grant = await this.getOwnGrantDocId();
    if (!grant) return null;
    return shares.newestPersonalShares(await this.listOwnPersonalShareDocs(grant))?.record ?? null;
  }

  private async listOwnPersonalShareDocs(
    grant: string,
  ): Promise<Array<{ record: shares.PersonalSharesRecord; trustedTime: number; docId: string }>> {
    const db = await this.openDB(USER_DIRECTORY_DB_ID);
    await db.syncStoreChanges();
    const directory = await this.openDirectory();
    const me = await this.getCurrentUserId();
    const ownHash = await directory.resolveUsernameHashForSigningKey!(me.userSigningPublicKey, Number.MAX_SAFE_INTEGER);
    if (!ownHash) return [];
    const result: Array<{ record: shares.PersonalSharesRecord; trustedTime: number; docId: string }> = [];
    for (const id of await db.getAllDocumentIds()) {
      if (!id.startsWith(shares.PERSONAL_SHARES_DOC_ID_PREFIX)) continue;
      try {
        const doc = await db.getDocument(id);
        if (doc.isDeleted()) continue;
        const record = shares.parsePersonalShares(doc.getData() as Record<string, unknown>);
        // Only records of this person (the personal-document rule keeps
        // others from changing them, not from creating their own).
        if (!record || record.grant !== grant) continue;
        const create = (await db.getStore().findNewEntriesForDoc([], id)).find((m) => m.entryType === "doc_create");
        if (!create) continue;
        const creatorHash = await directory.resolveUsernameHashForSigningKey!(create.createdByPublicKey, Number.MAX_SAFE_INTEGER);
        if (!creatorHash || creatorHash !== ownHash) continue;
        result.push({ record, trustedTime: entryTrustedTime(create, Date.now()), docId: id });
      } catch {
        // unreadable
      }
    }
    return result;
  }

  /** Makes deliveries sealed to the deposit key `fingerprint` readable in this session. */
  registerDepositUnwrapKey(fingerprint: string, privateKey: CryptoKey): void {
    this.depositUnwrapKeys.set(fingerprint, privateKey);
  }

  /** Forgets a deposit key (the group was left); returns whether it was held. */
  unregisterDepositUnwrapKey(fingerprint: string): boolean {
    return this.depositUnwrapKeys.delete(fingerprint);
  }

  hasDepositUnwrapKey(fingerprint: string): boolean {
    return this.depositUnwrapKeys.has(fingerprint);
  }

  /**
   * Drops the cached generations of a sealed key series, so the next ingest
   * decides access again from the wraps (used when a deposit key was given up).
   */
  forgetSealedSeries(keyId: string): void {
    this.sealedGenerations.delete(keyId);
    this.sealedEpochs.delete(keyId);
    this.sealedBlocks.delete(keyId);
    this.sealedDeep.delete(keyId);
    this.sealedExplored.delete(keyId);
    this.sealedForkKeys.delete(keyId);
  }

  /**
   * The unwrap keys are cached (see `getUserKeyCryptoKeysForReconcile`). When
   * a block does not open with them, the keys may be outdated (a User-Key
   * epoch this replica has not pulled yet): resolve them once more, at most
   * every {@link FRESH_UNWRAP_KEYS_INTERVAL_MS}, so blocks that are really not
   * for us (other people's sealed documents) do not each pay the full lookup.
   */
  private async freshSealedUnwrapKeysIfDue(): Promise<CryptoKey[] | null> {
    if (Date.now() - this.lastFreshSealedUnwrapKeysAt < FRESH_UNWRAP_KEYS_INTERVAL_MS) return null;
    return this.sealedUnwrapKeys({ fresh: true });
  }

  private lastFreshSealedUnwrapKeysAt = 0;

  private async openSealedBlock(
    recipients: EntryRecipients,
    keys: CryptoKey[],
  ): Promise<Array<{ epoch: number; key: Uint8Array }> | null> {
    const opened = await this.openSealedBlockWithExtra(recipients, keys);
    return opened?.range ?? null;
  }

  private async openSealedBlockWithExtra(
    recipients: EntryRecipients,
    keys: CryptoKey[],
  ): Promise<{
    range: Array<{ epoch: number; key: Uint8Array }>;
    extra: Array<{ epoch: number; key: Uint8Array }>;
  } | null> {
    // A deposit key is known by fingerprint: try it first when a wrap names it.
    const preferred = allRecipientWraps(recipients)
      .map((wrap) => this.depositUnwrapKeys.get(wrap.keyFingerprint))
      .filter((key): key is CryptoKey => !!key);
    if (preferred.length > 0) keys = [...preferred, ...keys.filter((key) => !preferred.includes(key))];
    for (const key of keys) {
      try {
        return await openBundleRangeWithExtra({ crypto: this.cryptoAdapter, recipients, privateKey: key });
      } catch {
        // try next key
      }
    }
    return null;
  }

  /** Adds `range` to the cached series of `keyId` (a newer block wins per epoch). */
  private mergeSealedSeries(
    keyId: string,
    range: Array<{ epoch: number; key: Uint8Array }>,
    preferRange: boolean,
  ): void {
    const byEpoch = new Map<number, Uint8Array>();
    const current = this.getSealedSeries(keyId);
    const displaced: Array<{ epoch: number; key: Uint8Array }> = [];
    for (const entry of preferRange ? current : range) byEpoch.set(entry.epoch, entry.key);
    for (const entry of preferRange ? range : current) {
      const before = byEpoch.get(entry.epoch);
      // Two keys for one epoch: concurrent rotations. The other stays a
      // decryption candidate, documents written with it remain readable.
      if (before && bytesKey(before) !== bytesKey(entry.key)) displaced.push({ epoch: entry.epoch, key: before });
      byEpoch.set(entry.epoch, entry.key);
    }
    if (displaced.length) this.addSealedForkKeys(keyId, "displaced", displaced);
    const epochs = [...byEpoch.keys()].sort((a, b) => b - a);
    this.sealedGenerations.set(keyId, epochs.map((epoch) => byEpoch.get(epoch)!));
    this.sealedEpochs.set(keyId, epochs);
  }

  /**
   * Opens the NEWEST recipient block of a key series. Opening it makes this
   * replica a reader (its generations are merged into the session cache);
   * failing to open it means removed or never added, and the cache is dropped.
   */
  async ingestSealedRecipients(keyId: string, recipients: EntryRecipients): Promise<void> {
    const cached = this.sealedGenerations.get(keyId);
    const epoch = typeof recipients.epoch === "number" ? recipients.epoch : 0;
    if (
      cached?.length &&
      (this.sealedBlocks.get(keyId) === recipients.bundle ||
        (epoch > 0 && cached.length >= epoch && !this.isPartialSealedSeries(keyId)))
    ) {
      return;
    }
    const keys = await this.sealedUnwrapKeys();
    if (keys.length === 0) {
      // Keep a create-time session DEK. Without unwrap keys we cannot prove
      // the wrap list excludes us, and deleting would make the author unable
      // to read a document they just sealed.
      return;
    }
    let opened = await this.openSealedBlockWithExtra(recipients, keys);
    if (!opened) {
      const fresh = await this.freshSealedUnwrapKeysIfDue();
      if (fresh?.length) opened = await this.openSealedBlockWithExtra(recipients, fresh);
    }
    if (opened) {
      this.mergeSealedSeries(keyId, opened.range, true);
      this.sealedBlocks.set(keyId, recipients.bundle);
      if (opened.extra.length) this.addSealedForkKeys(keyId, `extra:${recipients.bundle}`, opened.extra);
      return;
    }
    // Newest wrap list is not for us (removed, or never added). Drop any
    // session DEK so hasDecryptionKey / visibility reconcile hide the
    // document instead of leaving the last readable plaintext editable.
    this.sealedGenerations.delete(keyId);
    this.sealedEpochs.delete(keyId);
    this.sealedBlocks.delete(keyId);
    this.sealedDeep.delete(keyId);
    this.sealedExplored.delete(keyId);
    this.sealedForkKeys.delete(keyId);
  }

  /**
   * Seals `value` to people (their published User-Keys) or devices, for a
   * field of a document encrypted with another key (see {@link SealedValue}).
   * `options` as for sealed documents: the current user is included unless
   * `includeSelf` is false; `strict` fails on a recipient without a published
   * User-Key instead of leaving them out.
   */
  async sealValue(
    value: Uint8Array,
    recipients: RecipientSpec[],
    options?: RecipientOptions,
  ): Promise<SealedValue> {
    const resolved = await resolveRecipientSpecs({
      tenant: this,
      specs: recipients,
      options,
      addedBy: this.currentUser.userSigningKeyPair.publicKey,
      now: semanticNow(),
    });
    const { contentKey, ciphertext } = await encryptSealedValueContent(this.cryptoAdapter, value);
    const sealed = await sealToTargets({ tenant: this, generations: [contentKey], targets: resolved.targets, epoch: 1 });
    return {
      v: SEALED_VALUE_VERSION,
      ciphertext,
      recipients: sealed,
      to: resolved.targets.map((target) => ({ kind: target.kind, keyFingerprint: target.keyFingerprint })),
    };
  }

  /**
   * Opens a {@link SealedValue} with this identity's User-Key (any generation)
   * or device key. Returns null when it is not sealed to them.
   */
  async openSealedValue(sealed: SealedValue): Promise<Uint8Array | null> {
    const privateKeys = [
      ...(await this.userKeys.getUserKeyCryptoKeysForReconcile()),
      await this.getEncryptionPrivateKeyForReconcile(),
    ].filter((key): key is CryptoKey => !!key);
    return openSealedValueWithKeys({ crypto: this.cryptoAdapter, sealed, privateKeys });
  }

  /**
   * Hands a key document's recipient blocks to the session. The newest block
   * decides membership. A reader whose newest bundle does not reach back to
   * epoch 1 (it was sealed by a member without the older history, or the reader
   * joined late) completes the series from the older blocks it can open.
   * Pass `complete` when `entries` is the key document's whole history.
   */
  async ingestSealedFromEntries(
    keyId: string,
    entries: Array<{ recipients?: EntryRecipients; createdAt: number; entryType?: string }>,
    options?: { complete?: boolean },
  ): Promise<void> {
    if (!isSealedKeyId(keyId)) return;
    const newest = newestRecipientBlock(entries);
    if (!newest) return;
    await this.ingestSealedRecipients(keyId, newest);
    if (!this.sealedGenerations.get(keyId)?.length) return;
    if (this.isPartialSealedSeries(keyId)) {
      const explored = this.sealedExplored.get(keyId) ?? new Set<string>();
      this.sealedExplored.set(keyId, explored);
      const older = entries
        .filter(
          (entry): entry is { recipients: EntryRecipients; createdAt: number } =>
            !!entry.recipients &&
            hasRecipientWraps(entry.recipients) &&
            entry.recipients.bundle !== newest.bundle &&
            !explored.has(entry.recipients.bundle),
        )
        .sort((a, b) => b.recipients.epoch - a.recipients.epoch || b.createdAt - a.createdAt);
      let keys: CryptoKey[] | null = null;
      for (const entry of older) {
        if (!this.isPartialSealedSeries(keyId)) break;
        keys ??= await this.sealedUnwrapKeys();
        if (keys.length === 0) break;
        explored.add(entry.recipients.bundle);
        const range = await this.openSealedBlock(entry.recipients, keys);
        if (range) this.mergeSealedSeries(keyId, range, false);
      }
    }
    if (options?.complete) {
      const block = this.sealedBlocks.get(keyId);
      if (block) this.sealedDeep.set(keyId, block);
    }
    await this.ingestForkedSealedCreates(keyId, entries);
  }

  /**
   * A sealed document normally has one `doc_create`. Creating the same id
   * twice with `assumeUniqueId` (two devices, or two concurrent writers)
   * leaves two creates, each sealed with its own document key, and the series
   * holds only one of them: the other create could not be decrypted and every
   * load of the document (and every query of its database) failed. The keys
   * of such a create are opened from its own recipient block and kept as
   * extra decryption candidates; they never change the series or membership.
   * Only creates whose block is not the series' newest are opened, once each.
   */
  private async ingestForkedSealedCreates(
    keyId: string,
    entries: Array<{ recipients?: EntryRecipients; createdAt: number; entryType?: string }>,
  ): Promise<void> {
    if (!this.sealedGenerations.get(keyId)?.length) return;
    const current = this.sealedBlocks.get(keyId);
    const known = this.sealedForkKeys.get(keyId);
    // The series' top epoch: a block at that epoch (or above, not opened as the
    // newest because of a later block at the same epoch) other than the current
    // one is a concurrent rotation.
    const topEpoch = Math.max(0, ...(this.sealedEpochs.get(keyId) ?? []));
    const creates = entries.filter(
      (entry): entry is { recipients: EntryRecipients; createdAt: number; entryType?: string } =>
        (entry.entryType === "doc_create" || (entry.recipients?.epoch ?? 0) >= topEpoch) &&
        !!entry.recipients &&
        hasRecipientWraps(entry.recipients) &&
        entry.recipients.bundle !== current &&
        !known?.has(entry.recipients.bundle),
    );
    if (creates.length === 0) return;
    const keys = await this.sealedUnwrapKeys();
    if (keys.length === 0) return;
    const held = new Set(this.getSealedGenerations(keyId).map((key) => bytesKey(key)));
    for (const entry of creates) {
      const opened = await this.openSealedBlockWithExtra(entry.recipients, keys);
      const extra = [...(opened?.range ?? []), ...(opened?.extra ?? [])].filter(
        (item) => !held.has(bytesKey(item.key)),
      );
      let map = this.sealedForkKeys.get(keyId);
      if (!map) {
        map = new Map();
        this.sealedForkKeys.set(keyId, map);
      }
      // Also remembered when nothing new came out: not opened again.
      map.set(entry.recipients.bundle, extra);
    }
  }

  /** Adds decryption keys outside the series (see {@link sealedForkKeys}). */
  private addSealedForkKeys(keyId: string, source: string, keys: Array<{ epoch: number; key: Uint8Array }>): void {
    let map = this.sealedForkKeys.get(keyId);
    if (!map) {
      map = new Map();
      this.sealedForkKeys.set(keyId, map);
    }
    const seen = new Set([...map.values()].flat().map((item) => bytesKey(item.key)));
    const fresh = keys.filter((item) => !seen.has(bytesKey(item.key)));
    if (fresh.length) map.set(source, [...(map.get(source) ?? []), ...fresh]);
  }

  /**
   * Keys of a sealed series that are not in the series itself: generations of
   * concurrent rotations and of forked creates, with their epoch. A repair
   * rotation puts them into the new block (`extra`), so members added later
   * read what was written with them.
   */
  getSealedForkKeys(keyId: string): Array<{ epoch: number; key: Uint8Array }> {
    const held = new Set(this.getSealedGenerations(keyId).map((key) => bytesKey(key)));
    const out = new Map<string, { epoch: number; key: Uint8Array }>();
    for (const item of [...(this.sealedForkKeys.get(keyId)?.values() ?? [])].flat()) {
      const id = bytesKey(item.key);
      if (!held.has(id)) out.set(id, item);
    }
    return [...out.values()];
  }

  getFactory(): MindooTenantFactory {
    return this.factory;
  }

  getId(): string {
    return this.tenantId;
  }

  /**
   * Get the administration public key for this tenant.
   * Used for creating document signers for administrative operations.
   * 
   * @return The administration public key (Ed25519, PEM format)
   */
  getAdministrationPublicKey(): string {
    return this.administrationPublicKey;
  }

  /**
   * Signing keys this process writes with besides the current user's (e.g. a
   * delegated admin key, docs/accesscontrol.md §6.13). Directory entries such a
   * key wrote here count locally before a witness stamped them.
   */
  private readonly localSigningKeys = new Set<string>();
  /** Store-level admin-key resolver of the open `directory` database (§6.13). */
  private directoryAdminResolver: DirectoryAdminKeyResolver | null = null;
  /** Public keys derived from admin private keys handed to directory methods. */
  private readonly adminPublicKeyByPrivateKey = new WeakMap<EncryptedPrivateKey, string>();

  /** Remember that this process signs with `publicKey` (see {@link isLocalSigningKey}). */
  noteLocalSigningKey(publicKey: string): void {
    this.localSigningKeys.add(publicKey.replace(/\s+/g, ""));
  }

  /** Whether this process signs with `publicKey`: the current user or a noted key. */
  isLocalSigningKey(publicKey: string): boolean {
    const normalized = publicKey.replace(/\s+/g, "");
    if (this.currentUser.userSigningKeyPair.publicKey.replace(/\s+/g, "") === normalized) return true;
    return this.localSigningKeys.has(normalized);
  }

  /**
   * The store-level admin-key resolver for this tenant's `directory` database,
   * created on first use for `store`. Used by the directory load path and by
   * {@link isAdminSigningKeyAt}; it reads root-signed admin-key documents
   * straight from the store, so it never recurses into directory materialization.
   */
  getDirectoryAdminResolver(store: ContentAddressedStore): DirectoryAdminKeyResolver {
    if (!this.directoryAdminResolver) {
      this.directoryAdminResolver = new DirectoryAdminKeyResolver({
        store,
        rootAdminKey: () => this.administrationPublicKey,
        decryptPayload: (encrypted, keyId) => this.decryptPayload(encrypted, keyId),
        subtle: this.cryptoAdapter.getSubtle(),
        isLocalSigningKey: (key) => this.isLocalSigningKey(key),
        now: () => semanticNow(),
      });
    }
    return this.directoryAdminResolver;
  }

  /**
   * Whether `signingKey` is a tenant admin at time `T` (docs/accesscontrol.md
   * §6.13): the root admin key always is; a delegated admin key is while its
   * admin-key document's window covers `T`. `T` is a witness time, or "now"
   * for live decisions.
   */
  async isAdminSigningKeyAt(signingKey: string, T: number): Promise<boolean> {
    if (signingKeysEqual(signingKey, this.administrationPublicKey)) return true;
    if (!this.directoryAdminResolver) {
      // Opening the directory registers the resolver. Never awaited from the
      // directory's own load path: that path uses its resolver directly.
      await this.openDB(DIRECTORY_DB_ID, { adminOnlyDb: true });
    }
    if (!this.directoryAdminResolver) return false;
    return this.directoryAdminResolver.isDelegatedAdminAt(signingKey, T);
  }

  /**
   * Whether `signingKey` has ever been a delegated admin key of this tenant (an
   * admin-key document exists, whatever its window). Such a key holds no grant,
   * so its trust is decided by {@link isAdminSigningKeyAt} alone.
   */
  async isKnownDelegatedAdminKey(signingKey: string): Promise<boolean> {
    if (!this.directoryAdminResolver) return false;
    return this.directoryAdminResolver.hasAdminKeyDocument(signingKey);
  }

  /**
   * The signing key pair for an admin private key passed to a directory method.
   * The root admin key pair is the default; for a delegated admin key
   * (§6.13) the public key is derived from the private key once and cached.
   * The derived key is remembered as a local signing key, so the directory
   * entries it writes count here before a witness stamps them.
   */
  async resolveAdminSigningKeyPair(
    privateKey: EncryptedPrivateKey,
    password: string,
  ): Promise<SigningKeyPair> {
    let publicKey = this.adminPublicKeyByPrivateKey.get(privateKey);
    if (!publicKey) {
      try {
        publicKey = await this.derivePublicSigningKey(privateKey, password);
      } catch (error) {
        this.logger.debug(`resolveAdminSigningKeyPair: could not derive public key, assuming root: ${error}`);
        publicKey = this.administrationPublicKey;
      }
      this.adminPublicKeyByPrivateKey.set(privateKey, publicKey);
    }
    if (!signingKeysEqual(publicKey, this.administrationPublicKey)) {
      this.noteLocalSigningKey(publicKey);
    }
    return { publicKey: signingKeysEqual(publicKey, this.administrationPublicKey) ? this.administrationPublicKey : publicKey, privateKey };
  }

  /** Ed25519 public key (SPKI PEM) of an encrypted private signing key. */
  private async derivePublicSigningKey(privateKey: EncryptedPrivateKey, password: string): Promise<string> {
    const subtle = this.cryptoAdapter.getSubtle();
    const pkcs8 = await this.decryptPrivateKey(privateKey, password, "signing");
    const key = await subtle.importKey("pkcs8", pkcs8, { name: "Ed25519" }, true, ["sign"]);
    const jwk = (await subtle.exportKey("jwk", key)) as JsonWebKey;
    if (!jwk.x) throw new Error("Ed25519 JWK export carries no public key");
    const base64 = jwk.x.replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
    const raw = Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
    const spkiPrefix = [0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00];
    const spki = new Uint8Array(spkiPrefix.length + raw.length);
    spki.set(spkiPrefix, 0);
    spki.set(raw, spkiPrefix.length);
    let binary = "";
    for (const byte of spki) binary += String.fromCharCode(byte);
    const body = btoa(binary).match(/.{1,64}/g)!.join("\n");
    return `-----BEGIN PUBLIC KEY-----\n${body}\n-----END PUBLIC KEY-----`;
  }

  /**
   * Get the administration encryption public key for this tenant.
   * Used for encrypting sensitive data in the directory that only admins can decrypt
   * (e.g., usernames in access control documents).
   * 
   * @return The administration encryption public key (RSA-OAEP, PEM format)
   */
  getAdministrationEncryptionPublicKey(): string {
    return this.administrationEncryptionPublicKey;
  }

  /**
   * Import an AES-GCM key for `usage`, memoized on the raw key bytes. See
   * {@link importedAesKeyCache}. On overflow the cache is simply cleared —
   * refilling it costs one import per active key, which is negligible.
   */
  private async importAesKeyCached(
    symmetricKey: Uint8Array,
    usage: "encrypt" | "decrypt",
  ): Promise<CryptoKey> {
    let cacheKey = usage + ":";
    if (symmetricKey.length !== 32) {
      throw new Error(`AES-256 key must be 32 bytes, got ${symmetricKey.length}`);
    }
    for (let i = 0; i < symmetricKey.length; i++) {
      cacheKey += symmetricKey[i].toString(16).padStart(2, "0");
    }
    const cached = this.importedAesKeyCache.get(cacheKey);
    if (cached) {
      return cached;
    }
    const subtle = this.cryptoAdapter.getSubtle();
    const keyArray = symmetricKey.slice();
    const cryptoKey = await subtle.importKey(
      "raw",
      keyArray,
      { name: "AES-GCM" },
      false, // not extractable
      [usage]
    );
    if (this.importedAesKeyCache.size >= BaseMindooTenant.MAX_IMPORTED_KEY_CACHE_ENTRIES) {
      this.importedAesKeyCache.clear();
    }
    this.importedAesKeyCache.set(cacheKey, cryptoKey);
    return cryptoKey;
  }

  async encryptPayload(payload: Uint8Array, decryptionKeyId: string): Promise<Uint8Array> {
    // The per-step debug logs below are on the hot write path (one call per
    // store entry); skip building the interpolated strings when debug is off.
    const debugEnabled = this.logger.isLevelEnabled(LogLevel.DEBUG);
    if (debugEnabled) {
      this.logger.debug(`Encrypting payload with key: ${decryptionKeyId}`);
      this.logger.debug(`Payload size: ${payload.length} bytes`);
    }

    // Get the symmetric key for this key ID
    let symmetricKey: Uint8Array;
    try {
      if (isSealedKeyId(decryptionKeyId)) {
        const generations = this.sealedGenerations.get(decryptionKeyId);
        if (!generations?.length) {
          throw new SymmetricKeyNotFoundError(decryptionKeyId);
        }
        symmetricKey = generations[0];
      } else if (decryptionKeyId === "default") {
        // Use cached tenant encryption key if available
        if (this.decryptedTenantKeyCache) {
          symmetricKey = this.decryptedTenantKeyCache;
          if (debugEnabled) this.logger.debug(`Using cached tenant key, length: ${symmetricKey.length} bytes`);
        } else {
          if (debugEnabled) this.logger.debug(`Resolving tenant encryption key from KeyBag`);
          const tenantKey = await this.keyBag.get("doc", this.tenantId, DEFAULT_TENANT_KEY_ID);
          if (!tenantKey) {
            throw new SymmetricKeyNotFoundError(`doc:${this.tenantId}:${DEFAULT_TENANT_KEY_ID}`);
          }
          symmetricKey = tenantKey;
          this.decryptedTenantKeyCache = symmetricKey;
          if (debugEnabled) this.logger.debug(`Loaded tenant key from KeyBag, length: ${symmetricKey.length} bytes`);
        }
      } else {
        if (debugEnabled) this.logger.debug(`Getting named key from KeyBag: ${decryptionKeyId}`);
        // Get the decrypted key from KeyBag
        const decryptedKey = await this.keyBag.get("doc", this.tenantId, decryptionKeyId);
        if (!decryptedKey) {
          throw new SymmetricKeyNotFoundError(decryptionKeyId);
        }
        symmetricKey = decryptedKey;
        if (debugEnabled) this.logger.debug(`Got named key, length: ${symmetricKey.length} bytes`);
      }
    } catch (error) {
      this.logger.error(`Error getting symmetric key:`, error);
      throw error;
    }

    const subtle = this.cryptoAdapter.getSubtle();
    // Bind getRandomValues to maintain 'this' context
    const randomValues = this.cryptoAdapter.getRandomValues.bind(this.cryptoAdapter);

    // Import the symmetric key (memoized; see importAesKeyCached)
    let cryptoKey: CryptoKey;
    try {
      cryptoKey = await this.importAesKeyCached(symmetricKey, "encrypt");
    } catch (error) {
      this.logger.error(`Error importing key:`, error);
      this.logger.error(`Key length: ${symmetricKey.length}, expected: 32 bytes for AES-256`);
      throw error;
    }

    // Generate IV (12 bytes for AES-GCM)
    let iv: Uint8Array;
    try {
      const ivArray = new Uint8Array(12);
      randomValues(ivArray);
      iv = new Uint8Array(ivArray.buffer, ivArray.byteOffset, ivArray.byteLength);
    } catch (error) {
      this.logger.error(`Error generating IV:`, error);
      throw error;
    }

    // Encrypt the payload
    let encrypted: ArrayBuffer;
    try {
      // Create a new Uint8Array to ensure we have a proper ArrayBuffer
      const payloadArray = new Uint8Array(payload);
      encrypted = await subtle.encrypt(
        {
          name: "AES-GCM",
          iv: iv as BufferSource,
          tagLength: 128, // 128-bit authentication tag
        },
        cryptoKey,
        payloadArray
      );
    } catch (error) {
      this.logger.error(`Error encrypting payload:`, error);
      this.logger.error(`Error details:`, {
        errorName: error instanceof Error ? error.name : typeof error,
        errorMessage: error instanceof Error ? error.message : String(error),
        payloadLength: payload.length,
        keyLength: symmetricKey.length,
        ivLength: iv.length,
      });
      throw error;
    }

    // Combine IV and encrypted data
    // Format: IV (12 bytes) + encrypted data (includes authentication tag)
    const encryptedArray = new Uint8Array(encrypted);
    const result = new Uint8Array(12 + encryptedArray.length);
    result.set(iv, 0);
    result.set(encryptedArray, 12);

    if (debugEnabled) this.logger.debug(`Encrypted payload (${payload.length} -> ${result.length} bytes)`);
    return result;
  }

  async decryptPayload(encryptedPayload: Uint8Array, decryptionKeyId: string): Promise<Uint8Array> {
    // Hot read path (one call per store entry): skip interpolations when off.
    const debugEnabled = this.logger.isLevelEnabled(LogLevel.DEBUG);
    if (debugEnabled) this.logger.debug(`Decrypting payload with key: ${decryptionKeyId}`);

    if (encryptedPayload.length < 12) {
      throw new Error("Encrypted payload too short (missing IV)");
    }

    // Extract IV (first 12 bytes) and encrypted data (rest)
    const iv = encryptedPayload.slice(0, 12);
    const encryptedData = encryptedPayload.slice(12);

    // Gather ALL stored versions of the key (newest first). Key rotation keeps
    // several versions under one keyId, and a payload may have been encrypted
    // under any of them, so we must try each — not just the newest. The newest
    // version is overwhelmingly the common case, so it is tried first.
    const candidates = await this.getDecryptionKeyCandidates(decryptionKeyId);
    if (candidates.length === 0) {
      throw new SymmetricKeyNotFoundError(
        decryptionKeyId === "default" ? `doc:${this.tenantId}:${DEFAULT_TENANT_KEY_ID}` : decryptionKeyId,
      );
    }

    const subtle = this.cryptoAdapter.getSubtle();
    let lastError: unknown = undefined;
    for (const symmetricKey of candidates) {
      try {
        const cryptoKey = await this.importAesKeyCached(symmetricKey, "decrypt");
        const decrypted = await subtle.decrypt(
          {
            name: "AES-GCM",
            iv: iv as BufferSource,
            tagLength: 128, // 128-bit authentication tag
          },
          cryptoKey,
          encryptedData as BufferSource,
        );
        if (debugEnabled) {
          this.logger.debug(`Decrypted payload (${encryptedPayload.length} -> ${decrypted.byteLength} bytes)`);
        }
        return new Uint8Array(decrypted);
      } catch (error) {
        // AES-GCM authentication failure means this version was not the one used
        // to encrypt; fall through and try the next version.
        lastError = error;
      }
    }
    this.logger.debug(`Decrypt failed against all ${candidates.length} version(s) of key "${decryptionKeyId}"`);
    throw lastError instanceof Error
      ? new SymmetricKeyNotFoundError(decryptionKeyId)
      : new SymmetricKeyNotFoundError(decryptionKeyId);
  }

  /**
   * Return every stored version of the symmetric key for `decryptionKeyId`,
   * newest first, mapping the `"default"` alias to the tenant default key id.
   * Used by the decryption paths to support key rotation (a payload may have
   * been encrypted under an older version than the current newest one).
   *
   * As a side effect, refreshes {@link decryptedTenantKeyCache} to the newest
   * tenant-default version so encryption keeps using the latest key.
   */
  /**
   * Every stored version of a document key, newest first (see decryptPayload),
   * for a materialization worker that decrypts on its own. Empty when the key
   * is not here.
   */
  async getDecryptionKeyVersions(decryptionKeyId: string): Promise<Uint8Array[]> {
    return this.getDecryptionKeyCandidates(decryptionKeyId);
  }

  private materializationPool: MaterializationPool | null = null;

  /**
   * Worker threads for bulk passes of this tenant's databases (the summary
   * build after a sync or a cold start): documents of such a pass are
   * verified, decrypted, loaded and extracted there. `null` (the default)
   * keeps everything in this thread.
   */
  setMaterializationPool(pool: MaterializationPool | null): void {
    this.materializationPool = pool;
  }

  getMaterializationPool(): MaterializationPool | null {
    return this.materializationPool;
  }

  private async getDecryptionKeyCandidates(decryptionKeyId: string): Promise<Uint8Array[]> {
    if (isSealedKeyId(decryptionKeyId)) {
      const generations = this.sealedGenerations.get(decryptionKeyId) ?? [];
      const forks = this.sealedForkKeys.get(decryptionKeyId);
      if (!forks?.size || generations.length === 0) return generations;
      return [...generations, ...[...forks.values()].flat().map((item) => item.key)];
    }
    const id = decryptionKeyId === "default" ? DEFAULT_TENANT_KEY_ID : decryptionKeyId;
    const versions = await this.keyBag.getAllKeys("doc", this.tenantId, id);
    if (decryptionKeyId === "default" && versions.length > 0) {
      this.decryptedTenantKeyCache = versions[0];
    }
    return versions;
  }

  async signPayload(payload: Uint8Array): Promise<Uint8Array> {
    this.logger.debug(`Signing payload`);

    // Get the current user's signing private key (decrypted)
    const signingKey = await this.getDecryptedSigningKey();

    const subtle = this.cryptoAdapter.getSubtle();

    // Sign the payload
    const signature = await subtle.sign(
      {
        name: "Ed25519",
      },
      signingKey,
      payload.slice(),
    );

    this.logger.debug(`Signed payload (signature: ${signature.byteLength} bytes)`);
    return new Uint8Array(signature);
  }

  /**
   * Sign an application-supplied statement under a fixed, allowlisted domain.
   *
   * This is the only path by which an app may have the user's identity key sign
   * bytes it chose. The domain prefix (see `crypto/DomainStatement.ts`) keeps
   * those bytes out of the store-entry and auth-challenge input spaces, so a
   * signature obtained here can never be replayed as either.
   *
   * @param domain     One of {@link SIGNING_DOMAINS}.
   * @param statement  Canonical statement bytes (JCS-canonical JSON for seals).
   * @returns The Ed25519 signature over `utf8(domain) || 0x00 || statement`.
   */
  async signDomainStatement(domain: string, statement: Uint8Array): Promise<Uint8Array> {
    const bytes = buildDomainStatementBytes(domain, statement);
    this.logger.debug(`Signing ${statement.byteLength}-byte statement under domain "${domain}"`);
    return this.signPayload(bytes);
  }

  async createFetchKey(options?: CreateFetchKeyOptions): Promise<FetchKey> {
    return createFetchKey(
      this.cryptoAdapter,
      {
        tenantId: this.tenantId,
        signingPublicKey: this.currentUser.userSigningKeyPair.publicKey as string,
        signingKey: await this.getDecryptedSigningKey(),
      },
      options,
    );
  }

  /**
   * Verify a domain-separated statement signature against a specific public key.
   *
   * Unlike {@link verifySignature} this does not consult the directory: the
   * caller is checking a claim about a named key (possibly a former member's,
   * or one from another tenant in an evidence bundle), and whether that key is
   * currently trusted is a separate question with a separate answer.
   */
  async verifyDomainStatement(
    domain: string,
    statement: Uint8Array,
    signature: Uint8Array,
    publicKeyPem: string,
  ): Promise<boolean> {
    const bytes = buildDomainStatementBytes(domain, statement);
    const subtle = this.cryptoAdapter.getSubtle();
    try {
      const key = await importEd25519PublicKeyFromPem(publicKeyPem, subtle);
      return await subtle.verify(
        { name: "Ed25519" },
        key,
        signature.buffer as ArrayBuffer,
        bytes.buffer as ArrayBuffer,
      );
    } catch (error) {
      this.logger.warn(`Domain statement verification failed: ${String(error)}`);
      return false;
    }
  }

  async signPayloadWithKey(
    payload: Uint8Array,
    signingKeyPair: SigningKeyPair,
    password: string
  ): Promise<Uint8Array> {
    this.logger.debug(`Signing payload with provided key`);

    const subtle = this.cryptoAdapter.getSubtle();

    // Decrypt the provided signing private key
    const decryptedKeyBuffer = await this.decryptPrivateKey(
      signingKeyPair.privateKey,
      password,
      "signing"
    );

    // Import the decrypted key as an Ed25519 private key
    const signingKey = await subtle.importKey(
      "pkcs8",
      decryptedKeyBuffer,
      {
        name: "Ed25519",
      },
      false, // not extractable
      ["sign"]
    );

    // Sign the payload
    const signatureBuffer = await subtle.sign(
      {
        name: "Ed25519",
      },
      signingKey,
      payload.buffer as ArrayBuffer
    );
    const signature = new Uint8Array(signatureBuffer);

    // Prove the decrypted private key belongs to the claimed public key.
    // Directory helpers historically paired `getAdministrationPublicKey()` with
    // whatever private key the UI passed; admin-only then compared only the
    // claimed PEM and accepted the write into local memory. Verifying here
    // closes that gap before any store entry is attributed to that public key.
    const verifyKey = await this.importVerifyKeyCached(signingKeyPair.publicKey);
    const matches = await subtle.verify(
      { name: "Ed25519" },
      verifyKey,
      signature.buffer as ArrayBuffer,
      payload.buffer as ArrayBuffer,
    );
    if (!matches) {
      throw new Error(
        "Signing key pair mismatch: the decrypted private key does not correspond to the claimed public key. "
          + "For admin-only databases this usually means a non-admin identity was used as the tenant admin.",
      );
    }

    this.logger.debug(`Signed payload with provided key (signature: ${signature.byteLength} bytes)`);
    return signature;
  }

  async verifySignature(payload: Uint8Array, signature: Uint8Array, publicKey: string): Promise<boolean> {
    this.logger.debug(`Verifying signature`);

    const directory = await this.openDirectory();
    const isTrusted = await directory.validatePublicSigningKey(publicKey);
    if (!isTrusted) {
      this.logger.warn(`Public key not trusted: ${publicKey}`);
      return false;
    }

    const subtle = this.cryptoAdapter.getSubtle();

    // Import the public key from SPKI format (memoized per PEM string)
    const cryptoKey = await this.importVerifyKeyCached(publicKey);

    // Verify the signature
    const isValid = await subtle.verify(
      {
        name: "Ed25519",
      },
      cryptoKey,
      signature.buffer as ArrayBuffer,
      payload.buffer as ArrayBuffer
    );

    // Debug (not info): this runs once per verified entry on the read path.
    if (this.logger.isLevelEnabled(LogLevel.DEBUG)) {
      this.logger.debug(`Signature verification result: ${isValid}`);
    }
    return isValid;
  }

  /**
   * Import an Ed25519 verify key from its PEM SPKI form, memoized per PEM
   * string. See {@link importedVerifyKeyCache}.
   */
  private async importVerifyKeyCached(publicKeyPem: string): Promise<CryptoKey> {
    const cached = this.importedVerifyKeyCache.get(publicKeyPem);
    if (cached) {
      return cached;
    }
    const subtle = this.cryptoAdapter.getSubtle();
    const cryptoKey = await subtle.importKey(
      "spki",
      this.pemToArrayBuffer(publicKeyPem),
      {
        name: "Ed25519",
      },
      false, // not extractable
      ["verify"]
    );
    if (this.importedVerifyKeyCache.size >= BaseMindooTenant.MAX_IMPORTED_KEY_CACHE_ENTRIES) {
      this.importedVerifyKeyCache.clear();
    }
    this.importedVerifyKeyCache.set(publicKeyPem, cryptoKey);
    return cryptoKey;
  }

  /** Server keys allowed to sign `jr_` documents, cached briefly (docs/invitations.md). */
  private joinRequestServerKeys: { loadedAt: number; keys: Set<string> } | null = null;

  /**
   * Whether `publicKey` may sign join-request documents in `joinrequests`
   * (docs/invitations.md): a trusted witness of the tenant, or the server an
   * admin named in an invitation (`serverSigningPublicKey` of an `invite_`
   * document in `directory`). Never consulted for any other database.
   */
  async isJoinRequestServerKey(publicKey: string): Promise<boolean> {
    const normalized = publicKey.replace(/\s+/g, "");
    const now = Date.now();
    const lookup = async (): Promise<Set<string>> => {
      const keys = new Set<string>();
      const directory = await this.openDirectory();
      try {
        if (typeof directory.getTrustedWitnessKeysAt === "function") {
          for (const key of await directory.getTrustedWitnessKeysAt(Number.MAX_SAFE_INTEGER)) {
            keys.add(key.replace(/\s+/g, ""));
          }
        }
      } catch (error) {
        this.logger.debug(`isJoinRequestServerKey: witness lookup failed: ${error}`);
      }
      try {
        const directoryDb = await this.openDB(DIRECTORY_DB_ID, { adminOnlyDb: true });
        for (const docId of await directoryDb.getAllDocumentIds()) {
          if (!docId.startsWith(INVITATION_DOC_ID_PREFIX)) continue;
          const doc = await directoryDb.getDocument(docId).catch(() => null);
          const key = doc?.getData()?.serverSigningPublicKey;
          if (typeof key === "string" && key) keys.add(key.replace(/\s+/g, ""));
        }
      } catch (error) {
        this.logger.debug(`isJoinRequestServerKey: invitation lookup failed: ${error}`);
      }
      return keys;
    };
    if (!this.joinRequestServerKeys || now - this.joinRequestServerKeys.loadedAt > 30_000) {
      this.joinRequestServerKeys = { loadedAt: now, keys: await lookup() };
    }
    if (this.joinRequestServerKeys.keys.has(normalized)) return true;
    // A just-synced invitation: refresh once, at most every few seconds.
    if (now - this.joinRequestServerKeys.loadedAt > 3_000) {
      this.joinRequestServerKeys = { loadedAt: now, keys: await lookup() };
      return this.joinRequestServerKeys.keys.has(normalized);
    }
    return false;
  }

  /**
   * A device certificate counts until the person withdraws it
   * (docs/userkeys.md §9.6), and what the device signed while it was certified
   * stays valid: a used rescue device certifies the recovered device and wraps
   * the User-Key to it, and is withdrawn right after. Judged at the entry's
   * witness time, and only with a valid receipt of a witness trusted then, so a
   * withdrawn device cannot backdate new entries.
   *
   * In User-Key documents this also holds for a device the admin has revoked
   * since (docs/userkeys.md §9.3): a replica set up later could not read the
   * person's key otherwise. The same goes for documents sealed to the person
   * (`wks_`): an administrator key in parts must outlive the device that
   * shared it (docs/userkeys.md §13.5). And for rescue devices (`rcv_`,
   * `rpp_`) and certificates (`dcert_`): they still count after the device
   * that made them was removed, so the person has to see them to withdraw them.
   */
  private async wasTrustedWhenWitnessed(
    directory: MindooTenantDirectory,
    entry: StoreEntryMetadata,
    dbId: string,
  ): Promise<boolean> {
    if (entry.receivedAt === undefined || !entry.receivedByPublicKey) return false;
    if (
      typeof directory.resolveSignerToGrant !== "function" ||
      typeof directory.getTrustedWitnessKeysAt !== "function"
    ) {
      return false;
    }
    try {
      const resolved = await directory.resolveSignerToGrant(entry.createdByPublicKey, entry.receivedAt);
      const outlivesDevice =
        dbId === USER_DIRECTORY_DB_ID &&
        OUTLIVE_THEIR_DEVICE.some((prefix) => entry.docId.startsWith(prefix));
      if (!resolved || (resolved.via !== "certificate" && !outlivesDevice)) return false;
      const receipt = await new Ed25519WitnessProvider({ subtle: this.cryptoAdapter.getSubtle() })
        .createVerifier()
        .validate(entry, {
          dbid: dbId,
          trustedWitnessKeys: await directory.getTrustedWitnessKeysAt(entry.receivedAt),
          nowMs: semanticNow(),
        });
      return receipt.ok;
    } catch (error) {
      this.logger.debug(`wasTrustedWhenWitnessed: ${error}`);
      return false;
    }
  }

  /**
   * Whether `entry` was signed by a key that was an admin at its witness time.
   * That time counts only with a valid receipt of a witness trusted then:
   * otherwise a former admin could name a time inside the old window. Such an
   * entry is judged now, like one without a receipt.
   */
  private async isAdminEntry(entry: StoreEntryMetadata, dbId?: string): Promise<boolean> {
    const signer = entry.createdByPublicKey;
    const isAdminNow = await this.isAdminSigningKeyAt(signer, semanticNow());
    if (entry.receivedAt === undefined) return isAdminNow;
    const wasAdmin = await this.isAdminSigningKeyAt(signer, entry.receivedAt);
    if (wasAdmin === isAdminNow) return isAdminNow;
    // The resolver reads the store directly, so this never waits for a
    // directory load that may be verifying this very entry.
    const witness = entry.receivedByPublicKey;
    if (!dbId || !witness || !(await this.directoryAdminResolver?.isTrustedWitnessAt(witness, entry.receivedAt))) {
      return isAdminNow;
    }
    const receipt = await new Ed25519WitnessProvider({ subtle: this.cryptoAdapter.getSubtle() })
      .createVerifier()
      .validate(entry, { dbid: dbId, trustedWitnessKeys: new Set([witness]), nowMs: semanticNow() });
    return receipt.ok ? wasAdmin : isAdminNow;
  }

  async verifyEntrySignature(
    entry: StoreEntryMetadata,
    encryptedData: Uint8Array,
    options?: { dbId?: string },
  ): Promise<boolean> {
    // The author key must be trusted by the tenant directory.
    const directory = await this.openDirectory();
    // A delegated admin key (docs/accesscontrol.md §6.13) holds no grant. It is
    // trusted for what it signed while it was an admin (judged at the witness
    // time, or now for an un-witnessed entry), also after its window ended.
    // Checked first for keys the trust cache does not know as grant keys: the
    // store-level check never waits for the directory cache pass that may be
    // verifying this very entry.
    const peek = (directory as { peekTrustedKey?: (key: string) => boolean | undefined }).peekTrustedKey;
    let isTrusted =
      signingKeysEqual(entry.createdByPublicKey, this.administrationPublicKey) ||
      (typeof peek === "function" &&
        peek.call(directory, entry.createdByPublicKey) !== true &&
        (await this.isAdminEntry(entry, options?.dbId)));
    if (!isTrusted) {
      isTrusted = await directory.validatePublicSigningKey(entry.createdByPublicKey);
    }
    if (!isTrusted && options?.dbId) {
      isTrusted = await this.wasTrustedWhenWitnessed(directory, entry, options.dbId);
    }
    if (!isTrusted && options?.dbId === JOIN_REQUESTS_DB_ID) {
      isTrusted = await this.isJoinRequestServerKey(entry.createdByPublicKey);
    }
    // A delivery by a guest ticket (docs/accesscontrol.md §6.14): only the
    // ticket's sealed creates and attachment chunks in its mailbox count.
    if (!isTrusted && options?.dbId) {
      const guest = directory as { isGuestTicketEntry?: (e: StoreEntryMetadata, dbId: string) => Promise<boolean> };
      if (typeof guest.isGuestTicketEntry === "function") {
        isTrusted = await guest.isGuestTicketEntry(entry, options.dbId).catch(() => false);
      }
    }
    if (!isTrusted) {
      this.logger.warn(`Public key not trusted: ${entry.createdByPublicKey}`);
      return false;
    }

    const subtle = this.cryptoAdapter.getSubtle();

    // Integrity: the served bytes must hash to the signed/hashed contentHash so
    // a relay cannot substitute payload bytes that disagree with the metadata
    // (audit finding #5).
    const actualHash = await computeContentHash(encryptedData, subtle);
    if (actualHash !== entry.contentHash) {
      this.logger.warn(
        `Content hash mismatch for entry ${entry.id} (expected ${entry.contentHash.substring(0, 16)}..., got ${actualHash.substring(0, 16)}...)`,
      );
      return false;
    }

    // Storage-format floor (requireMetadataSignatureSince): if the tenant
    // requires the v2 metadata-binding signature for entries at/after a
    // trusted-time cutoff, disable the legacy fallback for this entry. The
    // cutoff is compared against the entry's trusted time so genuine older
    // history still verifies via the legacy signature.
    const requireMetadataSignature = await this.requiresMetadataSignature(directory, entry);

    // Version-aware author signature: prefer the metadata-binding signature,
    // fall back to the legacy ciphertext-only signature for v1/legacy entries
    // (unless the floor above forbids the fallback for this entry). The
    // author's verify key is imported once per PEM and cached — this runs for
    // every entry a document replays.
    const authorKey = await this.importVerifyKeyCached(entry.createdByPublicKey);
    const isValid = await verifyEntrySignatureWithImportedKey(
      entry,
      encryptedData,
      authorKey,
      subtle,
      { requireMetadataSignature },
    );
    if (this.logger.isLevelEnabled(LogLevel.DEBUG)) {
      this.logger.debug(`Entry signature verification result: ${isValid}`);
    }
    return isValid;
  }

  /**
   * Whether the storage-format floor (`requireMetadataSignatureSince`) requires
   * `entry` to carry the v2 metadata-binding signature, based on the entry's
   * trusted time. Returns false when no floor is configured, when the directory
   * implementation predates the policy, or on any resolution error (fail-open
   * here is safe: the legacy signature is still cryptographically verified — the
   * floor only refuses the *weaker* fallback for new entries).
   */
  private async requiresMetadataSignature(
    directory: MindooTenantDirectory,
    entry: StoreEntryMetadata,
  ): Promise<boolean> {
    if (entry.metadataSignature) {
      return false; // already v2 — the floor is irrelevant
    }
    if (typeof directory.getRequireMetadataSignatureSince !== "function") {
      return false;
    }
    try {
      const cutoff = await directory.getRequireMetadataSignatureSince();
      if (cutoff === undefined) {
        return false;
      }
      return entryTrustedTime(entry, semanticNow()) >= cutoff;
    } catch (error) {
      this.logger.warn(`Failed to resolve metadata-signature floor: ${String(error)}`);
      return false;
    }
  }

  async getCurrentUserId(): Promise<PublicUserId> {
    // Convert PrivateUserId to PublicUserId
    return {
      username: this.currentUser.username,
      userSigningPublicKey: this.currentUser.userSigningKeyPair.publicKey,
      userEncryptionPublicKey: this.currentUser.userEncryptionKeyPair.publicKey,
    };
  }

  /**
   * Get the additional trusted signing keys map, if configured.
   * Used by BaseMindooTenantDirectory to check keys before the directory DB.
   */
  getAdditionalTrustedKeys(): ReadonlyMap<string, boolean> | undefined {
    return this.additionalTrustedKeys;
  }

  async openDirectory(): Promise<MindooTenantDirectory> {
    if (!this.directoryCache) {
      const directoryLogger = this.logger.createChild("Directory");
      this.directoryCache = new BaseMindooTenantDirectory(this, directoryLogger);
    }
    return this.directoryCache;
  }

  /**
   * Check whether an admin has requested a remote wipe of THIS device and, if
   * so, delete the entire local tenant (docs/accesscontrol.md §6.5).
   *
   * The directive lives in the current user's admin-signed `grantaccess`
   * document as `wipeRequestedForSigningKeys`. Because the directory database is
   * admin-only, any grant document that materializes there is already verified
   * as admin-signed — so finding this device's signing key in that list is a
   * genuine, admin-issued directive (the server, which may be hostile, cannot
   * forge it). Sync the directory before calling this so the latest directive is
   * visible.
   *
   * @returns true if a wipe was applied (the tenant is now gone locally), false
   *   if this device is not targeted.
   */
  /**
   * Whether the admin revoked this device (docs/accesscontrol.md §6.5): its
   * signing key is kept on one of the person's grants as a revoked pair, or is
   * the target of a remote wipe. Returns null for a device that was never
   * granted, so callers can tell the two apart.
   */
  private async findRevocationOfCurrentDevice(
    username: string,
  ): Promise<{ wipeRequested: boolean } | null> {
    const directory = await this.openDirectory();
    const finder = directory as unknown as {
      findGrantAccessDocuments?: (username: string) => Promise<Array<{ getData(): Record<string, unknown> }>>;
    };
    if (typeof finder.findGrantAccessDocuments !== "function") {
      return null;
    }
    const normalize = (key: string) => key.replace(/\s+/g, "");
    const myKey = normalize(this.currentUser.userSigningKeyPair.publicKey);
    let revoked = false;
    let wipeRequested = false;
    for (const grant of await finder.findGrantAccessDocuments(username)) {
      const data = grant.getData();
      if (extractRevokedKeyPairs(data).some((pair) => normalize(pair.signingPublicKey) === myKey)) {
        revoked = true;
      }
      if (extractWipeRequestedSigningKeys(data).some((key) => normalize(key) === myKey)) {
        wipeRequested = true;
      }
    }
    return revoked || wipeRequested ? { wipeRequested } : null;
  }

  async checkAndApplyRemoteWipe(): Promise<boolean> {
    const directory = await this.openDirectory();
    const myKey = this.currentUser.userSigningKeyPair.publicKey;

    const finder = directory as unknown as {
      findGrantAccessDocuments?: (username: string) => Promise<Array<{ getData(): Record<string, unknown> }>>;
    };
    if (typeof finder.findGrantAccessDocuments !== "function") {
      return false;
    }

    const grants = await finder.findGrantAccessDocuments(this.currentUser.username);
    const targeted = grants.some((grant) =>
      extractWipeRequestedSigningKeys(grant.getData()).includes(myKey),
    );
    if (!targeted) {
      return false;
    }

    this.logger.warn(
      `Remote-wipe directive found for this device; deleting local tenant "${this.tenantId}".`,
    );
    await this.wipeLocalTenant();
    return true;
  }

  /**
   * Delete all local data for this tenant from the device (docs/accesscontrol.md
   * §6.5): every local database (the directory database plus all known data
   * databases), this tenant's keys in the (multi-tenant) KeyBag, and all
   * in-memory caches. Other tenants on the same device are untouched.
   *
   * Idempotent and best-effort: once the local tenant is gone there is nothing
   * left to delete. Pass extra database ids for databases that exist locally but
   * have not been opened in this session.
   *
   * @param additionalDbIds Optional extra local database ids to wipe.
   */
  async wipeLocalTenant(additionalDbIds?: string[]): Promise<void> {
    // Every local database belonging to this tenant: the directory plus any
    // opened/known data databases. Wipe is a whole-tenant operation.
    const dbIds = new Set<string>([
      DIRECTORY_DB_ID,
      USER_DIRECTORY_DB_ID,
      ...this.databaseCache.keys(),
      ...(additionalDbIds ?? []),
    ]);

    for (const dbId of dbIds) {
      await this.clearLocalStoresForDb(dbId);
    }

    // Drop in-memory caches and decrypted key material so nothing lingers.
    this.databaseCache.clear();
    this.directoryCache = null;
    this.remoteStoreCache.clear();
    this.decryptedTenantKeyCache = undefined;
    this.decryptedUserSigningKeyCache = undefined;
    this.decryptedUserEncryptionKeyCache = undefined;
    this.disposeCacheManager();

    // Remove this tenant's keys from the multi-tenant KeyBag, leaving other
    // tenants intact.
    try {
      await this.keyBag.deleteTenantKeys(this.tenantId);
    } catch (error) {
      this.logger.warn(`wipeLocalTenant: failed to delete KeyBag keys: ${error}`);
    }
  }

  /** Clear the document and attachment stores for one local database. */
  private async clearLocalStoresForDb(dbId: string): Promise<void> {
    let docStore: ContentAddressedStore | undefined;
    let attachmentStore: ContentAddressedStore | undefined;

    const opened = this.databaseCache.get(dbId);
    if (opened) {
      docStore = opened.getStore();
      attachmentStore = opened.getAttachmentStore();
    } else {
      try {
        const created = this.storeFactory.createStore(dbId);
        docStore = created.docStore;
        attachmentStore = created.attachmentStore;
      } catch (error) {
        this.logger.warn(`wipeLocalTenant: could not open stores for db "${dbId}": ${error}`);
        return;
      }
    }

    for (const store of [docStore, attachmentStore]) {
      if (store && typeof store.clearAllLocalData === "function") {
        try {
          await store.clearAllLocalData();
        } catch (error) {
          this.logger.warn(`wipeLocalTenant: clearAllLocalData failed for db "${dbId}": ${error}`);
        }
      }
    }
  }

  private async assertCurrentUserCanOpenDB(id: string): Promise<void> {
    if (id === DIRECTORY_DB_ID || id === USER_DIRECTORY_DB_ID) {
      return;
    }

    const currentUser = await this.getCurrentUserId();
    if (await this.isAdminSigningKeyAt(currentUser.userSigningPublicKey, semanticNow())) {
      return;
    }
    // The server's own tenant instance stores join requests (docs/invitations.md).
    if (id === JOIN_REQUESTS_DB_ID && (await this.isJoinRequestServerKey(currentUser.userSigningPublicKey))) {
      return;
    }

    const directory = await this.openDirectory();
    // Multi-device grants (§6.5) list several signing/encryption pairs. Matching
    // only the primary pair from getUserPublicKeys() rejects every later device.
    let hasMatchingGrant = false;
    if (typeof directory.getUserKeyPairs === "function") {
      const pairs = await directory.getUserKeyPairs(currentUser.username);
      hasMatchingGrant = pairs.some(
        (pair) =>
          pair.signingPublicKey === currentUser.userSigningPublicKey &&
          pair.encryptionPublicKey === currentUser.userEncryptionPublicKey,
      );
    } else {
      const registeredUser = await directory.getUserPublicKeys(currentUser.username);
      hasMatchingGrant =
        registeredUser?.signingPublicKey === currentUser.userSigningPublicKey &&
        registeredUser?.encryptionPublicKey === currentUser.userEncryptionPublicKey;
    }
    // A device its person certified (docs/userkeys.md §9.6).
    if (!hasMatchingGrant && typeof directory.resolveSignerToGrant === "function") {
      hasMatchingGrant = !!(await directory.resolveSignerToGrant(
        currentUser.userSigningPublicKey,
        Number.MAX_SAFE_INTEGER,
      ));
    }

    if (!hasMatchingGrant) {
      // A revoked device (its key kept on the grant as a revoked pair, or
      // targeted for remote wipe) is told so, not asked to request access.
      const revoked = await this.findRevocationOfCurrentDevice(currentUser.username);
      if (revoked) {
        this.logger.warn(
          `Denied database open for revoked device of ${currentUser.username} on database ${id}`,
        );
        throw new DeviceAccessRevokedError(currentUser.username, revoked.wipeRequested);
      }
      this.logger.warn(
        `Denied database open for ungranted user ${currentUser.username} on database ${id}`,
      );
      throw new Error(
        `User "${currentUser.username}" does not have tenant access yet; the tenant admin must grant access first.`,
      );
    }

    // Directory-restricted database policy: when the tenant's default policy
    // restricts which databases may be opened, a granted (non-admin) user may
    // only open a listed database. "directory" is already short-circuited above
    // and the admin returned earlier, so this never blocks the policy read
    // itself (which opens "directory").
    if (typeof directory.isDatabaseAllowed === "function") {
      const allowed = await directory.isDatabaseAllowed(id);
      if (!allowed) {
        this.logger.warn(
          `Denied database open for ${currentUser.username}: database "${id}" is not in the tenant's allowed database list`,
        );
        throw new Error(
          `Database "${id}" is not in the tenant's allowed database list.`,
        );
      }
    }

    // Database read gate (doc_read, §6.6): when the tenant policy denies read
    // access to this database for the current user (and no doc_read allow rule
    // grants it), refuse to open it. Because read is the coarse gate in front
    // of every sync operation, this also prevents creating data in a database
    // the user cannot read. "directory" and the admin are exempt (handled in
    // canReadDatabase).
    if (typeof directory.canReadDatabase === "function") {
      const canRead = await directory.canReadDatabase(id);
      // Deposit right (doc_deposit, §6.10): the database opens so the user can
      // create sealed documents and push them; the server refuses every read.
      if (!canRead && typeof directory.canDepositDatabase === "function" && (await directory.canDepositDatabase(id))) {
        this.logger.info(`Opening database "${id}" for deposit only (no read access)`);
        return;
      }
      if (!canRead) {
        this.logger.warn(
          `Denied database open for ${currentUser.username}: no read access to database "${id}"`,
        );
        throw new Error(
          `User "${currentUser.username}" does not have read access to database "${id}".`,
        );
      }
    }
  }

  async openDB(id: string, options?: OpenDBOptions): Promise<MindooDB> {
    const validDbId = validateDatabaseId(id, "dbId");

    // Enforce admin-only mode for directory database - this is a security invariant
    // The directory database must only accept entries signed by the admin key
    const effectiveOptions: OpenDBOptions = validDbId === DIRECTORY_DB_ID
      ? { ...options, adminOnlyDb: true }
      : options ?? {};
    const normalizedTimeTravelDate = this.normalizeTimeTravelDate(effectiveOptions.timeTravelDate);
    const timeBasis = BaseMindooTenant.normalizeTimeBasis(effectiveOptions.timeBasis);
    if (timeBasis === "trusted" && normalizedTimeTravelDate != null && effectiveOptions.persistTimeTravelCache === true) {
      throw new Error('persistTimeTravelCache is only available with timeBasis "author"');
    }
    const ephemeral = effectiveOptions.ephemeral === true;
    if (ephemeral && (normalizedTimeTravelDate != null || validDbId === DIRECTORY_DB_ID)) {
      throw new Error("ephemeral opens are not available for time travel or the directory");
    }
    const draftId = effectiveOptions.draftId;
    if (draftId !== undefined) {
      if (ephemeral || normalizedTimeTravelDate != null) {
        throw new Error("A draft opens the live state of a database, not an ephemeral or time-travel one");
      }
      if (validDbId === DIRECTORY_DB_ID || validDbId === USER_DIRECTORY_DB_ID || effectiveOptions.adminOnlyDb) {
        throw new DraftNotAllowedError(`Opening the database "${validDbId}"`);
      }
    }
    // An ephemeral instance never shares the live one: it has its own
    // (in-memory) stores and is closed on its own (closeDB with ephemeral).
    const databaseCacheKey = draftId !== undefined
      ? BaseMindooTenant.draftCacheKey(validDbId, draftId)
      : ephemeral
        ? BaseMindooTenant.ephemeralCacheKey(validDbId)
        : normalizedTimeTravelDate == null
          ? validDbId
          : BaseMindooTenant.timeTravelCacheKey(validDbId, normalizedTimeTravelDate, timeBasis);

    await this.assertCurrentUserCanOpenDB(validDbId);

    const cached = this.databaseCache.get(databaseCacheKey);
    if (cached) {
      if (validDbId === DIRECTORY_DB_ID && !cached.isAdminOnlyDb()) {
        throw new Error("Directory database was cached without adminOnlyDb - this should never happen");
      }
      if (normalizedTimeTravelDate == null) {
        if (this.keyBagReconcile.isRunning()) {
          // A KeyBag reconcile is executing, and this open may come from inside it
          // (a database's visibility pass that ingests sealed documents opens
          // userdirectory). Waiting would wait for the follow-up run, which starts
          // only after the current one, which waits for this open: a deadlock that
          // stopped every later key import of the session. Queue the follow-up and
          // return; the running pass and the follow-up cover the change.
          this.trackBackgroundTask(
            this.reconcileKeyBagChanges().catch((error) => {
              this.logger.warn(`reconcileKeyBagChanges: ${error}`);
            }),
          );
        } else {
          await this.reconcileKeyBagChanges();
        }
      }
      return cached;
    }

    const inFlight = this.databaseOpenInFlight.get(databaseCacheKey);
    if (inFlight) {
      return inFlight;
    }

    let resolveOpen: (db: MindooDB) => void;
    let rejectOpen: (error: unknown) => void;
    const opening = new Promise<MindooDB>((resolve, reject) => {
      resolveOpen = resolve;
      rejectOpen = reject;
    });
    this.databaseOpenInFlight.set(databaseCacheKey, opening);
    try {
      const db = await this.openDBUncached(
        validDbId,
        databaseCacheKey,
        effectiveOptions,
        normalizedTimeTravelDate,
        timeBasis,
      );
      resolveOpen!(db);
      return db;
    } catch (error) {
      rejectOpen!(error);
      throw error;
    } finally {
      this.databaseOpenInFlight.delete(databaseCacheKey);
    }
  }

  private async openDBUncached(
    validDbId: string,
    databaseCacheKey: string,
    effectiveOptions: OpenDBOptions,
    normalizedTimeTravelDate: number | null,
    timeBasis: TimeBasis = "author",
  ): Promise<MindooDB> {

    // Extract store options and DB-specific options
    const {
      adminOnlyDb,
      draftId,
      timeTravelDate: _timeTravelDate,
      timeBasis: _timeBasis,
      persistTimeTravelCache,
      autoIndexing,
      attachmentConfig,
      documentCacheConfig,
      snapshotConfig,
      performanceCallback,
      ...storeOptions
    } = effectiveOptions;
    
    // Snapshot opens can share an already-open live store instance. This keeps
    // in-memory factories usable while the snapshot DB maintains isolated state.
    const liveDbForSnapshot = normalizedTimeTravelDate == null || storeOptions.ephemeral === true
      ? null
      : this.databaseCache.get(validDbId);
    const draft = draftId !== undefined ? await this.prepareDraftStores(draftId, validDbId) : null;
    const { docStore, attachmentStore } = draft
      ? { docStore: draft.docStore, attachmentStore: draft.attachmentStore }
      : liveDbForSnapshot
        ? {
            docStore: liveDbForSnapshot.getStore(),
            attachmentStore: liveDbForSnapshot.getAttachmentStore(),
          }
        : this.storeFactory.createStore(validDbId, storeOptions);
    
    const dbLogger = this.logger.createChild("BaseMindooDB");
    const db = new BaseMindooDB(
      this, 
      docStore, 
      attachmentStore, 
      attachmentConfig,
      documentCacheConfig,
      snapshotConfig,
      adminOnlyDb ?? false,
      dbLogger,
      performanceCallback,
      normalizedTimeTravelDate,
      normalizedTimeTravelDate == null ? "author" : timeBasis,
    );
    if (draft) {
      db.setDraftContext(draft.context);
    }
    // Live databases always persist through the tenant CacheManager. A
    // time-travel snapshot only does so when the caller opted in via
    // `persistTimeTravelCache` — the snapshot then writes under a
    // cutoff-scoped prefix (see BaseMindooDB.computeCachePrefix) and the
    // caller owns the lifecycle via `purgeTimeTravelCache`.
    // An ephemeral database persists nothing, derived state included.
    const attachCacheManager =
      storeOptions.ephemeral !== true &&
      (normalizedTimeTravelDate == null || persistTimeTravelCache === true);
    if (this.cacheManager && attachCacheManager) {
      db.setCacheManager(this.cacheManager);
    }
    // Must happen before initialize(): the open-time full-text probe and the
    // summary activation triggered by the first sync ingest event both run
    // inside it, so setting the flags afterwards would race them.
    if (autoIndexing === false) {
      db.setSummaryAutoUpdateEnabled(false);
      db.setFulltextAutoUpdateEnabled(false);
    }
    await db.initialize();
    
    // Cache the database for future use
    this.databaseCache.set(databaseCacheKey, db);
    return db;
  }

  /**
   * Whether the time-travel instance of `dbId` at `cutoff` is open already.
   * @internal Used by `asOf` queries to close only the instances they opened.
   */
  hasOpenTimeTravelInstance(dbId: string, cutoff: number, timeBasis: TimeBasis): boolean {
    return this.databaseCache.has(BaseMindooTenant.timeTravelCacheKey(dbId, cutoff, timeBasis));
  }

  private static ephemeralCacheKey(dbId: string): string {
    return `${dbId}::ephemeral`;
  }

  private static draftCacheKey(dbId: string, draftId: string): string {
    return `${dbId}::draft:${draftId}`;
  }

  // ---------------------------------------------------------------------------
  // Drafts (docs/drafts.md)
  // ---------------------------------------------------------------------------

  /** Overlay stores of drafts, by `<draftId>/<dbId>` (one instance each, also for in-memory factories). */
  private readonly draftOverlayStores = new Map<string, CreateStoreResult>();
  /** The drafts of this tenant on this device (loaded on first use), oldest first. */
  private draftInfos: MindooDraftInfo[] | null = null;
  /** One object per draft id, so every caller shares its state. */
  private readonly draftObjects = new Map<string, TenantDraft>();

  /**
   * Store id of a draft's overlay of a database: a valid database id of
   * its own, so every store factory keeps it apart from the live stores.
   */
  static draftOverlayStoreId(draftId: string, dbId: string): string {
    const plain = `draft.${draftId}.${dbId}`;
    if (plain.length <= 64 && /^[a-z0-9][a-z0-9._-]*$/.test(plain)) return plain;
    // FNV-1a over the database id: long or mixed-case ids.
    let h1 = 0x811c9dc5;
    let h2 = 0x01000193;
    for (let i = 0; i < dbId.length; i++) {
      const c = dbId.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ c, 0x5bd1e995) >>> 0;
    }
    return `draft.${draftId}.h${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
  }

  private draftOverlay(draftId: string, dbId: string): CreateStoreResult {
    const key = `${draftId}/${dbId}`;
    let stores = this.draftOverlayStores.get(key);
    if (!stores) {
      stores = this.storeFactory.createStore(BaseMindooTenant.draftOverlayStoreId(draftId, dbId));
      this.draftOverlayStores.set(key, stores);
    }
    return stores;
  }

  /** The layered stores and context of a database opened in a draft. */
  private async prepareDraftStores(draftId: string, dbId: string): Promise<{
    docStore: ContentAddressedStore;
    attachmentStore: ContentAddressedStore;
    context: DraftDatabaseContext;
  }> {
    const live = (await this.openDB(dbId)) as BaseMindooDB;
    const overlay = this.draftOverlay(draftId, dbId);
    const touched = new TouchedDocSet();
    touched.add((await scanAllMetadata(overlay.docStore)).map((entry) => entry.docId));
    const suffix = `draft/${draftId}`;
    const docStore = new LayeredContentAddressedStore(live.getStore(), overlay.docStore, suffix, (entries) =>
      touched.add(entries.map((entry) => entry.docId)),
    );
    const attachmentStore = new LayeredContentAddressedStore(live.getAttachmentStore(), overlay.attachmentStore, suffix);
    return {
      docStore,
      attachmentStore,
      context: {
        draftId,
        liveDb: live,
        overlayDocStore: overlay.docStore,
        overlayAttachmentStore: overlay.attachmentStore,
        touched,
      },
    };
  }

  /** Cache record of the tenant's drafts (a list); `active` held the single draft of earlier versions. */
  private draftRegistryId(): string {
    return `${this.tenantId}/drafts`;
  }

  private legacyDraftRegistryId(): string {
    return `${this.tenantId}/active`;
  }

  private static parseDraftInfo(value: unknown): MindooDraftInfo | null {
    const info = value as Partial<MindooDraftInfo> | null;
    if (!info || typeof info.id !== "string" || typeof info.createdAt !== "number") return null;
    return {
      id: info.id,
      createdAt: info.createdAt,
      ...(typeof info.label === "string" ? { label: info.label } : {}),
      databases: Array.isArray(info.databases) ? info.databases.filter((db): db is string => typeof db === "string") : [],
    };
  }

  /**
   * The drafts' info. With a cache store it is read from the store every
   * time: several tenant objects of the same tenant (an app's and the
   * client's own) share the registry, and a list kept in memory would not
   * know a draft another one made (opening it would fail, and the next save
   * would drop it). Without a store the list lives in this object.
   */
  private async loadDraftInfos(): Promise<MindooDraftInfo[]> {
    const store = this.cacheManager?.getStore();
    if (!store && this.draftInfos) return this.draftInfos;
    const infos: MindooDraftInfo[] = [];
    if (store) {
      const read = async (id: string): Promise<unknown> => {
        const bytes = await store.get("draft", id);
        if (!bytes) return null;
        try {
          return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
        } catch {
          return null;
        }
      };
      const list = await read(this.draftRegistryId());
      for (const entry of Array.isArray(list) ? list : []) {
        const info = BaseMindooTenant.parseDraftInfo(entry);
        if (info) infos.push(info);
      }
      // A draft of a version that kept one draft per tenant.
      const legacy = BaseMindooTenant.parseDraftInfo(await read(this.legacyDraftRegistryId()));
      if (legacy && !infos.some((info) => info.id === legacy.id)) infos.push(legacy);
    }
    infos.sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
    this.draftInfos = infos;
    return infos;
  }

  private async persistDraftInfos(): Promise<void> {
    const store = this.cacheManager?.getStore();
    if (!store || !this.draftInfos) return;
    if (this.draftInfos.length === 0) {
      await store.delete("draft", this.draftRegistryId());
    } else {
      await store.put("draft", this.draftRegistryId(), new TextEncoder().encode(JSON.stringify(this.draftInfos)));
    }
    await store.delete("draft", this.legacyDraftRegistryId());
  }

  /** Saves of this object run one after the other (each reads the registry fresh). */
  private draftInfoSaves: Promise<void> = Promise.resolve();

  /** Record a draft's info, or forget the draft (`null`: it ended). */
  private saveDraftInfo(draftId: string, info: MindooDraftInfo | null): Promise<void> {
    const run = this.draftInfoSaves.then(() => this.saveDraftInfoNow(draftId, info));
    this.draftInfoSaves = run.catch(() => undefined);
    return run;
  }

  private async saveDraftInfoNow(draftId: string, info: MindooDraftInfo | null): Promise<void> {
    const infos = [...(await this.loadDraftInfos())];
    const index = infos.findIndex((entry) => entry.id === draftId);
    if (info === null) {
      if (index >= 0) infos.splice(index, 1);
      this.draftObjects.delete(draftId);
    } else if (index >= 0) {
      // Keep databases another object of the tenant opened in the draft meanwhile.
      infos[index] = { ...info, databases: [...new Set([...infos[index]!.databases, ...info.databases])] };
    } else {
      infos.push(info);
    }
    this.draftInfos = infos;
    await this.persistDraftInfos();
  }

  private draftHost(): DraftTenantHost {
    return {
      openLiveDB: (dbId) => this.openDB(dbId),
      openDraftDB: (draftId, dbId) => this.openDB(dbId, { draftId }),
      overlayStores: (draftId, dbId) => this.draftOverlay(draftId, dbId),
      dropDraftDB: (draftId, dbId) => this.dropDraftDB(draftId, dbId),
      saveDraftInfo: (draftId, info) => this.saveDraftInfo(draftId, info),
    };
  }

  private draftObject(info: MindooDraftInfo): TenantDraft {
    let draft = this.draftObjects.get(info.id);
    if (!draft) {
      draft = new TenantDraft(this.draftHost(), info);
      this.draftObjects.set(info.id, draft);
    } else {
      // Another object of the tenant may have opened more databases in it.
      draft.adoptInfo(info);
    }
    return draft;
  }

  async listDrafts(): Promise<MindooDraftInfo[]> {
    return (await this.loadDraftInfos()).map((info) => ({ ...info, databases: [...info.databases] }));
  }

  async openDraft(draftId: string): Promise<MindooDraft | null> {
    const info = (await this.loadDraftInfos()).find((entry) => entry.id === draftId);
    return info ? this.draftObject(info) : null;
  }

  async createDraft(options?: { label?: string }): Promise<MindooDraft> {
    const info: MindooDraftInfo = {
      id: generateObjectId(),
      createdAt: Date.now(),
      ...(options?.label ? { label: options.label } : {}),
      databases: [],
    };
    await this.saveDraftInfo(info.id, info);
    return this.draftObject(info);
  }

  async getActiveDraft(): Promise<MindooDraft | null> {
    const infos = await this.loadDraftInfos();
    const newest = infos[infos.length - 1];
    return newest ? this.draftObject(newest) : null;
  }

  async startDraft(options?: { label?: string }): Promise<MindooDraft> {
    return (await this.getActiveDraft()) ?? this.createDraft(options);
  }

  /**
   * Close a database's draft instance without flushing it and delete what
   * it persisted (metadata, documents, summary rows and mask).
   */
  private async dropDraftDB(draftId: string, dbId: string): Promise<void> {
    const key = BaseMindooTenant.draftCacheKey(dbId, draftId);
    const inFlight = this.databaseOpenInFlight.get(key);
    if (inFlight) await inFlight.catch(() => undefined);
    const open = this.databaseCache.get(key) as BaseMindooDB | undefined;
    let prefix: string;
    if (open) {
      prefix = open.getCachePrefix();
      await open.whenBackgroundIdle?.();
      open.detachCacheManagerForPurge();
      this.databaseCache.delete(key);
    } else {
      prefix = `${this.resolveDbCachePrefixBase(dbId)}/draft/${draftId}`;
    }
    const cacheStore = this.cacheManager?.getStore();
    if (!cacheStore) return;
    for (const type of BaseMindooTenant.DB_CACHE_RECORD_TYPES) {
      let ids: string[];
      try {
        ids = await cacheStore.list(type);
      } catch {
        continue;
      }
      for (const id of ids) {
        if (id === prefix || id.startsWith(`${prefix}/`)) {
          await cacheStore.delete(type, id).catch(() => undefined);
        }
      }
    }
    await getDocStateTable(cacheStore)?.clear(prefix).catch(() => undefined);
    const summaryTable = getSummaryTable(cacheStore);
    for (const summaryKey of (await summaryTable?.listKeys?.(`${prefix}/`).catch(() => [])) ?? []) {
      await summaryTable!.clear(summaryKey).catch(() => undefined);
    }
    // A mask without rows has no meta record: clear the summary key itself too.
    await summaryTable?.clear(`${prefix}/summary`).catch(() => undefined);
    // The index's tables too: every draft has its own.
    const fulltextTable = getFulltextTable(cacheStore);
    await (fulltextTable?.drop
      ? fulltextTable.drop(`${prefix}/fulltext`)
      : fulltextTable?.clear(`${prefix}/fulltext`)
    )?.catch(() => undefined);
  }

  /**
   * Database-cache key of a time-travel instance. The author clock keeps the
   * historical `<db>::tt:<ms>` form; other clocks append their name, so every
   * key still starts with `<db>::tt:` (see forgetPurgedDocumentInSnapshots).
   */
  private static timeTravelCacheKey(dbId: string, cutoff: number, timeBasis: TimeBasis): string {
    return timeBasis === "author" ? `${dbId}::tt:${cutoff}` : `${dbId}::tt:${cutoff}:${timeBasis}`;
  }

  private static normalizeTimeBasis(value: unknown): TimeBasis {
    if (value === undefined || value === null) return "author";
    if (value === "author" || value === "trusted") return value;
    throw new Error(`Invalid timeBasis "${String(value)}": use "author" or "trusted"`);
  }

  async closeDB(id: string, options?: CloseDBOptions): Promise<boolean> {
    const validDbId = validateDatabaseId(id, "dbId");
    const ephemeral = options?.ephemeral === true;
    const timeTravelDate = this.normalizeTimeTravelDate(options?.timeTravelDate);
    if (!ephemeral && timeTravelDate == null && validDbId === DIRECTORY_DB_ID) {
      throw new Error("The directory database cannot be closed");
    }
    const key = options?.draftId !== undefined
      ? BaseMindooTenant.draftCacheKey(validDbId, options.draftId)
      : ephemeral
        ? BaseMindooTenant.ephemeralCacheKey(validDbId)
        : timeTravelDate != null
          ? BaseMindooTenant.timeTravelCacheKey(validDbId, timeTravelDate, BaseMindooTenant.normalizeTimeBasis(options?.timeBasis))
          : validDbId;
    const inFlight = this.databaseOpenInFlight.get(key);
    if (inFlight) {
      await inFlight.catch(() => undefined);
    }
    const db = this.databaseCache.get(key);
    if (!db) {
      return false;
    }
    // Gone from the cache first, so no new caller picks up the closing instance.
    this.databaseCache.delete(key);
    const idle = (db as { whenBackgroundIdle?: () => Promise<boolean> }).whenBackgroundIdle;
    if (idle) {
      await idle.call(db);
    }
    // A live database keeps its cached state for the next open (an ephemeral one has none).
    const detach = (db as { detachCacheManager?: () => Promise<void> }).detachCacheManager;
    if (detach) {
      await detach.call(db);
    }
    return true;
  }

  /**
   * Cache record types a database (and its summary/full-text/view state)
   * persists under its cache prefix. Kept in one place so the time-travel
   * purge below stays complete when a new cacheable type is introduced.
   */
  private static readonly DB_CACHE_RECORD_TYPES = [
    "db-meta",
    "doc",
    "summary",
    "summaryj",
    "fulltext",
    "vv",
  ] as const;

  /**
   * Resolve the base cache prefix (`<tenantId>/<cacheIdentity>`) of a
   * database without requiring it to be open. Prefers the open live DB's
   * store; otherwise creates a store handle just for identity resolution —
   * the same pattern wipeLocalTenant uses for non-open databases.
   */
  private resolveDbCachePrefixBase(dbId: string): string {
    const liveDb = this.databaseCache.get(dbId);
    let docStore: ContentAddressedStore;
    if (liveDb) {
      docStore = (liveDb as BaseMindooDB).getStore();
    } else {
      docStore = this.storeFactory.createStore(dbId).docStore;
    }
    const cacheIdentity = docStore.getCacheIdentity?.() ?? docStore.getId();
    return `${this.tenantId}/${cacheIdentity}`;
  }

  /**
   * List the time-travel cutoff dates for which persisted cache records
   * exist for a database (see {@link MindooTenant.listTimeTravelCacheDates}).
   * Scans all known cache record types for ids under the database's
   * `<tenantId>/<cacheIdentity>/tt/<ms>` namespace and returns the distinct
   * cutoffs in ascending order.
   */
  async listTimeTravelCacheDates(dbId: string): Promise<number[]> {
    const validDbId = validateDatabaseId(dbId, "dbId");
    const cacheStore = this.cacheManager?.getStore();
    if (!cacheStore) {
      return [];
    }

    const ttPrefix = `${this.resolveDbCachePrefixBase(validDbId)}/tt/`;
    const cutoffs = new Set<number>();
    for (const type of BaseMindooTenant.DB_CACHE_RECORD_TYPES) {
      let ids: string[];
      try {
        ids = await cacheStore.list(type);
      } catch (error) {
        this.logger.warn(
          `listTimeTravelCacheDates: listing cache type "${type}" failed: ${error}`,
        );
        continue;
      }
      for (const id of ids) {
        if (!id.startsWith(ttPrefix)) {
          continue;
        }
        // The segment right after `/tt/` is the cutoff in epoch ms; sub-cache
        // records (`.../tt/<ms>/summary/...`) carry more segments after it.
        const cutoffSegment = id.slice(ttPrefix.length).split("/", 1)[0];
        const cutoff = Number(cutoffSegment);
        if (Number.isInteger(cutoff) && cutoff > 0) {
          cutoffs.add(cutoff);
        }
      }
    }
    // Summaries of snapshots keep their rows in the summary table (keyed `.../tt/<ms>/summary`).
    try {
      for (const key of (await getSummaryTable(cacheStore)?.listKeys?.(ttPrefix)) ?? []) {
        const cutoff = Number(key.slice(ttPrefix.length).split("/", 1)[0]);
        if (Number.isInteger(cutoff) && cutoff > 0) {
          cutoffs.add(cutoff);
        }
      }
    } catch (error) {
      this.logger.warn(`listTimeTravelCacheDates: listing summary table keys failed: ${error}`);
    }
    return Array.from(cutoffs).sort((a, b) => a - b);
  }

  /**
   * Ids of the documents an admin-signed purge request removed from `dbId`
   * (see {@link MindooTenant.getPurgedDocumentIds}). Read from the local
   * directory; empty for the directory itself.
   */
  async getPurgedDocumentIds(dbId: string): Promise<ReadonlySet<string>> {
    const purged = new Set<string>();
    if (dbId === "directory") {
      return purged;
    }
    const directory = await this.openDirectory();
    for (const request of await directory.getRequestedDocHistoryPurges()) {
      if (request.dbId !== dbId || !Array.isArray(request.docIds)) {
        continue;
      }
      for (const docId of request.docIds) {
        if (typeof docId === "string" && docId.length > 0) {
          purged.add(docId);
        }
      }
    }
    return purged;
  }

  /**
   * After a document's history was purged from a live database: scrub it from
   * every open time-travel snapshot of that database, and drop the persisted
   * snapshot caches, which hold materialized plaintext, summaries and full-text
   * tokens of the document as of their cutoffs. Those caches are rebuilt on the
   * next open.
   *
   * @internal Called by {@link BaseMindooDB.purgeDocumentHistory}.
   */
  async forgetPurgedDocumentInSnapshots(dbId: string, docId: string): Promise<void> {
    const snapshotKeyPrefix = `${dbId}::tt:`;
    for (const [key, db] of this.databaseCache) {
      if (key.startsWith(snapshotKeyPrefix)) {
        await (db as BaseMindooDB).forgetPurgedDocument(docId);
      }
    }
    // A purge also removes the document's draft entries, in every draft (docs/drafts.md).
    for (const draft of await this.loadDraftInfos()) {
      if (!draft.databases.includes(dbId)) continue;
      const overlay = this.draftOverlay(draft.id, dbId);
      await overlay.docStore.purgeDocHistory(docId);
      await overlay.attachmentStore.purgeDocHistory(docId);
      const open = this.databaseCache.get(BaseMindooTenant.draftCacheKey(dbId, draft.id)) as BaseMindooDB | undefined;
      const context = open?.getDraftContext();
      if (open && context) {
        context.touched.remove([docId]);
        const summary = open.summaryStoreIfOpen() as unknown;
        if (summary instanceof DraftSummaryStore) await summary.forget([docId]);
        const fulltext = open.fulltextIndexIfOpen() as unknown;
        if (fulltext instanceof DraftFullTextIndex) await fulltext.forget([docId]);
        await open.forgetPurgedDocument(docId);
      }
    }
    for (const cutoff of await this.listTimeTravelCacheDates(dbId)) {
      await this.purgeTimeTravelCache(dbId, cutoff);
    }
  }

  /**
   * Remove every persisted cache record of a time-travel snapshot (see
   * {@link MindooTenant.purgeTimeTravelCache}). Deletes all records whose id
   * equals or lives under the cutoff-scoped prefix
   * `<tenantId>/<cacheIdentity>/tt/<timeTravelDate>` across all known cache
   * record types. A still-open snapshot instance is detached from the
   * CacheManager (without flushing) and evicted from the database cache
   * first so no later flush can resurrect the purged records.
   */
  async purgeTimeTravelCache(dbId: string, timeTravelDate: number | Date | string): Promise<void> {
    const validDbId = validateDatabaseId(dbId, "dbId");
    const normalized = this.normalizeTimeTravelDate(timeTravelDate);
    if (normalized == null) {
      throw new Error("purgeTimeTravelCache requires a valid timeTravelDate");
    }

    const databaseCacheKey = `${validDbId}::tt:${normalized}`;
    const openSnapshot = this.databaseCache.get(databaseCacheKey) as BaseMindooDB | undefined;

    // Resolve the cutoff-scoped cache prefix. Prefer the open snapshot's own
    // prefix; otherwise derive it from the store's cache identity.
    const cachePrefix = openSnapshot
      ? openSnapshot.getCachePrefix()
      : `${this.resolveDbCachePrefixBase(validDbId)}/tt/${normalized}`;

    if (openSnapshot) {
      openSnapshot.detachCacheManagerForPurge();
      this.databaseCache.delete(databaseCacheKey);
    }

    const cacheStore = this.cacheManager?.getStore();
    if (!cacheStore) {
      return;
    }

    for (const type of BaseMindooTenant.DB_CACHE_RECORD_TYPES) {
      let ids: string[];
      try {
        ids = await cacheStore.list(type);
      } catch (error) {
        this.logger.warn(`purgeTimeTravelCache: listing cache type "${type}" failed: ${error}`);
        continue;
      }
      for (const id of ids) {
        if (id !== cachePrefix && !id.startsWith(`${cachePrefix}/`)) {
          continue;
        }
        try {
          await cacheStore.delete(type, id);
        } catch (error) {
          this.logger.warn(
            `purgeTimeTravelCache: deleting cache record "${type}/${id}" failed: ${error}`,
          );
        }
      }
    }
    const summaryTable = getSummaryTable(cacheStore);
    try {
      for (const key of (await summaryTable?.listKeys?.(`${cachePrefix}/`)) ?? []) {
        await summaryTable!.clear(key);
      }
    } catch (error) {
      this.logger.warn(`purgeTimeTravelCache: clearing summary table rows under "${cachePrefix}" failed: ${error}`);
    }
    this.logger.info(
      `Purged time-travel cache for db "${validDbId}" at cutoff ${normalized} (prefix ${cachePrefix})`,
    );
  }

  /**
   * Replay any pending KeyBag mutations for this tenant and refresh open
   * live databases so document visibility matches the current key set.
   *
   * Designed as the single barrier callers can `await` to be certain that
   * subsequent reads observe the latest add/remove of doc keys. Behaviour:
   *
   *  - Idempotent and concurrency-safe. Concurrent callers share one run;
   *    a call arriving mid-run gets one follow-up run (see
   *    {@link keyBagReconcile}), and a call after the cursor catches up is a
   *    fast no-op.
   *  - Cursor-based. Replays from the persisted cursor in
   *    {@link keyBagChangeCursor}, so missed live notifications are
   *    automatically recovered. The cursor advances only after every open
   *    database was reconciled, so a failed run is retried by the next call.
   *  - Tenant-scoped. Events for other tenants in a shared KeyBag are
   *    consumed (the cursor still advances) but ignored.
   *  - Invalidates the cached tenant default key when its add/remove was
   *    observed, so the next encrypt/decrypt call re-reads the bag.
   *  - Skips time-travel databases. Those views are immutable historical
   *    cuts and never participate in visibility reconciliation.
   */
  async reconcileKeyBagChanges(): Promise<void> {
    return this.keyBagReconcile.run();
  }

  private async runKeyBagReconcile(): Promise<void> {
    const changedKeyIds = new Set<string>();
    let latestCursor = this.keyBagChangeCursor;

    // Consume every pending event so the cursor advances even for
    // unrelated tenants sharing the same bag. We only need to react to
    // doc keys for our own tenant though.
    for await (const event of this.keyBag.iterateChangesSince(this.keyBagChangeCursor)) {
      latestCursor = { changeSeq: event.changeSeq };
      if (event.type !== "doc" || event.tenantId !== this.tenantId) {
        continue;
      }

      changedKeyIds.add(event.keyId);
      if (event.keyId === DEFAULT_TENANT_KEY_ID) {
        // The cached plaintext default key may now refer to a rotated
        // or removed version; drop it so the next access re-resolves.
        this.decryptedTenantKeyCache = undefined;
      }
    }

    if (changedKeyIds.size > 0) {
      // Notify every open live database; time-travel views are read-only
      // historical snapshots and intentionally skip reconciliation. New guest
      // share keys (one per secured message) only concern the documents they
      // encrypt: a full pass would unwrap every sealed document of a mail store
      // (one RSA decryption each) each time. They are left out of the KeyBag
      // fingerprint, so a keyed pass keeps the warm-start skip valid.
      const onlyShareKeys = [...changedKeyIds].every((keyId) => keyId.startsWith(GUEST_SHARE_KEY_ID_PREFIX));
      for (const db of Array.from(this.databaseCache.values())) {
        if (db.isTimeTravelMode()) {
          continue;
        }
        const reconcile = (db as unknown as { reconcileKeyVisibility?: (keyIds?: ReadonlySet<string>) => Promise<void> })
          .reconcileKeyVisibility;
        if (typeof reconcile === "function") {
          await reconcile.call(db, onlyShareKeys ? changedKeyIds : undefined);
        }
      }
    }

    this.keyBagChangeCursor = latestCursor;
  }

  /**
   * Author-trust reconcile across all open live databases: when the tenant
   * directory learns about new trusted signing keys (grantaccess documents
   * arriving on a delayed directory sync), documents whose entries were
   * previously skipped because their author was unknown must be purged and
   * re-materialized (see BaseMindooDB.reconcileAuthorTrust).
   *
   * The directory database itself is excluded (it is admin-only and never
   * records pending untrusted authors), as are read-only time-travel views.
   *
   * @param newlyTrustedKeys Signing keys that just became trusted. Omit to
   *   re-check every pending author against the directory.
   */
  async reconcileAuthorTrustChanges(newlyTrustedKeys?: ReadonlySet<string>): Promise<void> {
    for (const db of this.databaseCache.values()) {
      if (db.isTimeTravelMode()) {
        continue;
      }
      if (db.getStore().getId() === "directory") {
        continue;
      }
      const reconcile = (
        db as unknown as { reconcileAuthorTrust?: (keys?: ReadonlySet<string>) => Promise<void> }
      ).reconcileAuthorTrust;
      if (typeof reconcile === "function") {
        await reconcile.call(db, newlyTrustedKeys);
      }
    }
  }

  /**
   * Best-effort wrapper around {@link reconcileAuthorTrustChanges} for
   * fire-and-forget call sites (e.g. the directory cache diff): errors are
   * logged and swallowed so the triggering path never fails or blocks.
   */
  async reconcileAuthorTrustChangesSafe(newlyTrustedKeys?: ReadonlySet<string>): Promise<void> {
    try {
      await this.reconcileAuthorTrustChanges(newlyTrustedKeys);
    } catch (error) {
      this.logger.warn(`reconcileAuthorTrustChangesSafe: ${error}`);
    }
  }

  /**
   * Deterministic post-directory-sync hook: refresh the directory trust
   * caches immediately (bypassing the validation TTL) so newly granted
   * authors are diffed now, then run a full author-trust reconcile across the
   * open databases. Called by BaseMindooDB.pullChangesFrom after the
   * directory store pulled new entries; best-effort, never throws.
   */
  async reconcileAuthorTrustAfterDirectorySyncSafe(): Promise<void> {
    try {
      const directory = await this.openDirectory();
      if (directory instanceof BaseMindooTenantDirectory) {
        await directory.refreshTrustCaches();
      }
      await this.reconcileAuthorTrustChanges();
    } catch (error) {
      this.logger.warn(`reconcileAuthorTrustAfterDirectorySyncSafe: ${error}`);
    }
  }

  createDocSignerFor(signKey: SigningKeyPair): MindooDocSigner {
    this.logger.debug(`Creating MindooDocSigner for signing key pair`);
    const signerLogger = this.logger.createChild("MindooDocSigner");
    return new MindooDocSigner(this, signKey, signerLogger);
  }

  private async exportJoinResponseDocKeyVersions(
    keyId: string,
    recipientEncryptionPublicKey: string
  ): Promise<JoinResponseEncryptedDocKey> {
    const keyVersions = await this.keyBag.getAllKeyVersions("doc", this.tenantId, keyId);
    if (keyVersions.length === 0) {
      throw new Error(`Failed to export document key "${keyId}" for tenant "${this.tenantId}"`);
    }

    const rsa = new RSAEncryption(this.cryptoAdapter, this.logger.createChild("RSAEncryption"));
    const versions: JoinResponseEncryptedDocKeyVersion[] = [];
    for (const version of keyVersions) {
      versions.push({
        createdAt: version.createdAt,
        wrappedKey: await rsa.wrapKeyToBase64(version.key, recipientEncryptionPublicKey),
      });
    }

    return { keyId, versions };
  }

  private resolveJoinResponseDocKeyIds(_options: ApproveJoinRequestOptions): string[] {
    return [PUBLIC_INFOS_KEY_ID];
  }

  // ==================== Convenience Methods ====================

  /**
   * Whoever approves another device of their own needs a published User-Key first.
   * Otherwise the request's key would be published as theirs and `default` wrapped
   * for it, until this device replaces it with its own: then no device could open
   * that wrap any more. Before the new device is on the grant, so that it only gets
   * the User-Key through the approval.
   */
  private async publishOwnUserKeyBeforeApproving(username: string): Promise<void> {
    if (!usernamesEqual((await this.getCurrentUserId()).username, username)) return;
    await this.openDB(USER_DIRECTORY_DB_ID);
    if (await this.userKeys.resolveOwnUserKeyDocument()) return;
    await this.userKeys.reconcile({ allowSelfCreate: true });
  }

  /**
   * Approve a join request and produce a join response.
   */
  async approveJoinRequest(joinRequest: JoinRequest | string, options: ApproveJoinRequestOptions & { format: "uri" }): Promise<string>;
  async approveJoinRequest(joinRequest: JoinRequest | string, options: ApproveJoinRequestOptions): Promise<JoinResponse>;
  async approveJoinRequest(joinRequest: JoinRequest | string, options: ApproveJoinRequestOptions): Promise<JoinResponse | string> {
    // Parse the join request if it's a URI string
    let request: JoinRequest;
    if (typeof joinRequest === "string") {
      if (!isMindooURI(joinRequest)) {
        throw new Error("Invalid join request: expected a JoinRequest object or a mdb://join-request/... URI string");
      }
      // Normalizes the compact v3 transport back to PEM-armored keys; older
      // verbose requests pass through unchanged.
      request = decodeJoinRequestUri(joinRequest);
    } else {
      request = joinRequest;
    }

    // The admin's choice wins over the name the requester suggested: only this
    // device can see the directory, and registering under an existing name is
    // what makes the request a second device rather than a second person
    // (docs/accesscontrol.md §6.5). A v2 request may carry no name at all.
    const requestedUsername = typeof request.username === "string" ? request.username.trim() : "";
    const overrideUsername = typeof options.username === "string" ? options.username.trim() : "";
    const username = overrideUsername || requestedUsername;
    if (!username) {
      throw new Error(
        "Cannot approve join request: it carries no username and none was supplied via options.username",
      );
    }

    console.log(`[approveJoinRequest] Approving join request for user "${username}"`);
    this.logger.info(`Approving join request for user: ${username}`);

    // The approving admin: the root, or a delegated admin (§6.13).
    const approverKeyPair = await this.resolveAdminSigningKeyPair(options.adminSigningKey, options.adminPassword);
    const approverIsRoot = signingKeysEqual(approverKeyPair.publicKey, this.administrationPublicKey);

    // 1. Register the user in the directory
    const directory = await this.openDirectory();
    const publicUserId: PublicUserId = {
      username,
      userSigningPublicKey: request.signingPublicKey,
      userEncryptionPublicKey: request.encryptionPublicKey,
    };
    // Device label for this key pair (§6.5): an explicit admin-provided label
    // overrides the one suggested by the joining user in the request.
    const deviceLabel =
      typeof options.label === "string" && options.label.trim().length > 0
        ? options.label.trim()
        : typeof request.label === "string"
          ? request.label.trim()
          : "";
    if (!deviceLabel) {
      throw new Error("Device label is required when granting access");
    }
    // Somebody may approve the same request again, for example after a later step
    // failed. What is already there stays as it is, so the directory does not grow.
    const hasBootstrap = await (directory as BaseMindooTenantDirectory).hasDeviceJoinBootstrap(publicUserId);
    const userPublicKey =
      typeof request.userPublicKey === "string" ? request.userPublicKey.trim() : "";
    if (userPublicKey) {
      await this.publishOwnUserKeyBeforeApproving(username);
      // Somebody who lost or wiped every device comes back with new keys.
      await this.userKeys.dropUserKeysNobodyHolds({
        username,
        joining: { signingPublicKey: request.signingPublicKey, userPublicKey },
        signingKeyPair: approverKeyPair,
        signingKeyPassword: options.adminPassword,
      });
    }
    await directory.registerUser(
      publicUserId,
      options.adminSigningKey,
      options.adminPassword,
      undefined,
      deviceLabel,
      {
        distributeKeyIds: [],
      },
    );
    if ((options.depositPrefixes?.length ?? 0) > 0 || (options.accessPrefixes?.length ?? 0) > 0) {
      if (typeof directory.setGrantPersonalDatabaseRights !== "function") {
        throw new Error("This directory cannot record personal-database rights (depositPrefixes, accessPrefixes)");
      }
      await directory.setGrantPersonalDatabaseRights(
        publicUserId.username,
        {
          ...(options.depositPrefixes?.length ? { depositPrefixes: options.depositPrefixes } : {}),
          ...(options.accessPrefixes?.length ? { accessPrefixes: options.accessPrefixes } : {}),
        },
        options.adminSigningKey,
        options.adminPassword,
      );
    }

    if (userPublicKey) {
      const userKeyDoc = await this.userKeys.createPendingFromJoin({
        username,
        userPublicKey,
        signingKeyPair: approverKeyPair,
        signingKeyPassword: options.adminPassword,
      });
      const payload = asUserKeyPayload(userKeyDoc.getData());
      const epoch = payload ? currentUserKeyEpoch(payload) : null;
      const publishedPublicKey = epoch ? payload?.userKeys[epoch]?.publicKey : undefined;
      // First device: wrap the granted keys to the join-request User-Key
      // (pending is OK). Additional device: wrap to the already-published
      // User-Key — never to this device's freshly generated pair.
      // `default` is only wrapped when the admin omitted sharedDocKeyIds
      // (historical) or explicitly included it. A directory-only grant
      // (`[$publicinfos]`) must not quietly hand out the tenant key.
      const wrapDefault =
        options.sharedDocKeyIds === undefined ||
        options.sharedDocKeyIds.includes(DEFAULT_TENANT_KEY_ID);
      // The person's first device brings their device self-grant key. Only
      // then is it the person's own key; an additional device's request
      // carries a key nobody else holds (docs/userkeys.md §9).
      const selfGrantKey =
        typeof request.deviceSelfGrantPublicKey === "string"
          ? request.deviceSelfGrantPublicKey.trim()
          : "";
      if (options.allowDeviceSelfGrant && selfGrantKey && publishedPublicKey === userPublicKey) {
        const granted = await (directory as BaseMindooTenantDirectory).getDeviceSelfGrant(username);
        if (!granted || granted.revokedAt !== undefined || !signingKeysEqual(granted.signingPublicKey, selfGrantKey)) {
          await (directory as BaseMindooTenantDirectory).setDeviceSelfGrant(
            username,
            selfGrantKey,
            options.adminSigningKey,
            options.adminPassword,
          );
        }
      }
      if (wrapDefault && publishedPublicKey === userPublicKey) {
        await (directory as BaseMindooTenantDirectory).autoDistributeKeysToUser(
          username,
          [DEFAULT_TENANT_KEY_ID],
          options.adminSigningKey,
          options.adminPassword,
          userPublicKey,
        );
      } else if (wrapDefault && publishedPublicKey) {
        await (directory as BaseMindooTenantDirectory).autoDistributeKeysToUser(
          username,
          [DEFAULT_TENANT_KEY_ID],
          options.adminSigningKey,
          options.adminPassword,
        );
      }
    } else {
      const existingUserKey = await this.userKeys.publishedUserKeyFor(username);
      if (!existingUserKey) {
        throw new Error(
          "Cannot approve join request: it carries no userPublicKey and the person has no published User-Key. Generate a User-Key on the joining device first.",
        );
      }
      const wrapDefault =
        options.sharedDocKeyIds === undefined ||
        options.sharedDocKeyIds.includes(DEFAULT_TENANT_KEY_ID);
      if (wrapDefault) {
        await (directory as BaseMindooTenantDirectory).autoDistributeKeysToUser(
          username,
          [DEFAULT_TENANT_KEY_ID],
          options.adminSigningKey,
          options.adminPassword,
        );
      }
    }

    // Same person: wrap the published User-Key to this device's encryption
    // key (from the grant). A different existing person stays pending until
    // one of *their* devices writes the wrap — this replica cannot.
    const current = await this.getCurrentUserId();
    const samePerson = usernamesEqual(current.username, username);
    console.log("[approveJoinRequest] User-Key wrap decision", {
      joiningUsername: username,
      currentUsername: current.username,
      samePerson,
      hasEncryptionPublicKey: !!request.encryptionPublicKey,
    });
    if (samePerson) {
      try {
        await this.userKeys.wrapUserKeyForGrantDevice(request.encryptionPublicKey, deviceLabel);
        console.log(`[approveJoinRequest] ✓ wrapped User-Key for joining device of "${username}"`);
        this.logger.info(`approveJoinRequest: wrapped User-Key for joining device of "${username}"`);
      } catch (error) {
        console.error("[approveJoinRequest] User-Key wrap for joining device failed", error);
        this.logger.error(
          `approveJoinRequest: User-Key wrap for joining device failed (${error instanceof Error ? error.message : error})`,
        );
      }
    } else {
      this.logger.info(
        `approveJoinRequest: User-Key wrap deferred; joining "${username}" is not the current user "${current.username}"`,
      );
    }

    // 2. Export selected document keys RSA-OAEP-wrapped to the requester's
    // encryption public key. `$publicinfos` is mandatory because the joining
    // user needs it for directory access; all selected key ids include every
    // rotated version.
    const encryptedDocKeys = await Promise.all(
      this.resolveJoinResponseDocKeyIds(options).map((keyId) =>
        this.exportJoinResponseDocKeyVersions(keyId, request.encryptionPublicKey)
      )
    );

    // 3. Build the join response. It echoes the registered username so the
    //    joining device can adopt it instead of keeping a name the directory
    //    does not hold.
    const joinResponse: JoinResponse = {
      v: 3,
      tenantId: this.tenantId,
      adminSigningPublicKey: this.administrationPublicKey,
      adminEncryptionPublicKey: this.administrationEncryptionPublicKey,
      username,
      encryptedDocKeys,
    };

    if (options.serverUrl) {
      joinResponse.serverUrl = options.serverUrl;
    }
    if (options.adminUsername) {
      joinResponse.adminUsername = options.adminUsername;
    }

    const explicitTenantLabel =
      typeof options.tenantLabel === "string" ? options.tenantLabel.trim() : "";
    if (explicitTenantLabel) {
      joinResponse.tenantLabel = explicitTenantLabel;
    } else {
      try {
        const directoryDb = await this.openDB("directory", { adminOnlyDb: true });
        const setupLabel = await readTenantSetupLabel(directoryDb, this);
        if (setupLabel) {
          joinResponse.tenantLabel = setupLabel;
        }
      } catch {
        // Best-effort: older tenants or missing setup doc.
      }
    }

    if (!hasBootstrap) {
      const rsa = new RSAEncryption(this.cryptoAdapter, this.logger.createChild("RSAEncryption"));
      const wrappedJoinResponse = await wrapDeviceJoinBootstrap(
        rsa,
        {
          username,
          tenantLabel: joinResponse.tenantLabel,
          adminUsername: joinResponse.adminUsername,
        },
        request.encryptionPublicKey,
      );
      await (directory as BaseMindooTenantDirectory).attachDeviceJoinBootstrap(
        username,
        request.signingPublicKey,
        wrappedJoinResponse,
        options.adminSigningKey,
        options.adminPassword,
      );
    }

    // Tenants created before `tenantsetup` recorded administrators have no
    // entry, leaving members with a fingerprint instead of a name. A grant is
    // where the admin supplies both its name and its keys, so heal it here.
    if (options.adminUsername && approverIsRoot) {
      try {
        const directoryDb = await this.openDB("directory", { adminOnlyDb: true });
        const written = await ensureTenantSetupAdministrator(
          directoryDb,
          {
            username: options.adminUsername,
            keyPairs: [
              {
                signingPublicKey: this.administrationPublicKey,
                encryptionPublicKey: this.administrationEncryptionPublicKey,
              },
            ],
          },
          { publicKey: this.administrationPublicKey, privateKey: options.adminSigningKey },
          options.adminPassword,
          this,
        );
        if (written) {
          this.logger.info(
            `approveJoinRequest: recorded administrator "${options.adminUsername}" in tenantsetup`,
          );
        }
      } catch (error) {
        this.logger.warn(
          `approveJoinRequest: recording the administrator in tenantsetup failed: ${
            error instanceof Error ? error.message : error
          }`,
        );
      }
    }

    console.log(`[approveJoinRequest] ✓ Join request approved for user "${username}"`);
    this.logger.info(`Join request approved for user: ${username}`);

    // Return as URI string or object depending on format option
    if (options.format === "uri") {
      return encodeMindooURI("join-response", joinResponse as unknown as Record<string, unknown>);
    }

    return joinResponse;
  }

  /**
   * Approve a delegated-admin request (docs/accesscontrol.md §6.13). Root admin
   * key only: writes the admin-key document and the `tenantsetup` entry, then
   * returns an admin response with `default` and `$publicinfos` wrapped to the
   * new admin's encryption key. The response names the ROOT key as
   * `adminSigningPublicKey`; the trust anchor never changes.
   */
  async approveAdminRequest(
    adminRequest: AdminRequest | string,
    options: ApproveAdminRequestOptions,
  ): Promise<AdminResponse | string> {
    const request = decodeAdminRequestUri(adminRequest);
    if (request.tenantId && request.tenantId !== this.tenantId) {
      throw new Error(
        `This admin request is for tenant "${request.tenantId}", not "${this.tenantId}"`,
      );
    }
    const name = (options.name ?? request.name ?? "").trim();
    if (!name) {
      throw new Error("Cannot approve admin request: no name in the request and none supplied via options.name");
    }
    const label = (options.label ?? request.label ?? "").trim();
    const directory = (await this.openDirectory()) as BaseMindooTenantDirectory;
    await directory.addAdminKey(
      {
        signingPublicKey: request.signingPublicKey,
        encryptionPublicKey: request.encryptionPublicKey,
        name,
        ...(label ? { label } : {}),
        ...(typeof options.validFrom === "number" ? { validFrom: options.validFrom } : {}),
        ...(options.validUntil !== undefined ? { validUntil: options.validUntil } : {}),
      },
      options.adminSigningKey,
      options.adminPassword,
    );

    const encryptedDocKeys = await Promise.all(
      [DEFAULT_TENANT_KEY_ID, PUBLIC_INFOS_KEY_ID].map((keyId) =>
        this.exportJoinResponseDocKeyVersions(keyId, request.encryptionPublicKey),
      ),
    );
    const response: AdminResponse = {
      v: 1,
      tenantId: this.tenantId,
      adminSigningPublicKey: this.administrationPublicKey,
      adminEncryptionPublicKey: this.administrationEncryptionPublicKey,
      signingPublicKey: request.signingPublicKey,
      name,
      encryptedDocKeys,
    };
    if (label) response.label = label;
    if (options.serverUrl) response.serverUrl = options.serverUrl;
    const tenantLabel = options.tenantLabel?.trim();
    if (tenantLabel) {
      response.tenantLabel = tenantLabel;
    } else {
      try {
        const directoryDb = await this.openDB(DIRECTORY_DB_ID, { adminOnlyDb: true });
        const setupLabel = await readTenantSetupLabel(directoryDb, this);
        if (setupLabel) response.tenantLabel = setupLabel;
      } catch {
        // Best-effort, as for join responses.
      }
    }
    this.logger.info(`Admin request approved for "${name}"`);
    return options.format === "uri" ? encodeAdminResponseUri(response) : response;
  }

  /**
   * Publish (register) this tenant on a MindooDB server.
   *
   * When `systemAdminUser` + `systemAdminPassword` are provided the method
   * performs a challenge/response handshake against `/system/auth/*` to
   * obtain a JWT, then calls `POST /system/tenants/:tenantId`.
   *
   * Iroh locators (`iroh:<ticket>` / `iroh:<64-hex>`) cannot use browser
   * `fetch` (CORS only allows http/https). Pass {@link PublishToServerOptions.irohStreamIO}
   * and the full ticket so the same handshake runs over Iroh RPC.
   */
  async publishToServer(serverUrl: string, options?: PublishToServerOptions): Promise<void> {
    console.log(`[publishToServer] Publishing tenant "${this.tenantId}" to server: ${serverUrl}`);
    this.logger.info(`Publishing tenant "${this.tenantId}" to server: ${serverUrl}`);

    const irohTarget = this.resolveIrohDial(serverUrl, options);
    if (irohTarget) {
      await this.publishToIrohServer(irohTarget, options);
      return;
    }

    const baseUrl = serverUrl.replace(/\/$/, "");

    // Export the $publicinfos key so the server can read the directory DB
    const publicInfosKeyBytes = await this.keyBag.get("doc", this.tenantId, PUBLIC_INFOS_KEY_ID);
    if (!publicInfosKeyBytes) {
      throw new Error(`Cannot publish to server: $publicinfos key not found in KeyBag`);
    }
    // Build the registration request body
    const requestBody: Record<string, unknown> = {
      adminSigningPublicKey: this.administrationPublicKey,
      adminEncryptionPublicKey: this.administrationEncryptionPublicKey,
    };
    let serverSigningPublicKey: string | undefined;
    try {
      const serverInfoResponse = await fetch(`${baseUrl}/.well-known/mindoodb-server-info`, {
        headers: {
          Accept: "application/json",
        },
      });
      let serverInfoBody: unknown = null;
      try {
        serverInfoBody = await serverInfoResponse.json();
      } catch {
        serverInfoBody = null;
      }
      if (!serverInfoResponse.ok) {
        throw new Error(
          typeof (serverInfoBody as { error?: unknown } | null)?.error === "string"
            ? (serverInfoBody as { error: string }).error
            : `Could not read ${baseUrl}/.well-known/mindoodb-server-info (HTTP ${serverInfoResponse.status}).`,
        );
      }
      if (
        !serverInfoBody
        || typeof serverInfoBody !== "object"
        || Array.isArray(serverInfoBody)
        || typeof (serverInfoBody as { encryptionPublicKey?: unknown }).encryptionPublicKey !== "string"
      ) {
        throw new Error("The server returned an invalid .well-known payload.");
      }
      serverSigningPublicKey = readServerSigningPublicKey(serverInfoBody);
      const rsaEncryption = new RSAEncryption(this.cryptoAdapter);
      requestBody.encryptedPublicInfosKey = this.uint8ArrayToBase64(
        await rsaEncryption.encrypt(
          publicInfosKeyBytes,
          (serverInfoBody as { encryptionPublicKey: string }).encryptionPublicKey,
        ),
      );
    } catch (error) {
      console.warn("[publishToServer] Falling back to raw publicInfosKey transport:", error);
      requestBody.publicInfosKey = this.uint8ArrayToBase64(publicInfosKeyBytes);
    }
    if (options?.adminUsername) {
      requestBody.adminUsername = options.adminUsername;
    }

    // Add users if provided
    if (options?.registerUsers && options.registerUsers.length > 0) {
      requestBody.users = options.registerUsers.map((u) => ({
        username: u.username,
        signingPublicKey: u.userSigningPublicKey,
        encryptionPublicKey: u.userEncryptionPublicKey,
      }));
    }

    // Authenticate as system admin via challenge/response
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };

    if (options?.systemAdminUser && options?.systemAdminPassword) {
      const token = await this.authenticateAsSystemAdmin(
        baseUrl,
        options.systemAdminUser,
        options.systemAdminPassword,
      );
      headers["Authorization"] = `Bearer ${token}`;
    }

    // POST to /system/tenants/:tenantId
    const url = `${baseUrl}/system/tenants/${encodeURIComponent(this.tenantId)}`;
    const response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(requestBody),
    });

    if (!response.ok) {
      const errorBody = await response.text();
      throw new Error(
        `Failed to publish tenant to server (HTTP ${response.status}): ${errorBody}`
      );
    }

    console.log(`[publishToServer] ✓ Tenant "${this.tenantId}" published to server successfully`);
    this.logger.info(`Tenant "${this.tenantId}" published to server successfully`);
    await this.trustServerAsWitness(serverSigningPublicKey, baseUrl, options);
  }

  /**
   * Adds the server the tenant was just published to as a trusted witness
   * (docs/accesscontrol.md §6.4). The server stamps every entry it accepts;
   * without this directory document those receipts come from an untrusted key,
   * and once access control is switched on every stamped entry is quarantined.
   * Trust is evaluated at the receipt's `receivedAt`, so it has to be in place
   * before the first entry is pushed: that is why the publish flow writes it.
   *
   * Needs the administration private key: {@link PublishToServerOptions.adminSigningKey}
   * and `adminPassword`, or a `systemAdminUser` that is the tenant admin (demo
   * servers with open tenant creation). Without it a warning is logged and the
   * admin has to call `MindooTenantDirectory.addTrustedWitness()` before pushing.
   */
  private async trustServerAsWitness(
    serverSigningPublicKey: string | undefined,
    serverUrl: string,
    options?: PublishToServerOptions,
  ): Promise<void> {
    if (options?.skipTrustedWitness) return;
    if (!serverSigningPublicKey) {
      this.logger.warn(
        `[publishToServer] ${serverUrl} did not report a signing key; it was not added as a trusted witness`,
      );
      return;
    }
    let adminKey = options?.adminSigningKey;
    let adminPassword = options?.adminPassword;
    if (
      (!adminKey || adminPassword === undefined) &&
      options?.systemAdminUser &&
      options.systemAdminPassword !== undefined &&
      options.systemAdminUser.userSigningKeyPair.publicKey === this.administrationPublicKey
    ) {
      adminKey = options.systemAdminUser.userSigningKeyPair.privateKey as EncryptedPrivateKey;
      adminPassword = options.systemAdminPassword;
    }
    const directory = await this.openDirectory();
    const trustedNow = await directory.getTrustedWitnessKeysAt?.(Date.now());
    if (trustedNow?.has(serverSigningPublicKey)) return;
    if (!adminKey || adminPassword === undefined || !directory.addTrustedWitness) {
      console.warn(
        `[publishToServer] ${serverUrl} was not added as a trusted witness (no administration key given). ` +
          `Call directory.addTrustedWitness() before pushing data, or entries it stamps are quarantined once access control is enabled.`,
      );
      return;
    }
    await directory.addTrustedWitness(
      { witnessPublicKey: serverSigningPublicKey, serverUrl },
      adminKey,
      adminPassword,
    );
    this.logger.info(`Added ${serverUrl} as a trusted witness of tenant "${this.tenantId}"`);
  }

  private resolveIrohDial(
    serverUrl: string,
    options?: { irohTicket?: string; irohStreamIO?: PublishToServerOptions["irohStreamIO"] },
  ): { ticket: string; io: NonNullable<PublishToServerOptions["irohStreamIO"]> } | null {
    if (!isIrohLocator(serverUrl) && !options?.irohTicket) {
      return null;
    }
    const ticket = options?.irohTicket?.trim() || parseIrohLocator(serverUrl).ticket;
    if (!ticket) {
      throw new Error("This Iroh connection has no ticket. Paste the full iroh:<ticket> again.");
    }
    if (!options?.irohStreamIO) {
      throw new Error(
        "Publishing or syncing over Iroh requires an Iroh stream IO. Browsers cannot fetch iroh: URLs.",
      );
    }
    return { ticket, io: options.irohStreamIO };
  }

  private async publishToIrohServer(
    target: { ticket: string; io: NonNullable<PublishToServerOptions["irohStreamIO"]> },
    options?: PublishToServerOptions,
  ): Promise<void> {
    const IrohNetworkTransport = namedExport<typeof import("./appendonlystores/network/IrohNetworkTransport.js").IrohNetworkTransport>(
      await import("./appendonlystores/network/IrohNetworkTransport.js"),
      "IrohNetworkTransport",
    );
    const transport = new IrohNetworkTransport(target.io, target.ticket, {
      tenantId: this.tenantId,
    });

    const publicInfosKeyBytes = await this.keyBag.get("doc", this.tenantId, PUBLIC_INFOS_KEY_ID);
    if (!publicInfosKeyBytes) {
      throw new Error(`Cannot publish to server: $publicinfos key not found in KeyBag`);
    }
    const requestBody: Record<string, unknown> = {
      adminSigningPublicKey: this.administrationPublicKey,
      adminEncryptionPublicKey: this.administrationEncryptionPublicKey,
    };
    let supportsSystemAdmin = false;
    let serverSigningPublicKey: string | undefined;
    try {
      const serverInfo = await transport.getServerInfo();
      if (
        !serverInfo
        || typeof serverInfo !== "object"
        || Array.isArray(serverInfo)
        || typeof (serverInfo as { encryptionPublicKey?: unknown }).encryptionPublicKey !== "string"
      ) {
        throw new Error("The server returned an invalid Iroh server-info payload.");
      }
      supportsSystemAdmin = (serverInfo as { supportsSystemAdmin?: unknown }).supportsSystemAdmin === true;
      serverSigningPublicKey = readServerSigningPublicKey(serverInfo);
      const rsaEncryption = new RSAEncryption(this.cryptoAdapter);
      requestBody.encryptedPublicInfosKey = this.uint8ArrayToBase64(
        await rsaEncryption.encrypt(
          publicInfosKeyBytes,
          (serverInfo as { encryptionPublicKey: string }).encryptionPublicKey,
        ),
      );
    } catch (error) {
      console.warn("[publishToServer] Falling back to raw publicInfosKey transport:", error);
      requestBody.publicInfosKey = this.uint8ArrayToBase64(publicInfosKeyBytes);
    }
    if (!supportsSystemAdmin) {
      throw new Error(
        "This MindooDB server does not support publishing tenants over Iroh yet. Rebuild and restart the server from the current mindoodb source (docker compose up -d --build), then try again.",
      );
    }
    if (options?.adminUsername) {
      requestBody.adminUsername = options.adminUsername;
    }
    if (options?.registerUsers && options.registerUsers.length > 0) {
      requestBody.users = options.registerUsers.map((u) => ({
        username: u.username,
        signingPublicKey: u.userSigningPublicKey,
        encryptionPublicKey: u.userEncryptionPublicKey,
      }));
    }

    if (!options?.systemAdminUser || !options?.systemAdminPassword) {
      throw new Error("Publishing over Iroh requires systemAdminUser and systemAdminPassword.");
    }
    const token = await this.authenticateAsSystemAdminOverIroh(
      transport,
      options.systemAdminUser,
      options.systemAdminPassword,
    );
    await transport.registerTenant(token, this.tenantId, requestBody);
    console.log(`[publishToServer] ✓ Tenant "${this.tenantId}" published to server successfully`);
    this.logger.info(`Tenant "${this.tenantId}" published to server successfully`);
    await this.trustServerAsWitness(serverSigningPublicKey, `iroh:${target.ticket}`, options);
  }

  private async authenticateAsSystemAdminOverIroh(
    transport: {
      requestSystemChallenge(username: string, publicsignkey: string): Promise<{ challenge: string }>;
      authenticateSystem(challenge: string, signature: Uint8Array): Promise<{
        success: boolean;
        token?: string;
        error?: string;
      }>;
    },
    adminUser: PrivateUserId,
    adminPassword: string,
  ): Promise<string> {
    const subtle = this.cryptoAdapter.getSubtle();
    const signingKeyBuffer = await this.decryptPrivateKey(
      adminUser.userSigningKeyPair.privateKey as EncryptedPrivateKey,
      adminPassword,
      "signing",
    );
    const signingKey = await subtle.importKey(
      "pkcs8",
      signingKeyBuffer,
      { name: "Ed25519" },
      false,
      ["sign"],
    );
    const { challenge } = await transport.requestSystemChallenge(
      adminUser.username,
      adminUser.userSigningKeyPair.publicKey,
    );
    const messageBytes = authChallengeSigningBytes(challenge);
    const signatureBuffer = await subtle.sign({ name: "Ed25519" }, signingKey, messageBytes);
    const result = await transport.authenticateSystem(challenge, new Uint8Array(signatureBuffer));
    if (!result.success || !result.token) {
      throw new Error(`System admin authentication failed: ${result.error || "unknown error"}`);
    }
    return result.token;
  }

  /**
   * Perform system admin challenge/response auth and return a JWT token.
   */
  private async authenticateAsSystemAdmin(
    baseUrl: string,
    adminUser: PrivateUserId,
    adminPassword: string,
  ): Promise<string> {
    const subtle = this.cryptoAdapter.getSubtle();

    // Decrypt the admin's signing private key
    const signingKeyBuffer = await this.decryptPrivateKey(
      adminUser.userSigningKeyPair.privateKey as EncryptedPrivateKey,
      adminPassword,
      "signing",
    );
    const signingKey = await subtle.importKey(
      "pkcs8",
      signingKeyBuffer,
      { name: "Ed25519" },
      false,
      ["sign"],
    );

    // Step 1: Request challenge from server
    const challengeRes = await fetch(`${baseUrl}/system/auth/challenge`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: adminUser.username,
        publicsignkey: adminUser.userSigningKeyPair.publicKey,
      }),
    });

    if (!challengeRes.ok) {
      const errorBody = await challengeRes.text();
      throw new Error(
        `System admin challenge failed (HTTP ${challengeRes.status}): ${errorBody}`,
      );
    }

    const { challenge } = (await challengeRes.json()) as { challenge: string };

    // Step 2: Sign the challenge
    const messageBytes = authChallengeSigningBytes(challenge);
    const signatureBuffer = await subtle.sign(
      { name: "Ed25519" },
      signingKey,
      messageBytes,
    );
    const signatureBase64 = this.uint8ArrayToBase64(new Uint8Array(signatureBuffer));

    // Step 3: Authenticate
    const authRes = await fetch(`${baseUrl}/system/auth/authenticate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ challenge, signature: signatureBase64 }),
    });

    if (!authRes.ok) {
      const errorBody = await authRes.text();
      throw new Error(
        `System admin authentication failed (HTTP ${authRes.status}): ${errorBody}`,
      );
    }

    const result = (await authRes.json()) as {
      success: boolean;
      token?: string;
      error?: string;
    };
    if (!result.success || !result.token) {
      throw new Error(
        `System admin authentication failed: ${result.error || "unknown error"}`,
      );
    }

    return result.token;
  }

  /**
   * Create a remote store connected to a MindooDB server, ready for sync.
   */
  async connectToServer(
    serverUrl: string,
    dbId: string,
    storeKind: StoreKind = StoreKind.docs,
    options?: ConnectToServerOptions,
  ): Promise<ContentAddressedStore> {
    const validDbId = validateDatabaseId(dbId, "dbId");

    // Runs for every store of every sync: DEBUG, not INFO.
    this.logger.debug(`Connecting to server: ${serverUrl}, db: ${validDbId}, storeKind: ${storeKind}`);

    const normalizedServerUrl = serverUrl.replace(/\/$/, "");
    const irohTarget = this.resolveIrohDial(serverUrl, options);
    const cacheKey = `${normalizedServerUrl}::${validDbId}::${storeKind}${irohTarget ? `::iroh:${irohTarget.ticket}` : ""}${
      options?.authAs ? `::as:${options.authAs.signingPublicKey.replace(/\s+/g, "")}` : ""
    }`;
    const cachedStore = this.remoteStoreCache.get(cacheKey);
    if (cachedStore) {
      this.logger.debug(`Reusing cached remote store for ${normalizedServerUrl}, db: ${validDbId}`);
      return cachedStore;
    }

    const remoteStorePromise = (async () => {
      // Lazy-import network modules to avoid circular dependencies and keep core lightweight
      const ClientNetworkContentAddressedStore = namedExport<
        typeof import("../appendonlystores/network/ClientNetworkContentAddressedStore.js").ClientNetworkContentAddressedStore
      >(await import("../appendonlystores/network/ClientNetworkContentAddressedStore.js"), "ClientNetworkContentAddressedStore");

      const transport = irohTarget
        ? new (namedExport<typeof import("./appendonlystores/network/IrohNetworkTransport.js").IrohNetworkTransport>(
            await import("./appendonlystores/network/IrohNetworkTransport.js"),
            "IrohNetworkTransport",
          ))(
            irohTarget.io,
            irohTarget.ticket,
            {
              tenantId: this.tenantId,
              dbId: validDbId,
              storeKind,
            },
          )
        : new (namedExport<typeof import("../appendonlystores/network/HttpTransport.js").HttpTransport>(
            await import("../appendonlystores/network/HttpTransport.js"),
            "HttpTransport",
          ))(
            {
              baseUrl: `${normalizedServerUrl}/${this.tenantId}`,
              tenantId: this.tenantId,
              dbId: validDbId,
              storeKind,
            },
            this.logger.createChild("HttpTransport"),
          );

      // Get the current user's decrypted signing key (or the override's)
      const authAs = options?.authAs;
      const signingKey = authAs ? authAs.signingKey : await this.getDecryptedSigningKey();

      // Get the current user's decrypted RSA encryption private key (for decrypting entries)
      const decryptedEncryptionKey = authAs ? authAs.encryptionKey : await this.getDecryptedEncryptionKey();

      // Create the client network store. Pass the device signing public key so
      // auth challenges can identify this specific device on multi-device grants.
      const store = new ClientNetworkContentAddressedStore(
        validDbId,
        storeKind,
        transport,
        this.cryptoAdapter,
        authAs ? (authAs.username ?? `$adminkey:${authAs.signingPublicKey.replace(/\s+/g, "")}`) : this.currentUser.username,
        signingKey,
        decryptedEncryptionKey,
        this.logger.createChild(`ClientNetworkStore:${validDbId}:${storeKind}`),
        authAs ? authAs.signingPublicKey : this.currentUser.userSigningKeyPair.publicKey,
      );

      this.logger.debug(`Connected to server for db "${validDbId}"`);

      return store;
    })();

    this.remoteStoreCache.set(cacheKey, remoteStorePromise);
    try {
      return await remoteStorePromise;
    } catch (error) {
      this.remoteStoreCache.delete(cacheKey);
      throw error;
    }
  }

  /**
   * Internal method to get the decrypted signing key for the current user.
   * Protected so that connectToServer() helper and subclasses can access it.
   */
  protected async getDecryptedSigningKey(): Promise<CryptoKey> {
    // Use cached signing key if available
    if (this.decryptedUserSigningKeyCache) {
      return this.decryptedUserSigningKeyCache;
    }

    // Decrypt the user's signing private key
    const decryptedKeyBuffer = await this.decryptPrivateKey(
      this.currentUser.userSigningKeyPair.privateKey,
      this.currentUserPassword,
      "signing"
    );

    const subtle = this.cryptoAdapter.getSubtle();

    // Import the decrypted key as an Ed25519 private key
    const cryptoKey = await subtle.importKey(
      "pkcs8",
      decryptedKeyBuffer,
      {
        name: "Ed25519",
      },
      false, // not extractable
      ["sign"]
    );

    this.decryptedUserSigningKeyCache = cryptoKey;
    return cryptoKey;
  }

  /**
   * Internal method to get the decrypted RSA encryption private key for the current user.
   * Used by connectToServer() to create the network store.
   */
  private async getDecryptedEncryptionKey(): Promise<CryptoKey> {
    if (this.decryptedUserEncryptionKeyCache) {
      return this.decryptedUserEncryptionKeyCache;
    }

    const decryptedKeyBuffer = await this.decryptPrivateKey(
      this.currentUser.userEncryptionKeyPair.privateKey,
      this.currentUserPassword,
      "encryption"
    );

    const subtle = this.cryptoAdapter.getSubtle();

    const cryptoKey = await subtle.importKey(
      "pkcs8",
      decryptedKeyBuffer,
      {
        name: "RSA-OAEP",
        hash: "SHA-256",
      },
      false,
      ["decrypt"]
    );

    this.decryptedUserEncryptionKeyCache = cryptoKey;
    return cryptoKey;
  }

  /**
   * Inject an already-unlocked RSA-OAEP encryption private key for the current
   * user, priming the same cache {@link getDecryptedEncryptionKey} uses. Hosts
   * that create the tenant password-less (e.g. Haven, which holds the unlocked
   * key in its session rather than a password) call this so SDK-driven KeyBag
   * reconcile can unwrap pushed key versions (docs/accesscontrol.md §13).
   */
  setSessionEncryptionKey(cryptoKey: CryptoKey): void {
    this.decryptedUserEncryptionKeyCache = cryptoKey;
  }

  /**
   * The RSA-OAEP encryption private key used by KeyBag reconcile to unwrap
   * pushed key versions. Returns the injected/cached session key when present,
   * else derives it from the current user password. Returns `null` when neither
   * is available (a locked, password-less host) so reconcile can skip its import
   * pass without throwing — the revoke pass needs no key and still runs.
   */
  async getEncryptionPrivateKeyForReconcile(): Promise<CryptoKey | null> {
    if (this.decryptedUserEncryptionKeyCache) {
      return this.decryptedUserEncryptionKeyCache;
    }
    try {
      return await this.getDecryptedEncryptionKey();
    } catch (error) {
      this.logger.debug(
        `getEncryptionPrivateKeyForReconcile: no encryption key available (locked host): ${error}`,
      );
      return null;
    }
  }

  /**
   * Internal method to decrypt a private key using password-based key derivation.
   * Protected so that BaseMindooTenantDirectory can access it.
   * 
   * @param encryptedKey The encrypted private key
   * @param password The password to decrypt the key
   * @param saltString The salt string for key derivation (e.g., "signing", "encryption", "administration", keyId)
   *                   This is combined with the encryptedKey.salt for additional security
   * @returns The decrypted private key as ArrayBuffer
   */
  public async decryptPrivateKey(
    encryptedKey: EncryptedPrivateKey,
    password: string,
    saltString: string
  ): Promise<ArrayBuffer> {
    if (this.decryptedKeyReuse) {
      // Inside withDecryptedKeyReuse: the same key object, password and salt
      // decrypt to the same bytes, so the PBKDF2 run is shared. A wrong
      // password is its own cache entry and fails like before.
      let byKey = this.decryptedKeyReuse.get(encryptedKey);
      if (!byKey) {
        byKey = new Map();
        this.decryptedKeyReuse.set(encryptedKey, byKey);
      }
      const cacheKey = `${saltString}\u0000${password}`;
      let pending = byKey.get(cacheKey);
      if (!pending) {
        pending = this.decryptPrivateKeyUncached(encryptedKey, password, saltString);
        byKey.set(cacheKey, pending);
        pending.catch(() => byKey!.delete(cacheKey));
      }
      return (await pending).slice(0);
    }
    return this.decryptPrivateKeyUncached(encryptedKey, password, saltString);
  }

  /**
   * Shares private key decryption (PBKDF2, the dominant cost of an admin
   * operation) between all calls made while `fn` runs, e.g. a batch of
   * user registrations signed with the same administration key. Checks are
   * unchanged: every caller still passes key and password, a different
   * password is decrypted on its own, and signatures are still verified
   * against the claimed public key. The decrypted keys are dropped when the
   * last open scope ends.
   */
  async withDecryptedKeyReuse<T>(fn: () => Promise<T>): Promise<T> {
    if (this.decryptedKeyReuseScopes++ === 0) {
      this.decryptedKeyReuse = new WeakMap();
    }
    try {
      return await fn();
    } finally {
      if (--this.decryptedKeyReuseScopes === 0) {
        this.decryptedKeyReuse = null;
      }
    }
  }

  private async decryptPrivateKeyUncached(
    encryptedKey: EncryptedPrivateKey,
    password: string,
    saltString: string
  ): Promise<ArrayBuffer> {
    // Do NOT log the password length or KDF iteration count (audit, Medium:
    // sensitive debug logging) — both narrow an offline cracking search space.
    this.logger.debug(`decryptPrivateKey: Starting decryption (keyCategory: ${saltString})`);
    this.logger.debug(`decryptPrivateKey: Delegating PBKDF2 + AES-GCM work to shared helper`);
    try {
      const decrypted = await decryptPrivateKeyWithPassword(
        this.cryptoAdapter,
        encryptedKey,
        password,
        saltString,
      );
      this.logger.debug(`decryptPrivateKey: Successfully decrypted, result length: ${decrypted.byteLength} bytes`);
      return decrypted;
    } catch (error) {
      this.logger.error(`decryptPrivateKey: Error during decryption:`, error);
      this.logger.error(`decryptPrivateKey: Error details:`, {
        errorName: error instanceof Error ? error.name : typeof error,
        errorMessage: error instanceof Error ? error.message : String(error),
        iterations: encryptedKey.iterations,
        saltString,
      });
      throw error;
    }
  }

  /**
   * Helper method to convert base64 string to Uint8Array
   * Protected so that BaseMindooTenantDirectory can access it.
   */
  protected base64ToUint8Array(base64: string): Uint8Array {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }

  /**
   * Helper method to convert Uint8Array to base64 string
   * Protected so that BaseMindooTenantDirectory can access it.
   */
  public uint8ArrayToBase64(bytes: Uint8Array): string {
    let binary = "";
    for (let i = 0; i < bytes.length; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary);
  }

  /**
   * Helper method to convert PEM format to ArrayBuffer
   * Removes PEM headers/footers and decodes base64 content
   * Public so that MindooDocSigner and other utilities can use it.
   */
  public pemToArrayBuffer(pem: string): ArrayBuffer {
    // Remove PEM headers and footers
    const pemHeader = "-----BEGIN PUBLIC KEY-----";
    const pemFooter = "-----END PUBLIC KEY-----";
    
    let base64 = pem
      .replace(pemHeader, "")
      .replace(pemFooter, "")
      .replace(/\s/g, ""); // Remove all whitespace (newlines, spaces, etc.)

    // Decode base64 to binary string
    const binary = atob(base64);
    
    // Convert binary string to Uint8Array
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    
    return bytes.buffer;
  }

  // ============================================================================
  // Attachment Encryption Methods
  // ============================================================================

  /**
   * Encryption mode byte values for attachment payloads.
   * 0x00 = Random IV (more secure, no deduplication)
   * 0x01 = Deterministic IV (enables deduplication, reveals identical content)
   */
  protected static readonly ENCRYPTION_MODE_RANDOM = 0x00;
  protected static readonly ENCRYPTION_MODE_DETERMINISTIC = 0x01;

  /**
   * Check whether the symmetric key for the given key ID is available in the KeyBag.
   * This is a lightweight probe that does not perform any crypto operations.
   * 
   * @param decryptionKeyId The key ID ("default" or a named key ID)
   * @returns true if the key can be resolved, false otherwise
   */
  async hasDecryptionKey(decryptionKeyId: string): Promise<boolean> {
    if (isSealedKeyId(decryptionKeyId)) {
      return (this.sealedGenerations.get(decryptionKeyId)?.length ?? 0) > 0;
    }
    try {
      await this.getSymmetricKey(decryptionKeyId);
      return true;
    } catch (error) {
      if (error instanceof SymmetricKeyNotFoundError) {
        return false;
      }
      throw error;
    }
  }

  /**
   * Stable fingerprint of the doc-type keys this tenant currently has
   * access to, delegating to {@link KeyBag.getDocKeyFingerprint} scoped
   * to this tenant. Persisted by {@link BaseMindooDB} alongside its cache
   * checkpoint so warm starts can skip a full metadata scan when the
   * KeyBag composition has not changed.
   */
  async getDocKeyFingerprint(): Promise<string> {
    return this.keyBag.getDocKeyFingerprint(this.tenantId);
  }

  /**
   * Remove a **named** document key from the local KeyBag. Refuses to delete
   * `$publicinfos` (required for directory access). The tenant `default` key
   * may be removed when a key-distribution `pullfrom` revokes content access.
   * Returns true if a key was removed.
   */
  async removeNamedDecryptionKey(decryptionKeyId: string): Promise<boolean> {
    if (decryptionKeyId === PUBLIC_INFOS_KEY_ID) {
      this.logger.debug(`removeNamedDecryptionKey: refusing to delete the public-infos key`);
      return false;
    }
    try {
      await this.keyBag.deleteKey("doc", this.tenantId, decryptionKeyId);
      this.invalidateDecryptedKeyCaches();
      return true;
    } catch (error) {
      this.logger.warn(`removeNamedDecryptionKey: failed to delete key ${decryptionKeyId}: ${error}`);
      return false;
    }
  }

  /**
   * Reconcile the local KeyBag against the directory head for the current user
   * (docs/accesscontrol.md §13). SDK-driven so standalone apps using the
   * `mindoodb` package get key distribution/revocation automatically after a
   * directory sync — not just the Haven UI. Two independent passes:
   *
   *  - **Revoke (no key required):** bulk-remove every revoked key id (from the
   *    directory head cache) from the bag. Idempotent and a no-op when the bag
   *    does not hold the key, so it also re-cleans a restored older KeyBag
   *    backup on every run. The `deleteKey` mutation drives visibility
   *    reconciliation (forgetting now-inaccessible docs) and emits
   *    `keyBag.onChanges` so the host can persist the cleaned bag.
   *  - **Import (needs the encryption private key):** unwrap and merge the key
   *    versions pushed to this user. Skipped with a debug log when the host is
   *    locked (no session key / password); the revoke pass still ran.
   *
   * Best-effort and idempotent; safe to call on every directory bring-up / pull.
   * Returns the key ids imported and removed.
   */
  async reconcileKeyDistributionsForCurrentUser(): Promise<{
    imported: string[];
    removed: string[];
    /** Registered username adopted from grant details after importing `default`. */
    adoptedUsername?: string;
  }> {
    const username = this.currentUser.username;
    const directory = await this.openDirectory();
    const removed: string[] = [];
    const imported: string[] = [];

    // Revoke pass — no key, no comparison, idempotent. Prefer signing-key
    // lookup when the local username is empty (nameless device bootstrap).
    let revokedIds: string[] = [];
    try {
      if (
        !username.trim() &&
        typeof directory.getRevokedDecryptionKeyIdsForSigningKey === "function"
      ) {
        revokedIds = await directory.getRevokedDecryptionKeyIdsForSigningKey(
          this.currentUser.userSigningKeyPair.publicKey,
        );
      } else if (typeof directory.getRevokedDecryptionKeyIdsForUser === "function") {
        revokedIds = await directory.getRevokedDecryptionKeyIdsForUser(username);
      }
    } catch (error) {
      this.logger.warn(
        `reconcileKeyDistributionsForCurrentUser: revoked-id lookup failed: ${error}`,
      );
    }
    for (const keyId of revokedIds) {
      if (await this.removeNamedDecryptionKey(keyId)) {
        removed.push(keyId);
      }
    }

    // Import pass — sources the encryption private key from this tenant. The
    // directory exposes this only via the internal KeyBagReconciler contract,
    // so the key is never passed across the public directory API.
    const reconciler = directory as unknown as Partial<KeyBagReconciler>;
    if (typeof reconciler.reconcileImportedKeysForCurrentUser === "function") {
      try {
        const result = await reconciler.reconcileImportedKeysForCurrentUser(username);
        imported.push(...result.imported);
        for (const id of result.removed) {
          if (!removed.includes(id)) removed.push(id);
        }
      } catch (error) {
        this.logger.warn(
          `reconcileKeyDistributionsForCurrentUser: import pass failed: ${error}`,
        );
      }
    }

    let adoptedUsername: string | undefined;
    if (
      imported.includes(DEFAULT_TENANT_KEY_ID) ||
      imported.includes("default")
    ) {
      adoptedUsername = await this.adoptRegisteredUsernameFromGrant(directory);
    }

    return { imported, removed, ...(adoptedUsername ? { adoptedUsername } : {}) };
  }

  /**
   * After importing the tenant `default` key, decrypt grant `user_details` and
   * adopt the registered username so local identity matches the directory
   * (same outcome as join-response `username`).
   */
  private async adoptRegisteredUsernameFromGrant(
    directory: MindooTenantDirectory,
  ): Promise<string | undefined> {
    try {
      if (typeof directory.getUserBySigningPublicKey !== "function") return undefined;
      const lookup = await directory.getUserBySigningPublicKey(
        this.currentUser.userSigningKeyPair.publicKey,
      );
      const registered =
        (typeof lookup?.details?.username === "string" && lookup.details.username.trim()) ||
        (typeof lookup?.username === "string" &&
        lookup.username.trim() &&
        // Server-side lookups return username_hash when details are opaque;
        // only adopt cleartext names (contain '/' for DN form, or non-hex).
        (lookup.username.includes("/") || !/^[a-f0-9]{64}$/i.test(lookup.username))
          ? lookup.username.trim()
          : "");
      if (!registered || registered === this.currentUser.username) return undefined;
      this.logger.info(
        `Adopting registered username "${registered}" (was "${this.currentUser.username}")`,
      );
      this.currentUser = { ...this.currentUser, username: registered };
      return registered;
    } catch (error) {
      this.logger.debug(`adoptRegisteredUsernameFromGrant failed: ${error}`);
      return undefined;
    }
  }

  /**
   * Single-flight, best-effort wrapper around
   * {@link reconcileKeyDistributionsForCurrentUser} for the run-always trigger
   * (docs/accesscontrol.md §13). Fired on directory bring-up and after every
   * directory pull. Never throws: a reconcile error is logged and swallowed.
   * Resolves after a run that started after this call.
   */
  async reconcileKeyDistributionsForCurrentUserSafe(): Promise<void> {
    await this.keyDistributionReconcile.run();
  }

  /**
   * Export **all** stored versions of a document key for an admin-blind key
   * delivery (read-side key push). A rotated key keeps multiple versions in the
   * KeyBag and decryption tries them all, so a delivery must carry every version
   * - otherwise the recipient could not read documents encrypted under an
   * earlier version. Each entry pairs the raw key bytes with the version's
   * `createdAt` (used as `keyVersionCreatedAt`); versions are newest-first.
   * Returns null when the caller's KeyBag lacks the key. Only a key-holder can
   * run this — never the admin who later publishes the wrapped bytes.
   */
  async exportDecryptionKeyForDelivery(
    decryptionKeyId: string,
  ): Promise<Array<{ bytes: Uint8Array; keyVersionCreatedAt: number }> | null> {
    const id = decryptionKeyId === "default" ? DEFAULT_TENANT_KEY_ID : decryptionKeyId;
    const versions = await this.keyBag.getAllKeyVersions("doc", this.tenantId, id);
    if (versions.length === 0) {
      return null;
    }
    return versions.map((v) => ({ bytes: v.key, keyVersionCreatedAt: v.createdAt ?? 0 }));
  }

  /**
   * Import a delivered document key into the local KeyBag (read-side key push,
   * recipient side). Writing the key triggers the existing KeyBag change
   * listener -> {@link reconcileKeyBagChanges} -> per-database reveal-on-add, so
   * documents encrypted with it surface automatically. Idempotent: a key
   * version with the same `keyVersionCreatedAt` is not duplicated.
   */
  async importDeliveredDecryptionKey(
    keyId: string,
    bytes: Uint8Array,
    keyVersionCreatedAt: number,
  ): Promise<void> {
    await this.importDeliveredDecryptionKeyVersions(keyId, [{ bytes, keyVersionCreatedAt }]);
  }

  /**
   * Import several delivered versions of one document key at once (read-side key
   * push, recipient side). Each version absent from the KeyBag (matched by
   * `keyVersionCreatedAt`) is added; already-present versions are skipped so the
   * call is idempotent. Caches are invalidated and reveal-on-add reconciliation
   * runs once, after all new versions are written. Returns the number of
   * versions actually imported.
   */
  async importDeliveredDecryptionKeyVersions(
    keyId: string,
    versions: Array<{ bytes: Uint8Array; keyVersionCreatedAt: number }>,
  ): Promise<number> {
    const id = keyId === "default" ? DEFAULT_TENANT_KEY_ID : keyId;
    const scopedKeyId = `doc:${this.tenantId}:${id}`;
    const existing = await this.keyBag.listKeyDetails();
    const haveStamps = new Set(
      existing.filter((d) => d.scopedKeyId === scopedKeyId).map((d) => d.createdAt ?? 0),
    );
    let importedCount = 0;
    for (const version of versions) {
      if (haveStamps.has(version.keyVersionCreatedAt)) {
        this.logger.debug(`importDeliveredDecryptionKeyVersions: ${keyId}@${version.keyVersionCreatedAt} already present`);
        continue;
      }
      await this.keyBag.set("doc", this.tenantId, id, version.bytes, version.keyVersionCreatedAt || undefined);
      haveStamps.add(version.keyVersionCreatedAt);
      importedCount++;
    }
    if (importedCount > 0) {
      this.invalidateDecryptedKeyCaches();
      await this.reconcileKeyBagChanges();
    }
    return importedCount;
  }

  /** SHA-256 hex of raw key bytes — the stable version fingerprint used by key distribution. */
  async fingerprintKeyBytes(bytes: Uint8Array): Promise<string> {
    const subtle = this.getCryptoAdapter().getSubtle();
    const digest = await subtle.digest("SHA-256", bytes as unknown as BufferSource);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }

  /**
   * All stored versions of a document key with their raw bytes, `createdAt`, and
   * SHA-256 fingerprint (newest first). The source of truth for a key
   * distribution's `keyVersions` manifest and per-device wrapping. Empty when the
   * caller's KeyBag lacks the key.
   */
  async fingerprintKeyVersions(
    keyId: string,
  ): Promise<Array<{ bytes: Uint8Array; createdAt: number; fingerprint: string }>> {
    const id = keyId === "default" ? DEFAULT_TENANT_KEY_ID : keyId;
    const versions = await this.keyBag.getAllKeyVersions("doc", this.tenantId, id);
    const result: Array<{ bytes: Uint8Array; createdAt: number; fingerprint: string }> = [];
    for (const v of versions) {
      result.push({
        bytes: v.key,
        createdAt: v.createdAt ?? 0,
        fingerprint: await this.fingerprintKeyBytes(v.key),
      });
    }
    return result;
  }

  /**
   * Remove exactly the key versions of `keyId` whose raw-bytes fingerprint is in
   * `fingerprints` (version-scoped `pullfrom` revocation). Versions obtained
   * elsewhere — i.e. not in the distribution manifest — survive. Refuses
   * `$publicinfos` (directory access). The tenant `default` key may be version-
   * revoked via key distribution. The KeyBag change feed triggers visibility
   * reconciliation (scope purge when nothing remains).
   * Returns the number of versions removed.
   */
  async removeDecryptionKeyVersionsByFingerprint(
    keyId: string,
    fingerprints: string[],
  ): Promise<number> {
    if (keyId === PUBLIC_INFOS_KEY_ID) {
      this.logger.debug(`removeDecryptionKeyVersionsByFingerprint: refusing protected key ${keyId}`);
      return 0;
    }
    const target = new Set(fingerprints);
    if (target.size === 0) return 0;
    const id = keyId === "default" ? DEFAULT_TENANT_KEY_ID : keyId;
    let removed = 0;
    // Re-read versions each pass: deleteKeyVersion is index-based against the
    // current sorted list, which shifts as entries are removed.
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const versions = await this.keyBag.getAllKeyVersions("doc", this.tenantId, id);
      let removedThisPass = false;
      for (let index = 0; index < versions.length; index++) {
        const fp = await this.fingerprintKeyBytes(versions[index].key);
        if (target.has(fp)) {
          await this.keyBag.deleteKeyVersion("doc", this.tenantId, id, index);
          removed++;
          removedThisPass = true;
          break;
        }
      }
      if (!removedThisPass) break;
    }
    if (removed > 0) {
      this.invalidateDecryptedKeyCaches();
      await this.reconcileKeyBagChanges();
    }
    return removed;
  }

  /** Clear in-memory decrypted-key caches after a KeyBag mutation. */
  private invalidateDecryptedKeyCaches(): void {
    this.decryptedTenantKeyCache = undefined;
    this.keyedHashKeyCache.clear();
  }

  /**
   * Get the symmetric key for a given key ID.
   * This is a protected helper method that can be used by subclasses.
   * 
   * @param decryptionKeyId The key ID ("default" or a named key ID)
   * @returns The decrypted symmetric key bytes
   */
  protected async getSymmetricKey(decryptionKeyId: string): Promise<Uint8Array> {
    if (isSealedKeyId(decryptionKeyId)) {
      const generations = this.sealedGenerations.get(decryptionKeyId);
      if (!generations?.length) {
        throw new SymmetricKeyNotFoundError(decryptionKeyId);
      }
      return generations[0];
    }
    if (decryptionKeyId === "default") {
      // Use cached tenant encryption key if available
      if (this.decryptedTenantKeyCache) {
        return this.decryptedTenantKeyCache;
      }
      const tenantKey = await this.keyBag.get("doc", this.tenantId, DEFAULT_TENANT_KEY_ID);
      if (!tenantKey) {
        throw new SymmetricKeyNotFoundError(`doc:${this.tenantId}:${DEFAULT_TENANT_KEY_ID}`);
      }
      const symmetricKey = tenantKey;
      this.decryptedTenantKeyCache = symmetricKey;
      return symmetricKey;
    } else {
      // Get the decrypted key from KeyBag
      const decryptedKey = await this.keyBag.get("doc", this.tenantId, decryptionKeyId);
      if (!decryptedKey) {
        throw new SymmetricKeyNotFoundError(decryptionKeyId);
      }
      return decryptedKey;
    }
  }

  /**
   * Configuration method that determines whether to use deterministic encryption for attachments.
   * Subclasses can override this to change the default behavior.
   * 
   * When true (default):
   * - Same plaintext + same key = same ciphertext (enables deduplication)
   * - Reveals when identical content is stored
   * 
   * When false:
   * - Each encryption produces unique ciphertext
   * - No deduplication possible
   * - More secure for sensitive content
   * 
   * @returns True to use deterministic encryption, false for random IV
   */
  protected usesDeterministicAttachmentEncryption(): boolean {
    return true; // Default: enable deduplication
  }

  /**
   * Encrypt an attachment payload with the appropriate encryption mode.
   * Uses mode prefix format: [mode byte][IV (12 bytes)][encrypted data + tag]
   * 
   * For deterministic mode (0x01), the IV is derived from SHA-256(plaintext)[:12]
   * For random mode (0x00), the IV is randomly generated
   * 
   * @param payload The plaintext attachment data
   * @param decryptionKeyId The key ID for encryption
   * @returns The encrypted payload with mode prefix
   */
  async encryptAttachmentPayload(
    payload: Uint8Array,
    decryptionKeyId: string
  ): Promise<Uint8Array> {
    this.logger.debug(`Encrypting attachment payload with key: ${decryptionKeyId}`);
    
    const symmetricKey = await this.getSymmetricKey(decryptionKeyId);
    const subtle = this.cryptoAdapter.getSubtle();
    const randomValues = this.cryptoAdapter.getRandomValues.bind(this.cryptoAdapter);
    
    // Import the symmetric key
    const keyArray = new Uint8Array(symmetricKey);
    const cryptoKey = await subtle.importKey(
      "raw",
      keyArray.buffer,
      { name: "AES-GCM" },
      false,
      ["encrypt"]
    );

    // Determine encryption mode and generate IV accordingly
    const useDeterministic = this.usesDeterministicAttachmentEncryption();
    const mode = useDeterministic 
      ? BaseMindooTenant.ENCRYPTION_MODE_DETERMINISTIC 
      : BaseMindooTenant.ENCRYPTION_MODE_RANDOM;
    
    let iv: Uint8Array;
    if (useDeterministic) {
      // Deterministic IV: derive from plaintext hash
      // IV = SHA-256(plaintext)[:12]
      const payloadBuffer = payload.buffer.slice(
        payload.byteOffset, 
        payload.byteOffset + payload.byteLength
      ) as ArrayBuffer;
      const hashBuffer = await subtle.digest("SHA-256", payloadBuffer);
      iv = new Uint8Array(hashBuffer).slice(0, 12);
      this.logger.debug(`Using deterministic IV derived from content hash`);
    } else {
      // Random IV
      iv = new Uint8Array(12);
      randomValues(iv);
      this.logger.debug(`Using random IV`);
    }

    // Encrypt the payload
    const payloadArray = new Uint8Array(payload);
    const encrypted = await subtle.encrypt(
      {
        name: "AES-GCM",
        iv: iv as BufferSource,
        tagLength: 128,
      },
      cryptoKey,
      payloadArray
    );

    // Combine: mode byte (1) + IV (12) + encrypted data
    const encryptedArray = new Uint8Array(encrypted);
    const result = new Uint8Array(1 + 12 + encryptedArray.length);
    result[0] = mode;
    result.set(iv, 1);
    result.set(encryptedArray, 13);

    this.logger.debug(`Encrypted attachment (mode=${mode}, ${payload.length} -> ${result.length} bytes)`);
    return result;
  }

  /**
   * Decrypt an attachment payload that was encrypted with encryptAttachmentPayload.
   * Reads the mode prefix to determine which decryption method to use.
   * 
   * @param encryptedPayload The encrypted payload with mode prefix
   * @param decryptionKeyId The key ID for decryption
   * @returns The decrypted plaintext
   */
  async decryptAttachmentPayload(
    encryptedPayload: Uint8Array,
    decryptionKeyId: string
  ): Promise<Uint8Array> {
    this.logger.debug(`Decrypting attachment payload with key: ${decryptionKeyId}`);
    
    if (encryptedPayload.length < 13) {
      throw new Error("Invalid encrypted attachment payload: too short");
    }

    // Read mode byte
    const mode = encryptedPayload[0];
    if (mode !== BaseMindooTenant.ENCRYPTION_MODE_RANDOM && 
        mode !== BaseMindooTenant.ENCRYPTION_MODE_DETERMINISTIC) {
      throw new Error(`Invalid encryption mode: ${mode}`);
    }
    this.logger.debug(`Decrypting attachment with mode=${mode}`);

    // Extract IV (bytes 1-12)
    const iv = encryptedPayload.slice(1, 13);
    
    // Extract ciphertext (bytes 13 onwards)
    const ciphertext = encryptedPayload.slice(13);

    // Try every stored version of the key (newest first) so attachments
    // encrypted under an earlier rotation of the key still decrypt.
    const candidates = await this.getDecryptionKeyCandidates(decryptionKeyId);
    if (candidates.length === 0) {
      throw new SymmetricKeyNotFoundError(
        decryptionKeyId === "default" ? `doc:${this.tenantId}:${DEFAULT_TENANT_KEY_ID}` : decryptionKeyId,
      );
    }
    const subtle = this.cryptoAdapter.getSubtle();
    let lastError: unknown = undefined;
    for (const symmetricKey of candidates) {
      try {
        const cryptoKey = await subtle.importKey(
          "raw",
          new Uint8Array(symmetricKey).buffer,
          { name: "AES-GCM" },
          false,
          ["decrypt"],
        );
        const decrypted = await subtle.decrypt(
          {
            name: "AES-GCM",
            iv: iv as BufferSource,
            tagLength: 128,
          },
          cryptoKey,
          ciphertext as BufferSource,
        );
        const result = new Uint8Array(decrypted);
        this.logger.debug(`Decrypted attachment (${encryptedPayload.length} -> ${result.length} bytes)`);
        return result;
      } catch (error) {
        lastError = error;
      }
    }
    this.logger.debug(`Attachment decrypt failed against all ${candidates.length} version(s) of key "${decryptionKeyId}"`);
    throw lastError ?? new SymmetricKeyNotFoundError(decryptionKeyId);
  }
}

/** The server's Ed25519 signing key (its witness key) from its server-info payload. */
function readServerSigningPublicKey(serverInfo: unknown): string | undefined {
  const key = (serverInfo as { signingPublicKey?: unknown } | null)?.signingPublicKey;
  return typeof key === "string" && key.length > 0 ? key : undefined;
}
