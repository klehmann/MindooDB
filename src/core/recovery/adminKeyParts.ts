/**
 * An administrator key in parts, any two of which open it (docs/userkeys.md §13).
 *
 * The administrator identity is encrypted with a random secret nobody sees,
 * and that secret is split over GF(2^8) with threshold 2. Unlike
 * {@link splitSecret}, the one coefficient of the polynomial is derived from
 * the secret with HKDF instead of being random: whoever holds the secret can
 * make a matching part for a device added later without invalidating the parts
 * that exist. One part alone reveals nothing usable **because the secret is
 * random** (256 bits), so never split a password with this.
 *
 * Parts and emergency codes have the format Haven uses, so they are
 * interchangeable with it.
 */
import type { CryptoAdapter } from "../crypto/CryptoAdapter";
import { base64ToBytes, bytesToBase64 } from "../userkeys/fingerprint";
import { combineShares, multiplyInField } from "./shamir";

/** One part: its x-coordinate (1–255) and one byte per byte of the secret (base64). */
export interface AdminKeyPart {
  x: number;
  y: string;
}

/** x-coordinates of the two parts in an emergency code. Devices never get these. */
export const ADMIN_EMERGENCY_CODE_XS: readonly number[] = [250, 251];
export const ADMIN_EMERGENCY_CODE_PREFIX = "mdb://admin-key/";

const COEFFICIENT_SALT = "haven-admin-key-shares-v1";
const COEFFICIENT_INFO = "coefficient";

export function isAdminKeyPart(value: unknown): value is AdminKeyPart {
  const part = value as Partial<AdminKeyPart> | null | undefined;
  return (
    !!part &&
    Number.isInteger(part.x) &&
    part.x! >= 1 &&
    part.x! <= 255 &&
    typeof part.y === "string" &&
    part.y.length > 0
  );
}

/** A new secret to encrypt an administrator identity with (64 hex digits). */
export function generateAdminKeySecret(crypto: CryptoAdapter): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The parts of `secret` at these x-coordinates. The same input always gives the same parts. */
export async function makeAdminKeyParts(
  crypto: CryptoAdapter,
  secret: string,
  xs: readonly number[],
): Promise<AdminKeyPart[]> {
  const bytes = new TextEncoder().encode(secret);
  if (bytes.length === 0) throw new Error("The secret must not be empty.");
  for (const x of xs) {
    if (!Number.isInteger(x) || x < 1 || x > 255) throw new Error(`Invalid x-coordinate ${x}`);
  }
  const subtle = crypto.getSubtle();
  const base = await subtle.importKey("raw", bytes.slice(), "HKDF", false, ["deriveBits"]);
  const coefficients = new Uint8Array(
    await subtle.deriveBits(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: new TextEncoder().encode(COEFFICIENT_SALT).slice(),
        info: new TextEncoder().encode(COEFFICIENT_INFO).slice(),
      },
      base,
      bytes.length * 8,
    ),
  );
  return xs.map((x) => ({
    x,
    y: bytesToBase64(bytes.map((byte, i) => byte ^ multiplyInField(coefficients[i]!, x))),
  }));
}

/**
 * The secret from two parts with different x-coordinates. Parts of different
 * secrets give a wrong secret, not always an error: check the result by
 * opening the identity with it.
 */
export function combineAdminKeyParts(parts: readonly AdminKeyPart[]): string {
  const [first] = parts;
  const second = parts.find((part) => part.x !== first?.x);
  if (!first || !second) throw new Error("Two different parts are needed.");
  const secret = combineShares([first, second].map((part) => Uint8Array.from([...base64ToBytes(part.y), part.x])));
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(secret);
  } catch {
    throw new Error("The parts do not belong together.");
  }
}

/**
 * What to print or show as a QR code: the administrator's name and two parts.
 * It opens the administrator key on any device of the person. It does not
 * contain the identity itself.
 */
export async function createAdminEmergencyCode(
  crypto: CryptoAdapter,
  adminUsername: string,
  secret: string,
): Promise<string> {
  const parts = await makeAdminKeyParts(crypto, secret, ADMIN_EMERGENCY_CODE_XS);
  const json = JSON.stringify({ v: 1, u: adminUsername, s: parts.map((part) => [part.x, part.y]) });
  const text = bytesToBase64(new TextEncoder().encode(json));
  return ADMIN_EMERGENCY_CODE_PREFIX + text.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Read an emergency code, also with the spaces and line breaks of a printout. */
export function readAdminEmergencyCode(text: string): { adminUsername: string; parts: AdminKeyPart[]; secret: string } {
  const compact = text.replace(/\s+/g, "");
  if (!compact.startsWith(ADMIN_EMERGENCY_CODE_PREFIX)) {
    throw new Error("This is not an administrator emergency code.");
  }
  try {
    const body = compact.slice(ADMIN_EMERGENCY_CODE_PREFIX.length).replace(/-/g, "+").replace(/_/g, "/");
    const padded = body.padEnd(Math.ceil(body.length / 4) * 4, "=");
    const parsed = JSON.parse(new TextDecoder().decode(base64ToBytes(padded))) as { v?: unknown; u?: unknown; s?: unknown };
    if (parsed.v !== 1 || typeof parsed.u !== "string" || !Array.isArray(parsed.s)) throw new Error("wrong shape");
    const parts = parsed.s.map((entry: unknown) => (Array.isArray(entry) ? { x: entry[0], y: entry[1] } : null));
    if (!parts.every(isAdminKeyPart)) throw new Error("wrong parts");
    return { adminUsername: parsed.u, parts, secret: combineAdminKeyParts(parts) };
  } catch {
    throw new Error("The administrator emergency code is damaged.");
  }
}
