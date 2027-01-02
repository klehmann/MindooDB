import type { CryptoAdapter } from "../crypto/CryptoAdapter";
import { normalizePublicKeyPem } from "../userkeys/fingerprint";
import { signEd25519, verifyEd25519 } from "../userkeys/generationSignature";

/**
 * Fetch keys (docs/network-sync-protocol.md §5.5.1).
 *
 * A phone may run an app in the background while nobody has entered the
 * password. The device key is locked then, so the app cannot sign in with it.
 * A fetch key is a key pair of its own that the device vouches for with a
 * certificate. Whoever has it can fetch the encrypted entries this device may
 * read, and nothing else: no writes, no live channel, and no contents, because
 * the keys of the documents stay locked. Entries are decrypted once the app is
 * open again.
 *
 * The server stores nothing about fetch keys. The client shows the certificate
 * when it signs in, and the server checks that the device which signed it
 * still has access. Removing the device therefore stops its fetch keys at
 * once, on every server of the tenant.
 */

/** Domain of the device's signature. No other signer in MindooDB uses it. */
export const FETCH_KEY_SIGNING_DOMAIN = "mindoodb-fetch-key/v1";
export const FETCH_KEY_VERSION = 1;

const DAY_MS = 24 * 60 * 60 * 1000;
/** How long a certificate is good unless the app says otherwise. */
export const DEFAULT_FETCH_KEY_LIFETIME_MS = 30 * DAY_MS;
/** Servers refuse certificates that are good for longer. */
export const MAX_FETCH_KEY_LIFETIME_MS = 90 * DAY_MS;
/** How far the clock of the device may be ahead of the server's. */
const CLOCK_TOLERANCE_MS = 5 * 60 * 1000;
/** An RSA key with 4096 bits is about 800 characters long. */
const MAX_KEY_LENGTH = 2048;

/** Public. The private keys belong to {@link FetchKey}. */
export interface FetchKeyCertificate {
  version: typeof FETCH_KEY_VERSION;
  tenantId: string;
  /** Ed25519 (SPKI PEM) of the device that vouches for the fetch key. */
  deviceSigningPublicKey: string;
  /** Ed25519 (SPKI PEM) that answers the login challenge. */
  signingPublicKey: string;
  /** RSA-OAEP (SPKI PEM) that servers wrap their answers to. */
  encryptionPublicKey: string;
  issuedAt: number;
  expiresAt: number;
  /** Base64 Ed25519 signature of the device over {@link fetchKeyCertificateBytes}. */
  signature: string;
}

/** `domain || 0x00 || JSON array of the fields`, with the PEMs free of whitespace. */
export function fetchKeyCertificateBytes(cert: Omit<FetchKeyCertificate, "signature">): Uint8Array {
  const fields = [
    cert.version,
    cert.tenantId,
    normalizePublicKeyPem(cert.deviceSigningPublicKey),
    normalizePublicKeyPem(cert.signingPublicKey),
    normalizePublicKeyPem(cert.encryptionPublicKey),
    cert.issuedAt,
    cert.expiresAt,
  ];
  return new TextEncoder().encode(`${FETCH_KEY_SIGNING_DOMAIN}\0${JSON.stringify(fields)}`);
}

/** Reads a certificate somebody sent; null if it is none. Checks no signature. */
export function asFetchKeyCertificate(value: unknown): FetchKeyCertificate | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  const isText = (x: unknown, max: number): x is string => typeof x === "string" && x.length > 0 && x.length <= max;
  if (v.version !== FETCH_KEY_VERSION || !isText(v.tenantId, 256) || !isText(v.signature, 256)) return null;
  const keys = [v.deviceSigningPublicKey, v.signingPublicKey, v.encryptionPublicKey];
  if (!keys.every((key) => isText(key, MAX_KEY_LENGTH) && key.includes("PUBLIC KEY"))) return null;
  if (!Number.isSafeInteger(v.issuedAt) || !Number.isSafeInteger(v.expiresAt)) return null;
  return {
    version: FETCH_KEY_VERSION,
    tenantId: v.tenantId,
    deviceSigningPublicKey: v.deviceSigningPublicKey as string,
    signingPublicKey: v.signingPublicKey as string,
    encryptionPublicKey: v.encryptionPublicKey as string,
    issuedAt: v.issuedAt as number,
    expiresAt: v.expiresAt as number,
    signature: v.signature,
  };
}

export async function signFetchKeyCertificate(
  crypto: CryptoAdapter,
  deviceSigningKey: CryptoKey,
  cert: Omit<FetchKeyCertificate, "signature" | "version">,
): Promise<FetchKeyCertificate> {
  const unsigned = { version: FETCH_KEY_VERSION, ...cert } as const;
  return { ...unsigned, signature: await signEd25519(crypto, deviceSigningKey, fetchKeyCertificateBytes(unsigned)) };
}

/**
 * Why a server does not take a certificate, or null if it is good at `now`.
 * Whether its device still has access is up to the caller.
 */
export async function refuseFetchKeyCertificate(
  crypto: CryptoAdapter,
  cert: FetchKeyCertificate,
  tenantId: string,
  now = Date.now(),
): Promise<string | null> {
  if (cert.tenantId !== tenantId) return "the fetch key belongs to another tenant";
  if (cert.expiresAt <= now) return "the fetch key has expired";
  if (cert.issuedAt > now + CLOCK_TOLERANCE_MS) return "the fetch key is not valid yet";
  if (cert.expiresAt - cert.issuedAt > MAX_FETCH_KEY_LIFETIME_MS) return "the fetch key is valid for too long";
  if (normalizePublicKeyPem(cert.signingPublicKey) === normalizePublicKeyPem(cert.deviceSigningPublicKey)) {
    return "a fetch key needs a key of its own";
  }
  const isSigned = await verifyEd25519(crypto, cert.deviceSigningPublicKey, cert.signature, fetchKeyCertificateBytes(cert));
  return isSigned ? null : "the device did not sign this fetch key";
}
