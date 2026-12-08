/**
 * The guest side of a guest ticket (docs/accesscontrol.md §6.14): sign in to
 * the sync server with the ticket's private key (from the link) and the PIN,
 * then use the ticket's one database through the ordinary sync protocol.
 *
 * No tenant, no key bag, no directory: the guest holds only the ticket key and
 * an ephemeral RSA key the server wraps read entries to. A deposit ticket
 * pushes sealed creates (`putEntries`/`hasEntries`); a read ticket reads the
 * entries of its one document (`findNewEntriesForDoc`, `getEntries`).
 */

import type { CryptoAdapter } from "../../core/crypto/CryptoAdapter";
import { authChallengeSigningBytes } from "../../core/crypto/AuthChallenge";
import { guestDeviceRenewalBytes } from "../../core/guestTickets";
import { NetworkError, NetworkErrorType } from "../../core/appendonlystores/network/types";
import { StoreKind } from "../../core/types";
import { ClientNetworkContentAddressedStore } from "./ClientNetworkContentAddressedStore";
import { HttpTransport } from "./HttpTransport";

/** DER prefix of an Ed25519 SubjectPublicKeyInfo (RFC 8410) before the 32-byte key. */
const ED25519_SPKI_PREFIX = new Uint8Array([0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00]);

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function fromBase64Url(value: string): Uint8Array {
  const b64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function pem(label: string, der: Uint8Array): string {
  const lines = toBase64(der).match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----`;
}

/** Thrown when the server refuses the sign-in; carries the PIN state. */
export class GuestTicketSignInError extends Error {
  constructor(
    message: string,
    readonly locked: boolean,
    readonly remainingPinAttempts?: number,
  ) {
    super(message);
    this.name = "GuestTicketSignInError";
  }
}

export interface GuestTicketSignInOptions {
  /** Origin of the sync server, e.g. `https://sync.example.com`. */
  serverUrl: string;
  tenantId: string;
  /** The ticket's Ed25519 private key, PKCS#8 base64url (from the link). */
  privateKeyPkcs8: string;
  pin: string;
  cryptoAdapter: CryptoAdapter;
  /** Defaults to the global `fetch`. */
  fetchImpl?: typeof fetch;
  /**
   * Remember this browser (when the ticket allows it, `rememberDays`): the key pair
   * from {@link createGuestDeviceKey}, kept by the page (IndexedDB); later
   * {@link GuestTicketSession.renew} signs in with it instead of the PIN.
   */
  rememberDevice?: CryptoKeyPair;
}

/**
 * A browser's own key for "remember this device": ECDSA P-256, the private half not
 * extractable, so it stays in this browser (store the CryptoKeyPair in IndexedDB).
 */
export async function createGuestDeviceKey(cryptoAdapter: CryptoAdapter): Promise<CryptoKeyPair> {
  return (await cryptoAdapter.getSubtle().generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"])) as CryptoKeyPair;
}

/**
 * What a guest host keeps to come back without the PIN while the token lives
 * (concept "Gast-Oberflächen aus Apps" §7b): the token and the transport key.
 * Keep it in IndexedDB (CryptoKeys survive structured clone and stay
 * non-extractable); never send it anywhere.
 */
export interface GuestTicketSessionState {
  token: string;
  transportKey: CryptoKey;
}

/** A signed-in guest: a token for the ticket's database and stores to use it. */
export class GuestTicketSession {
  private constructor(
    private readonly options: GuestTicketSignInOptions,
    private readonly signingKey: CryptoKey,
    /** SPKI PEM of the ticket key. */
    readonly signingPublicKey: string,
    private readonly encryptionPrivateKey: CryptoKey,
    /** The bearer token (valid for about an hour, while the ticket is valid). */
    readonly token: string,
  ) {}

  /**
   * Sign in: request a challenge for the ticket key, sign it, and send the
   * signature with the PIN and a fresh transport key. A wrong PIN throws a
   * {@link GuestTicketSignInError} with the attempts left; after five the
   * server locks the ticket until its owner sets a new PIN.
   */
  static async signIn(options: GuestTicketSignInOptions): Promise<GuestTicketSession> {
    const subtle = options.cryptoAdapter.getSubtle();
    const rememberDevice = options.rememberDevice
      ? pem("PUBLIC KEY", new Uint8Array(await subtle.exportKey("spki", options.rememberDevice.publicKey)))
      : undefined;
    return GuestTicketSession.open(options, async () => ({ pin: options.pin, ...(rememberDevice ? { rememberDevice } : {}) }));
  }

  /**
   * A remembered browser signs in again without the PIN (`rememberDays` on the ticket,
   * docs/accesscontrol.md §6.14): the ticket key from the link signs the challenge as
   * always, and the device key from {@link createGuestDeviceKey} that was passed to
   * {@link signIn} as `rememberDevice` signs it too. Throws a
   * {@link GuestTicketSignInError} when the device is not (or no longer) remembered.
   */
  static async renew(options: Omit<GuestTicketSignInOptions, "pin" | "rememberDevice">, device: CryptoKeyPair): Promise<GuestTicketSession> {
    const subtle = options.cryptoAdapter.getSubtle();
    const devicePublicKey = pem("PUBLIC KEY", new Uint8Array(await subtle.exportKey("spki", device.publicKey)));
    return GuestTicketSession.open({ ...options, pin: "" }, async (challenge) => {
      const bytes = guestDeviceRenewalBytes(challenge);
      const deviceSignature = new Uint8Array(await subtle.sign({ name: "ECDSA", hash: "SHA-256" }, device.privateKey, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer));
      return { renew: { devicePublicKey, deviceSignature: toBase64(deviceSignature) } };
    });
  }

  private static async open(
    options: GuestTicketSignInOptions,
    credentials: (challenge: string) => Promise<Record<string, unknown>>,
  ): Promise<GuestTicketSession> {
    const subtle = options.cryptoAdapter.getSubtle();
    const doFetch = options.fetchImpl ?? fetch;
    const pkcs8 = fromBase64Url(options.privateKeyPkcs8);
    const signingKey = await subtle.importKey("pkcs8", pkcs8.buffer.slice(pkcs8.byteOffset, pkcs8.byteOffset + pkcs8.byteLength) as ArrayBuffer, { name: "Ed25519" }, true, ["sign"]);
    const jwk = (await subtle.exportKey("jwk", signingKey)) as JsonWebKey;
    if (!jwk.x) throw new Error("guest ticket: the private key does not carry its public half");
    const raw = fromBase64Url(jwk.x);
    const spki = new Uint8Array(ED25519_SPKI_PREFIX.length + raw.length);
    spki.set(ED25519_SPKI_PREFIX, 0);
    spki.set(raw, ED25519_SPKI_PREFIX.length);
    const signingPublicKey = pem("PUBLIC KEY", spki);

    const transportKeys = (await subtle.generateKey(
      { name: "RSA-OAEP", modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
      true,
      ["encrypt", "decrypt", "wrapKey", "unwrapKey"],
    )) as CryptoKeyPair;
    const encryptionPublicKey = pem("PUBLIC KEY", new Uint8Array(await subtle.exportKey("spki", transportKeys.publicKey)));

    const base = `${options.serverUrl.replace(/\/+$/, "")}/${options.tenantId}`;
    const post = async (path: string, body: unknown): Promise<{ status: number; data: Record<string, unknown> }> => {
      const response = await doFetch(`${base}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
      return { status: response.status, data };
    };

    const challenge = await post("/auth/challenge", { signingPublicKey });
    if (challenge.status !== 200 || typeof challenge.data.challenge !== "string") {
      throw new GuestTicketSignInError(String(challenge.data.error ?? `challenge failed (${challenge.status})`), false);
    }
    const signature = new Uint8Array(
      await subtle.sign({ name: "Ed25519" }, signingKey, authChallengeSigningBytes(challenge.data.challenge).buffer as ArrayBuffer),
    );
    const auth = await post("/auth/authenticate", {
      challenge: challenge.data.challenge,
      signature: toBase64(signature),
      ...(await credentials(challenge.data.challenge)),
      encryptionPublicKey,
    });
    if (auth.data.success !== true || typeof auth.data.token !== "string") {
      throw new GuestTicketSignInError(
        String(auth.data.error ?? "sign-in failed"),
        auth.data.locked === true,
        typeof auth.data.remainingPinAttempts === "number" ? auth.data.remainingPinAttempts : undefined,
      );
    }
    const session = new GuestTicketSession(options, signingKey, signingPublicKey, transportKeys.privateKey, auth.data.token);
    if (typeof auth.data.guestRememberedUntil === "number") session.rememberedUntil = auth.data.guestRememberedUntil;
    return session;
  }

  /**
   * Until when (ms epoch) this browser may come back without the PIN: set after a
   * sign-in with `rememberDevice` on a ticket that allows it, and after {@link renew}.
   */
  rememberedUntil?: number;

  /**
   * The session again from a saved state (same link key), without the PIN,
   * while its token lives; null when it expired. The server still checks the
   * ticket on every request (revoked, locked, used up).
   */
  static async resume(
    options: Omit<GuestTicketSignInOptions, "pin">,
    state: GuestTicketSessionState,
  ): Promise<GuestTicketSession | null> {
    const exp = tokenExpiry(state.token);
    if (exp === null || exp <= Date.now() + 30_000) return null;
    const subtle = options.cryptoAdapter.getSubtle();
    const pkcs8 = fromBase64Url(options.privateKeyPkcs8);
    const signingKey = await subtle.importKey("pkcs8", pkcs8.buffer.slice(pkcs8.byteOffset, pkcs8.byteOffset + pkcs8.byteLength) as ArrayBuffer, { name: "Ed25519" }, true, ["sign"]);
    const jwk = (await subtle.exportKey("jwk", signingKey)) as JsonWebKey;
    if (!jwk.x) return null;
    const raw = fromBase64Url(jwk.x);
    const spki = new Uint8Array(ED25519_SPKI_PREFIX.length + raw.length);
    spki.set(ED25519_SPKI_PREFIX, 0);
    spki.set(raw, ED25519_SPKI_PREFIX.length);
    const session = new GuestTicketSession({ ...options, pin: "" }, signingKey, pem("PUBLIC KEY", spki), state.transportKey, state.token);
    // The token must belong to this link's key.
    try {
      const payload = JSON.parse(atob(state.token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))) as { deviceSigningKey?: string };
      if ((payload.deviceSigningKey ?? "").replace(/\s+/g, "") !== session.signingPublicKey.replace(/\s+/g, "")) return null;
    } catch {
      return null;
    }
    return session;
  }

  /** What to keep for {@link resume}: the token and the transport key, re-imported as non-extractable. */
  async state(): Promise<GuestTicketSessionState> {
    const subtle = this.options.cryptoAdapter.getSubtle();
    let transportKey = this.encryptionPrivateKey;
    if (transportKey.extractable) {
      const pkcs8 = await subtle.exportKey("pkcs8", transportKey);
      transportKey = await subtle.importKey("pkcs8", pkcs8, { name: "RSA-OAEP", hash: "SHA-256" }, false, [...transportKey.usages]);
    }
    return { token: this.token, transportKey };
  }

  /** When the token ends (ms), or null. */
  get expiresAt(): number | null {
    return tokenExpiry(this.token);
  }

  /** The ticket this session signed in with (from the token). */
  get ticketId(): string {
    try {
      const payload = JSON.parse(atob(this.token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))) as { guestTicketId?: string };
      return payload.guestTicketId ?? "";
    } catch {
      return "";
    }
  }

  /** The crypto adapter the session was opened with. */
  get cryptoAdapter(): CryptoAdapter {
    return this.options.cryptoAdapter;
  }

  /** Sign bytes with the ticket key (entry signatures of a deposit). */
  async sign(bytes: Uint8Array): Promise<Uint8Array> {
    const subtle = this.options.cryptoAdapter.getSubtle();
    return new Uint8Array(await subtle.sign({ name: "Ed25519" }, this.signingKey, bytes.slice()));
  }

  /**
   * A store for the ticket's database on the server, authenticated with this
   * session's token. Deposit: `pushChangesTo(store)` from a local database
   * whose documents the ticket key signed, or `putEntries`. Read:
   * `findNewEntriesForDoc([], docId)` and `getEntries(ids)`.
   */
  openStore(dbId: string, storeKind: StoreKind = StoreKind.docs): ClientNetworkContentAddressedStore {
    const transport = new HttpTransport({
      baseUrl: `${this.options.serverUrl.replace(/\/+$/, "")}/${this.options.tenantId}`,
      tenantId: this.options.tenantId,
      dbId,
      storeKind,
    });
    const store = new ClientNetworkContentAddressedStore(
      dbId,
      storeKind,
      transport,
      this.options.cryptoAdapter,
      `$guest`,
      this.signingKey,
      this.encryptionPrivateKey,
      undefined,
      this.signingPublicKey,
    );
    store.setExternalTokenProvider(async () => {
      const exp = tokenExpiry(this.token);
      if (exp !== null && exp <= Date.now()) {
        throw new NetworkError(NetworkErrorType.INVALID_TOKEN, "The guest session expired; sign in again");
      }
      return this.token;
    });
    return store;
  }
}

function tokenExpiry(token: string): number | null {
  try {
    const payload = JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))) as { exp?: number };
    return typeof payload.exp === "number" ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
}
