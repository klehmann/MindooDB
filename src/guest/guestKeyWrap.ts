/**
 * A guest link's content key wrapped with the secret (link field `kw`, concept
 * "Gast-Oberflächen aus Apps" §7a): for links whose secret is a real password,
 * the link no longer carries the document's key in the clear, so the link plus a
 * copy of the server's ciphertext (break-in, backup) are not enough to read it.
 *
 * Argon2id over the secret, normalized like the PIN check on the server (so what
 * signs in also unwraps), then AES-256-GCM. Only worth it for passwords: a
 * 6-digit PIN or a birthday can be tried offline against the wrapped key.
 */
import type { CryptoAdapter } from "../core/crypto/CryptoAdapter";
import { argon2id } from "../core/crypto/argon2id";
import { DEFAULT_GUEST_TICKET_PIN_PARAMS, normalizeGuestTicketPin } from "../core/guestTickets";

import { isGuestWrappedKey, type GuestWrappedKey } from "./guestLink";

export { isGuestWrappedKey, type GuestWrappedKey };

const AAD = new TextEncoder().encode("mindoodb-guest-kw-v1");

function b64url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64url(value: string): Uint8Array {
  const b64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

const buf = (bytes: Uint8Array) => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;

async function kek(cryptoAdapter: CryptoAdapter, secret: string, salt: Uint8Array, memoryKiB: number, iterations: number): Promise<CryptoKey> {
  const raw = argon2id(new TextEncoder().encode(normalizeGuestTicketPin(secret)), salt, { memoryKiB, iterations, parallelism: 1, hashLength: 32 });
  return cryptoAdapter.getSubtle().importKey("raw", buf(raw), { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

/** Wraps a link's content key (base64url, 32 bytes) with the secret. */
export async function wrapGuestContentKey(
  contentKey: string,
  secret: string,
  cryptoAdapter: CryptoAdapter,
  params: { memoryKiB?: number; iterations?: number } = {},
): Promise<GuestWrappedKey> {
  const memoryKiB = params.memoryKiB ?? DEFAULT_GUEST_TICKET_PIN_PARAMS.memoryKiB;
  const iterations = params.iterations ?? DEFAULT_GUEST_TICKET_PIN_PARAMS.iterations;
  const salt = cryptoAdapter.getRandomValues(new Uint8Array(16));
  const iv = cryptoAdapter.getRandomValues(new Uint8Array(12));
  const key = await kek(cryptoAdapter, secret, salt, memoryKiB, iterations);
  const sealed = new Uint8Array(await cryptoAdapter.getSubtle().encrypt({ name: "AES-GCM", iv: buf(iv), additionalData: buf(AAD) }, key, buf(fromB64url(contentKey))));
  return { s: b64url(salt), i: b64url(iv), c: b64url(sealed), m: memoryKiB, t: iterations };
}

/** The content key again from the secret the guest typed; throws on a wrong secret. */
export async function unwrapGuestContentKey(wrapped: GuestWrappedKey, secret: string, cryptoAdapter: CryptoAdapter): Promise<string> {
  if (!isGuestWrappedKey(wrapped)) throw new Error("guest link: the wrapped key is malformed");
  const key = await kek(cryptoAdapter, secret, fromB64url(wrapped.s), wrapped.m, wrapped.t);
  try {
    const plain = await cryptoAdapter.getSubtle().decrypt({ name: "AES-GCM", iv: buf(fromB64url(wrapped.i)), additionalData: buf(AAD) }, key, buf(fromB64url(wrapped.c)));
    return b64url(new Uint8Array(plain));
  } catch {
    throw new Error("guest link: the secret does not open the content key");
  }
}
