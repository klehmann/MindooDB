import type { CryptoAdapter } from "../crypto/CryptoAdapter";
import { generateRsaOaep3072 } from "../crypto/rsaOaep3072";
import { base64ToBytes, bytesToBase64 } from "../userkeys/fingerprint";
import { ed25519FromPkcs8, ed25519FromSeed } from "../userkeys/generationSignature";
import {
  DEFAULT_FETCH_KEY_LIFETIME_MS,
  MAX_FETCH_KEY_LIFETIME_MS,
  signFetchKeyCertificate,
  type FetchKeyCertificate,
} from "./FetchKeyCertificate";

/**
 * A fetch key with its private keys, as JSON. Keep it where the app gets at it
 * without the password but nobody else does: the iOS Keychain (available after
 * the first unlock), or encrypted with a key of the Android Keystore.
 */
export interface FetchKey {
  certificate: FetchKeyCertificate;
  /** Base64 PKCS#8 of the Ed25519 key. */
  signingPrivateKey: string;
  /** Base64 PKCS#8 of the RSA-OAEP key. */
  encryptionPrivateKey: string;
}

export interface CreateFetchKeyOptions {
  /** Default 30 days, at most 90. */
  lifetimeMs?: number;
  /** Extend this key instead of making a new one. Making an RSA key takes seconds on a phone. */
  renew?: FetchKey;
}

export async function createFetchKey(
  crypto: CryptoAdapter,
  device: { tenantId: string; signingPublicKey: string; signingKey: CryptoKey },
  options: CreateFetchKeyOptions = {},
): Promise<FetchKey> {
  const lifetimeMs = options.lifetimeMs ?? DEFAULT_FETCH_KEY_LIFETIME_MS;
  if (!(lifetimeMs > 0 && lifetimeMs <= MAX_FETCH_KEY_LIFETIME_MS)) {
    throw new Error(`A fetch key may be valid for at most ${MAX_FETCH_KEY_LIFETIME_MS / (24 * 60 * 60 * 1000)} days`);
  }
  const keys = options.renew ?? (await generateKeys(crypto));
  const issuedAt = Date.now();
  const certificate = await signFetchKeyCertificate(crypto, device.signingKey, {
    tenantId: device.tenantId,
    deviceSigningPublicKey: device.signingPublicKey,
    signingPublicKey: keys.certificate.signingPublicKey,
    encryptionPublicKey: keys.certificate.encryptionPublicKey,
    issuedAt,
    expiresAt: issuedAt + Math.floor(lifetimeMs),
  });
  return { certificate, signingPrivateKey: keys.signingPrivateKey, encryptionPrivateKey: keys.encryptionPrivateKey };
}

async function generateKeys(crypto: CryptoAdapter): Promise<{
  certificate: Pick<FetchKeyCertificate, "signingPublicKey" | "encryptionPublicKey">;
  signingPrivateKey: string;
  encryptionPrivateKey: string;
}> {
  const signing = await ed25519FromSeed(crypto, crypto.getRandomValues(new Uint8Array(32)));
  const encryption = await generateRsaOaep3072(crypto);
  return {
    certificate: { signingPublicKey: signing.publicKeyPem, encryptionPublicKey: encryption.publicKeyPem },
    signingPrivateKey: bytesToBase64(signing.pkcs8),
    encryptionPrivateKey: bytesToBase64(encryption.privateKeyBytes),
  };
}

/** The key that answers login challenges. */
export async function importFetchSigningKey(crypto: CryptoAdapter, key: FetchKey): Promise<CryptoKey> {
  return (await ed25519FromPkcs8(crypto, base64ToBytes(key.signingPrivateKey))).privateKey;
}
