/**
 * Guests in calls (docs/accesscontrol.md §6.15), the guest's side.
 *
 * 1. The guest's page makes its own key pair ({@link createGuestCallKeys}):
 *    Ed25519 to sign in later, RSA-OAEP so members can seal keys for it.
 *    Keep the private keys non-extractable (e.g. in IndexedDB); they never
 *    leave the browser.
 * 2. It signs in with the knock ticket from the link
 *    (`GuestTicketSession.signIn`, the PIN may be empty) and knocks on the
 *    database's lobby ({@link GuestLiveChannel}, channel `lobby`). The knock
 *    payload is the page's own format, sealed to the room's waiting-room key
 *    with {@link sealForPublicKey}; it carries the guest's public keys.
 * 3. A member answers on the lobby, addressed to the guest's stream. If the
 *    answer admits them, the guest signs in again with its own key
 *    ({@link signInAdmittedGuest}) and uses the call's channel `call:<id>`.
 *
 * The server sees who knocks where and when, never the payloads.
 */

import type { CryptoAdapter } from "../core/crypto/CryptoAdapter";
import { authChallengeSigningBytes } from "../core/crypto/AuthChallenge";
import type { StoreLiveEvent } from "../core/appendonlystores/network/types";
import { HttpTransport } from "../appendonlystores/network/HttpTransport";
import {
  decodeLiveSubEnvelope,
  encodeLiveSubEnvelope,
  liveSubSigningBytes,
  LIVE_SUB_MAX_AGE_MS,
  type LiveSubEnvelope,
} from "../core/live/LiveSubChannel";
import { StoreKind } from "../core/types";

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function fromBase64(value: string): Uint8Array {
  const binary = atob(value);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function pem(der: Uint8Array): string {
  const lines = toBase64(der).match(/.{1,64}/g) ?? [];
  return `-----BEGIN PUBLIC KEY-----\n${lines.join("\n")}\n-----END PUBLIC KEY-----`;
}

function pemToDer(value: string): Uint8Array {
  return fromBase64(value.replace(/-----[^-]+-----/g, "").replace(/\s+/g, ""));
}

function buffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

/** The guest's own keys for one invitation. */
export interface GuestCallKeys {
  signingKey: CryptoKey;
  /** SPKI PEM (Ed25519). */
  signingPublicKey: string;
  decryptionKey: CryptoKey;
  /** SPKI PEM (RSA-OAEP, SHA-256). */
  encryptionPublicKey: string;
}

/**
 * Make the guest's keys. Private keys are not extractable unless asked: store
 * the CryptoKey objects themselves (IndexedDB can hold them) to come back
 * after a reload without knocking again.
 */
export async function createGuestCallKeys(
  cryptoAdapter: CryptoAdapter,
  options?: { extractable?: boolean },
): Promise<GuestCallKeys> {
  const subtle = cryptoAdapter.getSubtle();
  const extractable = options?.extractable === true;
  const signing = (await subtle.generateKey({ name: "Ed25519" }, extractable, ["sign", "verify"])) as CryptoKeyPair;
  const encryption = (await subtle.generateKey(
    { name: "RSA-OAEP", modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    extractable,
    ["encrypt", "decrypt", "wrapKey", "unwrapKey"],
  )) as CryptoKeyPair;
  return {
    signingKey: signing.privateKey,
    signingPublicKey: pem(new Uint8Array(await subtle.exportKey("spki", signing.publicKey))),
    decryptionKey: encryption.privateKey,
    encryptionPublicKey: pem(new Uint8Array(await subtle.exportKey("spki", encryption.publicKey))),
  };
}

/** A sealed message: an AES-256-GCM key wrapped with RSA-OAEP, plus the ciphertext. */
export interface SealedForKey {
  v: 1;
  /** base64: the AES key, RSA-OAEP(SHA-256) wrapped. */
  k: string;
  /** base64: 12-byte IV. */
  iv: string;
  /** base64: AES-GCM ciphertext with tag. */
  c: string;
}

/** Seal `plaintext` for the holder of the RSA-OAEP private key of `publicKeyPem`. */
export async function sealForPublicKey(
  cryptoAdapter: CryptoAdapter,
  publicKeyPem: string,
  plaintext: Uint8Array,
): Promise<SealedForKey> {
  const subtle = cryptoAdapter.getSubtle();
  const publicKey = await subtle.importKey("spki", buffer(pemToDer(publicKeyPem)), { name: "RSA-OAEP", hash: "SHA-256" }, false, [
    "encrypt",
  ]);
  const raw = cryptoAdapter.getRandomValues(new Uint8Array(32));
  const iv = cryptoAdapter.getRandomValues(new Uint8Array(12));
  const aes = await subtle.importKey("raw", buffer(raw), { name: "AES-GCM" }, false, ["encrypt"]);
  const c = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv: buffer(iv) }, aes, buffer(plaintext)));
  const k = new Uint8Array(await subtle.encrypt({ name: "RSA-OAEP" }, publicKey, buffer(raw)));
  raw.fill(0);
  return { v: 1, k: toBase64(k), iv: toBase64(iv), c: toBase64(c) };
}

/** Open a {@link SealedForKey} with the RSA-OAEP private key it was sealed for. */
export async function openSealedForKey(
  cryptoAdapter: CryptoAdapter,
  privateKey: CryptoKey,
  sealed: SealedForKey,
): Promise<Uint8Array> {
  if (!sealed || sealed.v !== 1) throw new Error("sealed message: unknown format");
  const subtle = cryptoAdapter.getSubtle();
  const raw = new Uint8Array(await subtle.decrypt({ name: "RSA-OAEP" }, privateKey, buffer(fromBase64(sealed.k))));
  const aes = await subtle.importKey("raw", buffer(raw), { name: "AES-GCM" }, false, ["decrypt"]);
  raw.fill(0);
  return new Uint8Array(
    await subtle.decrypt({ name: "AES-GCM", iv: buffer(fromBase64(sealed.iv)) }, aes, buffer(fromBase64(sealed.c))),
  );
}

/** Sign `bytes` with the guest's key (members check knocks against the key in them). */
export async function signAsGuest(cryptoAdapter: CryptoAdapter, keys: GuestCallKeys, bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await cryptoAdapter.getSubtle().sign({ name: "Ed25519" }, keys.signingKey, buffer(bytes)));
}

/** Check a signature of a guest key (SPKI PEM, Ed25519). */
export async function verifyGuestSignature(
  cryptoAdapter: CryptoAdapter,
  signingPublicKeyPem: string,
  bytes: Uint8Array,
  signature: Uint8Array,
): Promise<boolean> {
  const subtle = cryptoAdapter.getSubtle();
  const key = await subtle.importKey("spki", buffer(pemToDer(signingPublicKeyPem)), { name: "Ed25519" }, false, ["verify"]);
  return subtle.verify({ name: "Ed25519" }, key, buffer(signature), buffer(bytes));
}

/** Thrown when the server does not (or no longer) let the guest's key in. */
export class GuestCallSignInError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GuestCallSignInError";
  }
}

/**
 * Sign in with the guest's own key once a member admitted it. The token
 * opens no documents; it carries the call channels of the admission's
 * database. It stops working when the admission ends.
 */
export async function signInAdmittedGuest(options: {
  serverUrl: string;
  tenantId: string;
  keys: GuestCallKeys;
  cryptoAdapter: CryptoAdapter;
  fetchImpl?: typeof fetch;
}): Promise<{ token: string; admissionId: string; expiresAt?: number }> {
  const doFetch = options.fetchImpl ?? fetch;
  const base = `${options.serverUrl.replace(/\/+$/, "")}/${options.tenantId}`;
  const post = async (path: string, body: unknown) => {
    const response = await doFetch(`${base}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: response.status, data: (await response.json().catch(() => ({}))) as Record<string, unknown> };
  };
  const challenge = await post("/auth/challenge", { signingPublicKey: options.keys.signingPublicKey });
  if (challenge.status !== 200 || typeof challenge.data.challenge !== "string") {
    throw new GuestCallSignInError(String(challenge.data.error ?? `challenge failed (${challenge.status})`));
  }
  const signature = await signAsGuest(options.cryptoAdapter, options.keys, authChallengeSigningBytes(challenge.data.challenge));
  const auth = await post("/auth/authenticate", { challenge: challenge.data.challenge, signature: toBase64(signature) });
  if (auth.data.success !== true || typeof auth.data.token !== "string") {
    throw new GuestCallSignInError(String(auth.data.error ?? "sign-in failed"));
  }
  let admissionId = "";
  try {
    const payload = JSON.parse(atob(auth.data.token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))) as {
      guestAdmissionId?: string;
    };
    admissionId = payload.guestAdmissionId ?? "";
  } catch {
    // Opaque token: fine, the caller knows the admission from the member's answer.
  }
  const expiresAt = typeof auth.data.guestAdmissionExpiresAt === "number" ? auth.data.guestAdmissionExpiresAt : undefined;
  return { token: auth.data.token, admissionId, ...(expiresAt !== undefined ? { expiresAt } : {}) };
}

/**
 * The live channel of one database as a guest uses it: listen on the
 * sub-channels its token allows (none for a knock ticket, which hears only
 * answers addressed to it) and publish there.
 */
export class GuestLiveChannel {
  /** This stream's id: members answer the guest with `to` = this id. */
  readonly clientId: string;
  private readonly transport: HttpTransport;

  constructor(
    private readonly options: {
      serverUrl: string;
      tenantId: string;
      dbId: string;
      /** The current token (knock session or admitted guest). */
      token: () => string | Promise<string>;
      cryptoAdapter: CryptoAdapter;
      /** The guest's own keys: every message is signed with them (members check it). */
      keys?: GuestCallKeys;
    },
  ) {
    this.clientId = Array.from(options.cryptoAdapter.getRandomValues(new Uint8Array(12)), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    this.transport = new HttpTransport({
      baseUrl: `${options.serverUrl.replace(/\/+$/, "")}/${options.tenantId}`,
      tenantId: options.tenantId,
      dbId: options.dbId,
      storeKind: StoreKind.docs,
    });
  }

  /**
   * Listen until `signal` aborts or the server ends the stream (resolves) or
   * refuses it (rejects, e.g. after the admission ended). `onOpen` fires once
   * the server has subscribed the stream.
   */
  async listen(
    onMessage: (event: StoreLiveEvent) => void,
    options?: { channels?: string[]; signal?: AbortSignal; onOpen?: () => void },
  ): Promise<void> {
    await this.transport.subscribeToChanges(await this.options.token(), () => undefined, {
      ...(options?.signal ? { signal: options.signal } : {}),
      ...(options?.onOpen ? { onOpen: options.onOpen } : {}),
      live: { clientId: this.clientId, onLive: onMessage, ...(options?.channels?.length ? { channels: options.channels } : {}) },
    });
  }

  /**
   * Publish the app's bytes (already sealed by the caller) on `channel`,
   * optionally to one stream. With `keys` the bytes go in a signed envelope
   * (what members' Haven checks, `openLiveSubChannel`); without, they go as
   * they are (tests of the transport).
   */
  async publish(payload: Uint8Array, options: { channel: string; to?: string }): Promise<void> {
    let wire = payload;
    if (this.options.keys) {
      const at = Date.now();
      const signature = await signAsGuest(
        this.options.cryptoAdapter,
        this.options.keys,
        liveSubSigningBytes(this.options.dbId, options.channel, at, payload),
      );
      const envelope: LiveSubEnvelope = { v: 1, k: this.options.keys.signingPublicKey, s: toBase64(signature), at, p: toBase64(payload) };
      wire = encodeLiveSubEnvelope(envelope);
    }
    await this.transport.publishLive(await this.options.token(), toBase64(wire), this.clientId, options);
  }

  /**
   * Open a signed message received here: checks the signature over database,
   * channel, time and payload and the age. Returns the signer's key (compare
   * it with the keys the member who let you in named) or null.
   */
  async open(event: StoreLiveEvent): Promise<{ signingKey: string; payload: Uint8Array; sentAt: number } | null> {
    if (event.dbId !== this.options.dbId || !event.channel) return null;
    const envelope = decodeLiveSubEnvelope(event.payload);
    if (!envelope || Math.abs(Date.now() - envelope.at) > LIVE_SUB_MAX_AGE_MS) return null;
    const payload = fromBase64(envelope.p);
    const ok = await verifyGuestSignature(
      this.options.cryptoAdapter,
      envelope.k,
      liveSubSigningBytes(this.options.dbId, event.channel, envelope.at, payload),
      fromBase64(envelope.s),
    ).catch(() => false);
    return ok ? { signingKey: envelope.k, payload, sentAt: envelope.at } : null;
  }
}

/** What the media gateway answers: where and with what to join the call's room. */
export interface GuestCallToken {
  url: string;
  token: string;
  room: string;
  identity: string;
  expiresAt: number;
}

/**
 * Ask the tenant's media gateway for a LiveKit token, as an admitted guest:
 * a challenge, signed with the guest's own key over tenant, database and
 * call (mindoo-media-gateway `/guest/*`).
 */
export async function requestGuestCallToken(options: {
  gatewayUrl: string;
  tenantId: string;
  dbId: string;
  callId: string;
  keys: GuestCallKeys;
  cryptoAdapter: CryptoAdapter;
  fetchImpl?: typeof fetch;
}): Promise<GuestCallToken> {
  const doFetch = options.fetchImpl ?? fetch;
  const base = options.gatewayUrl.replace(/\/+$/, "");
  const post = async (path: string, body: unknown) => {
    const response = await doFetch(`${base}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok) throw new GuestCallSignInError(String(data.detail ?? `media gateway refused (${response.status})`));
    return data;
  };
  const { challenge } = (await post("/guest/challenge", {
    tenantId: options.tenantId,
    signingPublicKey: options.keys.signingPublicKey,
  })) as { challenge?: string };
  if (typeof challenge !== "string") throw new GuestCallSignInError("media gateway: no challenge");
  const text = `mindoo-media-gateway/guest-call-token/v1\n${challenge}\n${options.tenantId}\n${options.dbId}\n${options.callId}`;
  const signature = await signAsGuest(options.cryptoAdapter, options.keys, new TextEncoder().encode(text));
  const answer = await post("/guest/call/token", {
    tenantId: options.tenantId,
    databaseId: options.dbId,
    callId: options.callId,
    signingPublicKey: options.keys.signingPublicKey,
    challenge,
    signature: toBase64(signature),
  });
  return answer as unknown as GuestCallToken;
}
