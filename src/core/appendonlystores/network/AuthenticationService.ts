import { issueAuthChallenge, verifyAuthChallengeSignature } from "../../crypto/AuthChallenge";
import type { CryptoAdapter } from "../../crypto/CryptoAdapter";
import type { MindooTenantDirectory } from "../../types";
import type {
  AuthChallenge,
  AuthResult,
  NetworkAuthTokenPayload,
} from "./types";
import { NetworkError, NetworkErrorType } from "./types";
import { Logger, MindooLogger, getDefaultLogLevel } from "../../logging";
import { guestDeviceRenewalBytes } from "../../guestTickets";
import { asFetchKeyCertificate, refuseFetchKeyCertificate, type FetchKeyCertificate } from "../../fetchkeys/FetchKeyCertificate";

/**
 * Sign-in of guest ticket keys (docs/accesscontrol.md §6.14), supplied by the
 * sync server: which ticket a key belongs to and whether it is usable, the PIN
 * check with its lock, and whether a guest token is still good. Kept as an
 * interface so the auth service stays independent of where the server keeps
 * the PIN counters.
 */
export interface GuestTicketAuthority {
  /** `known: false` for a key that is no ticket's; otherwise whether the ticket is usable now. */
  check(signingPublicKey: string): Promise<{ known: boolean; ok: boolean; ticketId?: string; reason?: string }>;
  /**
   * Checks the PIN (counting wrong ones, locking at the limit) and counts the sign-in.
   * With `rememberDevice` (a browser's ECDSA P-256 public key) and a ticket that
   * allows it, the browser may later renew without the PIN until `rememberedUntil`.
   */
  signIn(
    signingPublicKey: string,
    pin: string,
    options?: { rememberDevice?: string },
  ): Promise<
    | { ok: true; ticketId: string; rememberedUntil?: number }
    | { ok: false; reason: string; locked?: boolean; remainingPinAttempts?: number }
  >;
  /** A remembered browser's renewal without the PIN (its signature already checked). */
  renew?(
    signingPublicKey: string,
    deviceKey: string,
  ): Promise<{ ok: true; ticketId: string; rememberedUntil: number } | { ok: false; reason: string }>;
  /** Whether a token issued for `ticketId` is still good (ticket valid, not locked). */
  isActive(ticketId: string, signingPublicKey: string): Promise<boolean>;
}

/**
 * Sign-in of admitted guests (docs/accesscontrol.md §6.15): a member let the
 * guest's own key into a call. Supplied by the sync server.
 */
export interface GuestAdmissionAuthority {
  /** `known: false` for a key no admission names; otherwise whether the admission holds now. */
  check(signingPublicKey: string): Promise<{ known: boolean; ok: boolean; admissionId?: string; expiresAt?: number; reason?: string }>;
  /** Whether a token issued for `admissionId` is still good (not revoked, not expired). */
  isActive(admissionId: string, signingPublicKey: string): Promise<boolean>;
}

/** Longest accepted guest transport key (RSA SPKI PEM). */
const MAX_GUEST_ENCRYPTION_KEY_LENGTH = 4096;
/** Longest accepted remembered-device key (ECDSA P-256 SPKI PEM is about 180 characters). */
const MAX_GUEST_DEVICE_KEY_LENGTH = 1024;

/** What a guest sends with `authenticate` besides the ticket key's signature (§6.14). */
export interface GuestAuthenticateInput {
  /** The guest ticket's PIN. */
  pin?: string;
  /** RSA-OAEP SPKI PEM the server wraps read entries to (a guest has no grant). */
  encryptionPublicKey?: string;
  /** With the PIN: remember this browser's ECDSA P-256 public key (SPKI PEM), if the ticket allows it. */
  rememberDevice?: string;
  /** Instead of the PIN: a remembered browser's key and its signature (base64) over the challenge. */
  renew?: { devicePublicKey: string; deviceSignature: string };
}

/**
 * Authentication service for network sync operations.
 * 
 * Handles:
 * - Challenge generation (UUID v7)
 * - Signature verification using user's public signing key
 * - JWT token generation and validation
 * - User revocation checks
 * 
 * Security features:
 * - Single-use challenges prevent replay attacks
 * - Challenge expiration (5 minutes default)
 * - Token expiration (1 hour default)
 * - Revocation checks against tenant directory
 */
export class AuthenticationService {
  private cryptoAdapter: CryptoAdapter;
  private directory: MindooTenantDirectory;
  private tenantId: string;
  
  // In-memory challenge storage (in production, use a distributed cache)
  private challenges: Map<string, AuthChallenge> = new Map();

  /**
   * Hard cap on outstanding challenges (DoS guard). Challenges are unauthenticated
   * to create, so an attacker could otherwise flood this map and exhaust memory.
   * When the cap is reached we evict the oldest entries (insertion order) so a
   * flood cannot grow the map without bound; legitimate clients simply re-request.
   */
  private static readonly MAX_CHALLENGES = 10_000;
  
  // JWT signing secret (in production, should be securely managed)
  private jwtSecret: Uint8Array;
  
  // Configuration
  private challengeExpirationMs: number;
  private readonly acceptLegacyChallengeSignatures: boolean | undefined;
  private tokenExpirationMs: number;
  private guestTokenExpirationMs: number;
  private logger: Logger;
  private guestTickets?: GuestTicketAuthority;
  private guestAdmissions?: GuestAdmissionAuthority;

  constructor(
    cryptoAdapter: CryptoAdapter,
    directory: MindooTenantDirectory,
    tenantId: string,
    options?: {
      jwtSecret?: Uint8Array;
      challengeExpirationMs?: number;
      tokenExpirationMs?: number;
      /** Tokens of guest ticket sign-ins (§6.14); default 12 hours. The ticket is checked on every request anyway. */
      guestTokenExpirationMs?: number;
      logger?: Logger;
      /**
       * Accept a raw signature over a v2 challenge from clients that predate
       * the signing domain (see `crypto/AuthChallenge.ts`). Unset follows the
       * process policy (`setLegacyChallengeSignaturePolicy`), which defaults to true.
       */
      acceptLegacyChallengeSignatures?: boolean;
      /** Guest ticket sign-in (docs/accesscontrol.md §6.14); absent: guest keys are unknown keys. */
      guestTickets?: GuestTicketAuthority;
      /** Admitted guests in calls (§6.15); absent: their keys are unknown keys. */
      guestAdmissions?: GuestAdmissionAuthority;
    }
  ) {
    this.guestTickets = options?.guestTickets;
    this.guestAdmissions = options?.guestAdmissions;
    this.acceptLegacyChallengeSignatures = options?.acceptLegacyChallengeSignatures;
    this.cryptoAdapter = cryptoAdapter;
    this.directory = directory;
    this.tenantId = tenantId;
    
    // Generate random JWT secret if not provided
    this.jwtSecret = options?.jwtSecret || this.cryptoAdapter.getRandomValues(new Uint8Array(32));
    
    // Default: 5 minutes for challenge, 1 hour for token
    this.challengeExpirationMs = options?.challengeExpirationMs || 5 * 60 * 1000;
    this.tokenExpirationMs = options?.tokenExpirationMs || 60 * 60 * 1000;
    this.guestTokenExpirationMs = options?.guestTokenExpirationMs || 12 * 60 * 60 * 1000;
    this.logger =
      options?.logger ||
      new MindooLogger(getDefaultLogLevel(), `AuthenticationService:${tenantId}`, true);
  }

  /**
   * Generate a challenge for a user to sign.
   *
   * Note: the server cannot distinguish between a user whose access was explicitly
   * revoked and a user whose grant-access document simply has not been synced to
   * this server yet. In both cases the directory exposes no active grant document
   * and we return USER_REVOKED with a message that mentions both possibilities so
   * admins can diagnose the issue.
   *
   * The username is optional: a client may instead identify itself by its
   * device signing public key (`options.signingPublicKey`), in which case the
   * server resolves the grant by key and never needs the cleartext name.
   *
   * @param username The username requesting authentication (optional)
   * @param options.signingPublicKey The device signing public key (Ed25519, PEM)
   *        the client is identifying with, when no username is supplied
   * @returns The challenge string (UUID v7)
   * @throws NetworkError if user not found or has no active access grant
   */
  async generateChallenge(
    username?: string,
    options?: { signingPublicKey?: string; fetchKey?: unknown },
  ): Promise<string> {
    if (options?.fetchKey !== undefined) {
      return this.generateChallengeForFetchKey(options.fetchKey);
    }
    const signingPublicKey = options?.signingPublicKey;
    if (username) {
      return this.generateChallengeForUsername(username, signingPublicKey);
    }
    if (signingPublicKey) {
      return this.generateChallengeForKey(signingPublicKey);
    }
    throw new NetworkError(
      NetworkErrorType.USER_NOT_FOUND,
      `A username or signing public key is required to request a challenge.`,
    );
  }

  /** Username-based challenge (legacy path; the client still sends a username). */
  private async generateChallengeForUsername(
    username: string,
    signingPublicKey?: string,
  ): Promise<string> {
    this.logger.debug(`Generating challenge for user: ${username}`);

    // Check if user exists and is not revoked
    const userKeys = await this.directory.getUserPublicKeys(username);
    if (!userKeys) {
      // A revoked device may still need to authenticate far enough to learn it
      // must wipe (docs/accesscontrol.md §6.5). Allow the challenge if any of the
      // user's keys is the target of a remote-wipe directive.
      const universe = await this.getSigningKeyUniverse(username);
      if (universe.wipeRequested.length > 0) {
        return this.storeChallenge({ username, signingPublicKey });
      }
      // The name is unknown, but the key may be: a delegated admin key
      // (docs/accesscontrol.md §6.13) has no grant and no name on the server.
      if (signingPublicKey && typeof this.directory.getUserBySigningPublicKey === "function") {
        const lookup = await this.directory.getUserBySigningPublicKey(signingPublicKey);
        if (lookup) {
          return this.storeChallenge({ username: lookup.username, signingPublicKey });
        }
      }
      // Check if user was revoked or never existed
      const isRevoked = await this.directory.isUserRevoked(username);
      if (isRevoked) {
        throw new NetworkError(
          NetworkErrorType.USER_REVOKED,
          `User "${username}" has no active access grant for this tenant on this server. `
            + `The access may have been revoked, or the tenant's directory database may not have `
            + `been synced to this server yet. Ask the tenant administrator to sync the directory.`,
        );
      }
      throw new NetworkError(
        NetworkErrorType.USER_NOT_FOUND,
        `User "${username}" is not found in this server's tenant directory. `
          + `The user may not have been registered yet, or the tenant's directory database may `
          + `not have been synced to this server yet. Ask the tenant administrator to sync the directory.`,
      );
    }

    // Multi-device join: when the client names the device key it will sign with,
    // refuse the challenge early if that key is not yet on this server's grant.
    // Otherwise authenticate returns a misleading "Invalid signature" after the
    // client signs with a key the server only knows older siblings for.
    if (signingPublicKey) {
      const known = await this.candidateSigningKeys(username);
      if (!known.has(this.normalizeSigningPublicKey(signingPublicKey))) {
        const revokedMessage = await this.revokedDeviceMessage(username, signingPublicKey);
        if (revokedMessage) {
          throw new NetworkError(NetworkErrorType.USER_REVOKED, revokedMessage);
        }
        throw new NetworkError(
          NetworkErrorType.USER_NOT_FOUND,
          `This device's signing key is not yet in the tenant directory on this server for user "${username}". `
            + `After the administrator approved the join request, they must sync the directory database `
            + `to this server before the new device can connect.`,
        );
      }
    }

    const challenge = this.storeChallenge({ username, signingPublicKey });
    this.logger.debug(`Generated challenge for user ${username}: ${challenge}`);
    return challenge;
  }

  /**
   * Compare PEMs ignoring whitespace / line-ending differences between client
   * JSON transport and directory storage.
   */
  private normalizeSigningPublicKey(pem: string): string {
    return pem.replace(/\s+/g, "");
  }

  /** Active + wipe-targeted signing keys for `username` (legacy primary-key fallback). */
  private async candidateSigningKeys(username: string): Promise<Set<string>> {
    const universe = await this.getSigningKeyUniverse(username);
    const keys = new Set<string>();
    for (const pem of [...universe.active, ...universe.wipeRequested]) {
      keys.add(this.normalizeSigningPublicKey(pem));
    }
    if (keys.size === 0) {
      const userKeys = await this.directory.getUserPublicKeys(username);
      if (userKeys) keys.add(this.normalizeSigningPublicKey(userKeys.signingPublicKey));
    }
    return keys;
  }

  /**
   * Key-based challenge: the client identifies by its device signing public key
   * and the server resolves the grant without a cleartext username. The grant's
   * username (resolved from the directory) is recorded on the challenge so
   * downstream identity/wipe resolution keeps working.
   */
  private async generateChallengeForKey(signingPublicKey: string): Promise<string> {
    this.logger.debug(`Generating challenge for signing key`);

    if (typeof this.directory.getUserBySigningPublicKey === "function") {
      const lookup = await this.directory.getUserBySigningPublicKey(signingPublicKey);
      if (lookup) {
        // An entry in the lookup means the key is on an active grant.
        return this.storeChallenge({ username: lookup.username, signingPublicKey });
      }
    }

    // A guest ticket key (§6.14): signing in also needs the PIN.
    if (this.guestTickets) {
      const ticket = await this.guestTickets.check(signingPublicKey);
      if (ticket.known) {
        if (!ticket.ok) {
          throw new NetworkError(NetworkErrorType.USER_REVOKED, `Guest ticket: ${ticket.reason ?? "not usable"}`);
        }
        return this.storeChallenge({ signingPublicKey, guest: true });
      }
    }

    // An admitted guest's own key (§6.15).
    if (this.guestAdmissions) {
      const admission = await this.guestAdmissions.check(signingPublicKey);
      if (admission.known) {
        if (!admission.ok) {
          throw new NetworkError(NetworkErrorType.USER_REVOKED, `Guest: ${admission.reason ?? "not admitted"}`);
        }
        return this.storeChallenge({ signingPublicKey, guestAdmission: true });
      }
    }

    // No active grant for this key. It may still be the target of a remote-wipe
    // directive on a revoked grant; if the directory can resolve that, allow the
    // challenge so the device can learn it must wipe (§6.5).
    throw new NetworkError(
      NetworkErrorType.USER_NOT_FOUND,
      `No active access grant is known for the provided signing key on this server. `
        + `The access may have been revoked, or the tenant's directory database may not have `
        + `been synced to this server yet. Ask the tenant administrator to sync the directory.`,
    );
  }

  /**
   * Challenge for a fetch key (docs/network-sync-protocol.md §5.5.1): the
   * device that signed the certificate has to have access right now.
   */
  private async generateChallengeForFetchKey(sent: unknown): Promise<string> {
    const refused = (why: string) => new NetworkError(NetworkErrorType.USER_REVOKED, `Fetch key refused: ${why}`);
    const fetchKey = asFetchKeyCertificate(sent);
    if (!fetchKey) throw refused("the certificate is malformed");
    const why = await refuseFetchKeyCertificate(this.cryptoAdapter, fetchKey, this.tenantId);
    if (why) throw refused(why);
    if (!(await this.activeDeviceKey(fetchKey.deviceSigningPublicKey))) {
      throw refused("its device has no access on this server");
    }
    return this.storeChallenge({ fetchKey });
  }

  /**
   * The PEM of a device key as the directory has it, or null if the device is
   * not granted or has to be wiped. It learns of the latter with its own key.
   */
  private async activeDeviceKey(signingPublicKey: string): Promise<string | null> {
    if (typeof this.directory.getUserBySigningPublicKey !== "function") return null;
    const lookup = await this.directory.getUserBySigningPublicKey(signingPublicKey);
    if (!lookup) return null;
    const needle = this.normalizeSigningPublicKey(signingPublicKey);
    const isIt = (pem: string) => this.normalizeSigningPublicKey(pem) === needle;
    const universe = await this.getSigningKeyUniverse(lookup.username);
    return universe.wipeRequested.some(isIt) ? null : (universe.active.find(isIt) ?? null);
  }

  private async authenticateFetchKey(
    challenge: string,
    signature: Uint8Array,
    fetchKey: FetchKeyCertificate,
  ): Promise<AuthResult> {
    if (!(await this.verifySignature(challenge, signature, fetchKey.signingPublicKey))) {
      return { success: false, error: "Invalid signature" };
    }
    const deviceSigningKey = await this.activeDeviceKey(fetchKey.deviceSigningPublicKey);
    const remainingMs = fetchKey.expiresAt - Date.now();
    if (!deviceSigningKey || remainingMs <= 0) {
      return { success: false, error: "Fetch key refused: it has expired or its device has no access" };
    }
    const token = await this.generateToken(deviceSigningKey, {
      deviceSigningKey,
      fetchEncryptionPublicKey: fetchKey.encryptionPublicKey,
      expirationMs: Math.min(this.tokenExpirationMs, remainingMs),
    });
    this.logger.info("Authentication successful with a fetch key");
    return { success: true, token };
  }

  /** Persist a fresh challenge and return its string. */
  private storeChallenge(fields: {
    username?: string;
    signingPublicKey?: string;
    guest?: boolean;
    guestAdmission?: boolean;
    fetchKey?: FetchKeyCertificate;
  }): string {
    const challenge = issueAuthChallenge();
    const now = Date.now();
    const authChallenge: AuthChallenge = {
      challenge,
      createdAt: now,
      expiresAt: now + this.challengeExpirationMs,
      used: false,
    };
    if (fields.username) authChallenge.username = fields.username;
    if (fields.signingPublicKey) authChallenge.signingPublicKey = fields.signingPublicKey;
    if (fields.guest) authChallenge.guest = true;
    if (fields.guestAdmission) authChallenge.guestAdmission = true;
    if (fields.fetchKey) authChallenge.fetchKey = fields.fetchKey;
    this.challenges.set(challenge, authChallenge);
    this.cleanupExpiredChallenges();
    this.evictChallengesOverCap();
    return challenge;
  }

  /**
   * Authenticate a user by verifying their signed challenge.
   * 
   * @param challenge The challenge string
   * @param signature The Ed25519 signature of the challenge
   * @returns AuthResult with success status and JWT token
   */
  async authenticate(
    challenge: string,
    signature: Uint8Array,
    guest?: GuestAuthenticateInput,
  ): Promise<AuthResult> {
    this.logger.debug(`Authenticating challenge: ${challenge}`);
    
    // Get and validate challenge
    const authChallenge = this.challenges.get(challenge);
    if (!authChallenge) {
      this.logger.debug(`Challenge not found: ${challenge}`);
      return {
        success: false,
        error: "Challenge not found or expired",
      };
    }
    
    // Check if challenge is expired
    if (Date.now() > authChallenge.expiresAt) {
      this.logger.debug(`Challenge expired: ${challenge}`);
      this.challenges.delete(challenge);
      return {
        success: false,
        error: "Challenge expired",
      };
    }
    
    // Check if challenge was already used
    if (authChallenge.used) {
      this.logger.debug(`Challenge already used: ${challenge}`);
      return {
        success: false,
        error: "Challenge already used",
      };
    }
    
    // Mark challenge as used (single-use)
    authChallenge.used = true;

    if (authChallenge.fetchKey) {
      return this.authenticateFetchKey(challenge, signature, authChallenge.fetchKey);
    }
    if (authChallenge.guest && authChallenge.signingPublicKey) {
      return this.authenticateGuest(challenge, signature, authChallenge.signingPublicKey, guest);
    }
    if (authChallenge.guestAdmission && authChallenge.signingPublicKey) {
      return this.authenticateAdmittedGuest(challenge, signature, authChallenge.signingPublicKey);
    }
    
    const username = authChallenge.username;
    // Resolve the principal: a username (legacy) or the device signing key the
    // client identified with. When only the key is known, resolve its grant's
    // username so wipe/identity lookups (which key by username) keep working.
    let resolvedUsername = username;
    if (
      !resolvedUsername &&
      authChallenge.signingPublicKey &&
      typeof this.directory.getUserBySigningPublicKey === "function"
    ) {
      const lookup = await this.directory.getUserBySigningPublicKey(
        authChallenge.signingPublicKey,
      );
      resolvedUsername = lookup?.username;
    }
    const principalLabel = username ?? authChallenge.signingPublicKey ?? "unknown";

    // Build the set of candidate signing keys this device could be using: the
    // user's active (granted) keys plus any keys targeted for remote wipe
    // (§6.5). The wipe set lets a revoked-by-key-removal device authenticate
    // just far enough to receive the directive.
    const candidateKeys = resolvedUsername
      ? await this.candidateSigningKeys(resolvedUsername)
      : new Set<string>();
    // Key-based challenge with no resolvable grant: the only candidate is the
    // key the client identified with.
    if (candidateKeys.size === 0 && authChallenge.signingPublicKey) {
      candidateKeys.add(this.normalizeSigningPublicKey(authChallenge.signingPublicKey));
    }
    if (candidateKeys.size === 0) {
      this.logger.debug(`User not found or has no active access grant on this server: ${principalLabel}`);
      return {
        success: false,
        error:
          `User "${principalLabel}" is not found, or has no active access grant on this server. `
            + `The tenant's directory database may not have been synced to this server yet, `
            + `or the access was revoked.`,
      };
    }

    // Device named a key that is not on this server's grant (second-device join
    // before the admin synced the directory). Prefer this over "Invalid signature".
    const challengeKeyNorm = authChallenge.signingPublicKey
      ? this.normalizeSigningPublicKey(authChallenge.signingPublicKey)
      : undefined;
    if (challengeKeyNorm && !candidateKeys.has(challengeKeyNorm)) {
      this.logger.debug(
        `Device signing key not in grant on this server for: ${principalLabel}`,
      );
      const revokedMessage = resolvedUsername
        ? await this.revokedDeviceMessage(resolvedUsername, authChallenge.signingPublicKey!)
        : null;
      if (revokedMessage) {
        return { success: false, error: revokedMessage };
      }
      return {
        success: false,
        error:
          `This device's signing key is not yet in the tenant directory on this server for "${principalLabel}". `
            + `After the administrator approved the join request, they must sync the directory database `
            + `to this server before the new device can connect.`,
      };
    }

    // Find which candidate key produced the signature; that is the device's key.
    // verifySignature strips PEM framing/whitespace, so raw PEMs from the universe
    // (not only the normalized Set entries) are needed for importKey.
    const universeForVerify = resolvedUsername
      ? await this.getSigningKeyUniverse(resolvedUsername)
      : { active: [] as string[], wipeRequested: [] as string[] };
    const verifyPems: string[] = [...universeForVerify.active, ...universeForVerify.wipeRequested];
    if (verifyPems.length === 0 && resolvedUsername) {
      const userKeys = await this.directory.getUserPublicKeys(resolvedUsername);
      if (userKeys) verifyPems.push(userKeys.signingPublicKey);
    }
    if (verifyPems.length === 0 && authChallenge.signingPublicKey) {
      verifyPems.push(authChallenge.signingPublicKey);
    }

    let matchedKey: string | null = null;
    for (const key of verifyPems) {
      if (await this.verifySignature(challenge, signature, key)) {
        matchedKey = key;
        break;
      }
    }

    if (!matchedKey) {
      this.logger.debug(`Invalid signature for user: ${principalLabel}`);
      return {
        success: false,
        error: "Invalid signature",
      };
    }

    const wipeUniverse = resolvedUsername
      ? await this.getSigningKeyUniverse(resolvedUsername)
      : { active: [] as string[], wipeRequested: [] as string[] };
    const wipe = wipeUniverse.wipeRequested.includes(matchedKey);
    // The subject is the cleartext username when one was supplied, otherwise the
    // authenticated device key (an opaque principal id; the read gate resolves
    // identity from deviceSigningKey).
    const sub = username ?? matchedKey;
    // Generate JWT token, recording the authenticated device key and whether it
    // is wipe-targeted so sync handlers can serve only the grant directive.
    const token = await this.generateToken(sub, { deviceSigningKey: matchedKey, wipe });
    
    this.logger.info(
      `Authentication successful for user: ${principalLabel}${wipe ? " (remote-wipe directive pending)" : ""}`,
    );
    return {
      success: true,
      token,
    };
  }

  /**
   * Guest ticket sign-in (§6.14): the signature first, so only someone with
   * the ticket's private key (the link) can spend PIN attempts; then the PIN,
   * which the authority checks against the ticket's hash and counts.
   */
  private async authenticateGuest(
    challenge: string,
    signature: Uint8Array,
    signingPublicKey: string,
    guest?: GuestAuthenticateInput,
  ): Promise<AuthResult> {
    if (!this.guestTickets) return { success: false, error: "Guest tickets are not supported by this server" };
    if (!(await this.verifySignature(challenge, signature, signingPublicKey))) {
      return { success: false, error: "Invalid signature" };
    }
    for (const key of [guest?.rememberDevice, guest?.renew?.devicePublicKey]) {
      if (key !== undefined && (typeof key !== "string" || key.length > MAX_GUEST_DEVICE_KEY_LENGTH || !key.includes("PUBLIC KEY"))) {
        return { success: false, error: "Guest ticket: invalid device key" };
      }
    }
    // Knock tickets may come without a PIN; the ticket service decides whether one is needed.
    const pin = typeof guest?.pin === "string" ? guest.pin : "";
    if (pin.length > 256) return { success: false, error: "Guest ticket: PIN too long" };
    const encryptionPublicKey = guest?.encryptionPublicKey;
    if (
      encryptionPublicKey !== undefined &&
      (typeof encryptionPublicKey !== "string" ||
        encryptionPublicKey.length > MAX_GUEST_ENCRYPTION_KEY_LENGTH ||
        !encryptionPublicKey.includes("PUBLIC KEY"))
    ) {
      return { success: false, error: "Guest ticket: invalid encryption public key" };
    }
    // A remembered browser (§6.14, `rememberDays`): the ticket key's signature (the link)
    // and the device key's signature over the same challenge (this browser) replace the PIN.
    if (guest?.renew && !pin) {
      if (!this.guestTickets.renew) return { success: false, error: "Guest ticket: remembering devices is not supported" };
      const deviceSignature = typeof guest.renew.deviceSignature === "string" ? this.base64ToUint8Array(guest.renew.deviceSignature) : null;
      if (!deviceSignature || !(await this.verifyDeviceSignature(challenge, deviceSignature, guest.renew.devicePublicKey))) {
        return { success: false, error: "Guest ticket: invalid device signature" };
      }
      const renewed = await this.guestTickets.renew(signingPublicKey, guest.renew.devicePublicKey);
      if (!renewed.ok) return { success: false, error: `Guest ticket: ${renewed.reason}` };
      const token = await this.generateToken(`$guest:${renewed.ticketId}`, {
        deviceSigningKey: signingPublicKey,
        guestTicketId: renewed.ticketId,
        ...(encryptionPublicKey ? { guestEncryptionPublicKey: encryptionPublicKey } : {}),
        expirationMs: this.guestTokenExpirationMs,
      });
      this.logger.info(`Guest ticket renewal (remembered device): ${renewed.ticketId}`);
      return { success: true, token, guestRememberedUntil: renewed.rememberedUntil };
    }
    const result = await this.guestTickets.signIn(signingPublicKey, pin, guest?.rememberDevice ? { rememberDevice: guest.rememberDevice } : undefined);
    if (!result.ok) {
      return {
        success: false,
        error: `Guest ticket: ${result.reason}`,
        ...(result.locked ? { locked: true } : {}),
        ...(result.remainingPinAttempts !== undefined ? { remainingPinAttempts: result.remainingPinAttempts } : {}),
      };
    }
    const token = await this.generateToken(`$guest:${result.ticketId}`, {
      deviceSigningKey: signingPublicKey,
      guestTicketId: result.ticketId,
      ...(encryptionPublicKey ? { guestEncryptionPublicKey: encryptionPublicKey } : {}),
      // A guest page comes back without the PIN while it lives (§6.14); the ticket is checked on every request.
      expirationMs: this.guestTokenExpirationMs,
    });
    this.logger.info(`Guest ticket sign-in: ${result.ticketId}`);
    return { success: true, token, ...(result.rememberedUntil ? { guestRememberedUntil: result.rememberedUntil } : {}) };
  }

  /** ECDSA P-256 / SHA-256 signature of a remembered browser over the challenge (its own domain). */
  private async verifyDeviceSignature(challenge: string, signature: Uint8Array, publicKeyPem: string): Promise<boolean> {
    try {
      const subtle = this.cryptoAdapter.getSubtle();
      const der = this.base64ToUint8Array(publicKeyPem.replace(/-----[A-Z ]+-----/g, "").replace(/\s/g, ""));
      const key = await subtle.importKey("spki", der.buffer.slice(der.byteOffset, der.byteOffset + der.byteLength) as ArrayBuffer, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
      const data = guestDeviceRenewalBytes(challenge);
      return await subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, signature.buffer.slice(signature.byteOffset, signature.byteOffset + signature.byteLength) as ArrayBuffer, data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer);
    } catch {
      return false;
    }
  }

  /** Admitted guest sign-in (§6.15): the signature with the admitted key is all it takes. */
  private async authenticateAdmittedGuest(
    challenge: string,
    signature: Uint8Array,
    signingPublicKey: string,
  ): Promise<AuthResult> {
    if (!this.guestAdmissions) return { success: false, error: "Guests in calls are not supported by this server" };
    if (!(await this.verifySignature(challenge, signature, signingPublicKey))) {
      return { success: false, error: "Invalid signature" };
    }
    const admission = await this.guestAdmissions.check(signingPublicKey);
    if (!admission.ok || !admission.admissionId) {
      return { success: false, error: `Guest: ${admission.reason ?? "not admitted"}` };
    }
    const token = await this.generateToken(`$guest-admitted:${admission.admissionId}`, {
      deviceSigningKey: signingPublicKey,
      guestAdmissionId: admission.admissionId,
    });
    this.logger.info(`Admitted guest sign-in: ${admission.admissionId}`);
    return { success: true, token, ...(admission.expiresAt !== undefined ? { guestAdmissionExpiresAt: admission.expiresAt } : {}) };
  }

  /**
   * The refusal for a device whose key an admin revoked (kept on the grant as a
   * revoked pair), or null when the key was never granted. Starts with
   * "Device access revoked" like `DeviceAccessRevokedError`, so clients can
   * tell the user their access was revoked instead of "not granted yet".
   */
  private async revokedDeviceMessage(username: string, signingPublicKey: string): Promise<string | null> {
    const universe = await this.getSigningKeyUniverse(username);
    const needle = this.normalizeSigningPublicKey(signingPublicKey);
    const revoked = (universe.revoked ?? []).some((key) => this.normalizeSigningPublicKey(key) === needle);
    if (!revoked) return null;
    return `Device access revoked: the tenant administrator revoked this device's access for user "${username}". `
      + `It can no longer sync with this server.`;
  }

  /**
   * Resolve the user's signing-key universe (active + wipe-targeted) via the
   * optional directory API, returning empty sets when unsupported.
   */
  private async getSigningKeyUniverse(
    username: string,
  ): Promise<{ active: string[]; wipeRequested: string[]; revoked?: string[] }> {
    if (typeof this.directory.getUserSigningKeyUniverse === "function") {
      try {
        return await this.directory.getUserSigningKeyUniverse(username);
      } catch (error) {
        this.logger.debug(`getUserSigningKeyUniverse failed for ${username}: ${error}`);
      }
    }
    return { active: [], wipeRequested: [] };
  }

  /**
   * The payload of a token this service issued and that has not expired,
   * without asking the directory whether the user or device is still
   * granted. For deciding *who* is calling (e.g. a rate-limit bucket) where
   * a forged token must not pass but revocation is checked later by
   * {@link validateToken}; never use it to authorize anything.
   */
  async readIssuedToken(token: string): Promise<NetworkAuthTokenPayload | null> {
    try {
      const payload = await this.verifyToken(token);
      if (!payload || payload.exp < Math.floor(Date.now() / 1000)) {
        return null;
      }
      return payload;
    } catch {
      return null;
    }
  }

  /**
   * A new token with the claims of one this service issued, which may have
   * expired. For checking the access of an event stream that is already open
   * and may outlast its token: {@link validateToken} still decides whether the
   * device is granted. Only for use inside the server, never hand it out.
   * Null for a token this service did not issue, and for a fetch key's, which
   * opens no stream.
   */
  async renewForOpenStream(token: string): Promise<string | null> {
    const payload = await this.verifyToken(token);
    if (!payload || payload.tenantId !== this.tenantId || payload.fetchEncryptionPublicKey) return null;
    return this.generateToken(payload.sub, payload);
  }

  /**
   * Validate a JWT token.
   *
   * @param token The JWT token to validate
   * @param options.allowFetchKey Whether the operation only reads entries, so
   *   that a fetch key may do it (docs/network-sync-protocol.md §5.5.1). Left
   *   out, the token of a fetch key is as good as none.
   * @returns The token payload if valid, null otherwise
   */
  async validateToken(
    token: string,
    options?: { allowFetchKey?: boolean },
  ): Promise<NetworkAuthTokenPayload | null> {
    this.logger.debug(`Validating token`);
    
    try {
      const payload = await this.verifyToken(token);
      
      if (!payload) {
        this.logger.debug(`Invalid token signature`);
        return null;
      }
      
      // Check expiration
      const now = Math.floor(Date.now() / 1000);
      if (payload.exp < now) {
        this.logger.debug(`Token expired`);
        return null;
      }
      
      if (payload.fetchEncryptionPublicKey && !options?.allowFetchKey) {
        this.logger.debug(`A fetch key may only read`);
        return null;
      }

      // Guest ticket token (§6.14): good while the ticket is valid and not locked.
      if (payload.guestTicketId) {
        if (!this.guestTickets || !payload.deviceSigningKey) return null;
        return (await this.guestTickets.isActive(payload.guestTicketId, payload.deviceSigningKey)) ? payload : null;
      }
      // Admitted guest token (§6.15): good while the admission holds.
      if (payload.guestAdmissionId) {
        if (!this.guestAdmissions || !payload.deviceSigningKey) return null;
        return (await this.guestAdmissions.isActive(payload.guestAdmissionId, payload.deviceSigningKey)) ? payload : null;
      }

      // Check if user is still valid (not revoked). A wipe-scoped token is the
      // deliberate exception (§6.5): a revoked device must still be able to fetch
      // the admin-signed grant doc carrying its wipe directive, so we honor the
      // token but downstream sync handlers restrict it to that single document.
      if (!payload.wipe) {
        const deviceKey = payload.deviceSigningKey;
        if (deviceKey && typeof this.directory.getUserSigningKeyUniverse === "function") {
          // Key-based revocation: the device key is valid only while it is in the
          // user's ACTIVE signing-key set. This is more precise than the
          // username-level check (it cuts off a single revoked device) and works
          // when `sub` is a key rather than a cleartext username. We resolve the
          // username from the device key when possible (the reverse lookup cache
          // intentionally survives revocation for historical display, so it
          // alone cannot prove the key is still active — hence the universe
          // check).
          let username = payload.sub;
          if (typeof this.directory.getUserBySigningPublicKey === "function") {
            const lookup = await this.directory.getUserBySigningPublicKey(deviceKey);
            if (lookup?.username) username = lookup.username;
          }
          const universe = await this.directory.getUserSigningKeyUniverse(username);
          // A wipe directive issued after this token was: narrow the token now
          // instead of letting the device sync normally until it expires (§6.5).
          if (universe.wipeRequested.includes(deviceKey)) {
            this.logger.debug(`Device key targeted for remote wipe: ${payload.sub}`);
            if (payload.fetchEncryptionPublicKey) return null;
            return { ...payload, wipe: true };
          }
          const keyInactive = !universe.active.includes(deviceKey);
          const userRevoked = await this.directory.isUserRevoked(username);
          if (keyInactive || userRevoked) {
            this.logger.debug(`Device key no longer active (revoked): ${payload.sub}`);
            return null;
          }
        } else {
          const isRevoked = await this.directory.isUserRevoked(payload.sub);
          if (isRevoked) {
            this.logger.debug(`User revoked: ${payload.sub}`);
            return null;
          }
        }
      }
      
      this.logger.debug(`Token valid for user: ${payload.sub}`);
      return payload;
    } catch (error) {
      this.logger.error(`Token validation error:`, error);
      return null;
    }
  }

  /**
   * Verify an Ed25519 signature.
   */
  private async verifySignature(
    challenge: string,
    signature: Uint8Array,
    publicKeyPem: string
  ): Promise<boolean> {
    const subtle = this.cryptoAdapter.getSubtle();
    
    try {
      // Import public key
      const pemContents = publicKeyPem
        .replace(/-----BEGIN PUBLIC KEY-----/g, "")
        .replace(/-----END PUBLIC KEY-----/g, "")
        .replace(/\s/g, "");
      
      const keyData = this.base64ToUint8Array(pemContents);
      
      const publicKey = await subtle.importKey(
        "spki",
        keyData.buffer as ArrayBuffer,
        { name: "Ed25519" },
        false,
        ["verify"]
      );
      
      // The v2 domain form, plus the raw string from clients that predate it.
      return await verifyAuthChallengeSignature(subtle, publicKey, challenge, signature, {
        acceptLegacySignatures: this.acceptLegacyChallengeSignatures,
        use: "sync",
      });
    } catch (error) {
      this.logger.error(`Signature verification error:`, error);
      return false;
    }
  }

  /**
   * Generate a JWT token.
   * Uses HMAC-SHA256 for signing.
   */
  private async generateToken(
    sub: string,
    options?: {
      deviceSigningKey?: string;
      wipe?: boolean;
      guestTicketId?: string;
      guestEncryptionPublicKey?: string;
      guestAdmissionId?: string;
      fetchEncryptionPublicKey?: string;
      expirationMs?: number;
    },
  ): Promise<string> {
    const subtle = this.cryptoAdapter.getSubtle();
    
    const now = Math.floor(Date.now() / 1000);
    const payload: NetworkAuthTokenPayload = {
      sub,
      iat: now,
      exp: now + Math.floor((options?.expirationMs ?? this.tokenExpirationMs) / 1000),
      tenantId: this.tenantId,
    };
    if (options?.deviceSigningKey) payload.deviceSigningKey = options.deviceSigningKey;
    if (options?.wipe) payload.wipe = true;
    if (options?.guestTicketId) payload.guestTicketId = options.guestTicketId;
    if (options?.guestEncryptionPublicKey) payload.guestEncryptionPublicKey = options.guestEncryptionPublicKey;
    if (options?.guestAdmissionId) payload.guestAdmissionId = options.guestAdmissionId;
    if (options?.fetchEncryptionPublicKey) payload.fetchEncryptionPublicKey = options.fetchEncryptionPublicKey;
    
    // Create JWT header and payload
    const header = { alg: "HS256", typ: "JWT" };
    const headerB64 = this.base64UrlEncode(JSON.stringify(header));
    const payloadB64 = this.base64UrlEncode(JSON.stringify(payload));
    
    // Sign with HMAC-SHA256
    const signingKey = await subtle.importKey(
      "raw",
      this.jwtSecret.buffer as ArrayBuffer,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"]
    );
    
    const dataToSign = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
    const signature = await subtle.sign("HMAC", signingKey, dataToSign.buffer as ArrayBuffer);
    const signatureB64 = this.uint8ArrayToBase64Url(new Uint8Array(signature));
    
    return `${headerB64}.${payloadB64}.${signatureB64}`;
  }

  /**
   * Verify and decode a JWT token.
   */
  private async verifyToken(token: string): Promise<NetworkAuthTokenPayload | null> {
    const subtle = this.cryptoAdapter.getSubtle();
    
    const parts = token.split(".");
    if (parts.length !== 3) {
      return null;
    }
    
    const [headerB64, payloadB64, signatureB64] = parts;
    
    try {
      // Pin the JWT algorithm to HS256 (audit, Low: alg pinning). The verifier
      // always uses HMAC-SHA256, but explicitly rejecting any other declared
      // `alg` (e.g. "none" or an asymmetric alg) blocks algorithm-confusion
      // attacks rather than relying on the HMAC check to fail.
      const header = JSON.parse(this.base64UrlDecode(headerB64)) as { alg?: string; typ?: string };
      if (header.alg !== "HS256") {
        this.logger.warn(`Rejecting token with unexpected alg: ${header.alg}`);
        return null;
      }

      // Verify signature
      const signingKey = await subtle.importKey(
        "raw",
        this.jwtSecret.buffer as ArrayBuffer,
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["verify"]
      );
      
      const dataToVerify = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
      const signature = this.base64UrlToUint8Array(signatureB64);
      
      const isValid = await subtle.verify(
        "HMAC",
        signingKey,
        signature.buffer.slice(signature.byteOffset, signature.byteOffset + signature.byteLength) as ArrayBuffer,
        dataToVerify.buffer as ArrayBuffer
      );
      
      if (!isValid) {
        return null;
      }
      
      // Decode payload
      const payloadJson = this.base64UrlDecode(payloadB64);
      const payload = JSON.parse(payloadJson) as NetworkAuthTokenPayload;
      
      return payload;
    } catch (error) {
      this.logger.error(`Token verification error:`, error);
      return null;
    }
  }

  /**
   * Clean up expired challenges.
   */
  private cleanupExpiredChallenges(): void {
    const now = Date.now();
    for (const [challenge, authChallenge] of this.challenges) {
      if (authChallenge.expiresAt < now) {
        this.challenges.delete(challenge);
      }
    }
  }

  /**
   * Bound the challenge map (DoS guard): if still over the cap after expiry
   * cleanup, drop the oldest entries (Map preserves insertion order).
   */
  private evictChallengesOverCap(): void {
    let overflow = this.challenges.size - AuthenticationService.MAX_CHALLENGES;
    if (overflow <= 0) return;
    for (const challenge of this.challenges.keys()) {
      if (overflow-- <= 0) break;
      this.challenges.delete(challenge);
    }
  }

  // Base64 URL encoding/decoding utilities
  
  private base64UrlEncode(str: string): string {
    const base64 = btoa(str);
    return base64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");
  }
  
  private base64UrlDecode(str: string): string {
    let base64 = str.replace(/-/g, "+").replace(/_/g, "/");
    while (base64.length % 4) {
      base64 += "=";
    }
    return atob(base64);
  }
  
  private uint8ArrayToBase64Url(bytes: Uint8Array): string {
    let binary = "";
    for (let i = 0; i < bytes.length; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    const base64 = btoa(binary);
    return base64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");
  }
  
  private base64UrlToUint8Array(str: string): Uint8Array {
    let base64 = str.replace(/-/g, "+").replace(/_/g, "/");
    while (base64.length % 4) {
      base64 += "=";
    }
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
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
