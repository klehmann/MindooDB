/**
 * Relay tickets: short-lived proof that the caller is a member of a tenant on
 * this server, for a TCP relay run by the server operator (haven-mail-relay,
 * github.com/klehmann/haven-mail-relay). Browsers have no sockets; the relay
 * tunnels IMAP/SMTP/HTTPS for them with TLS end to end, and must not be open
 * to everyone. The relay holds only the public key and checks the signature,
 * so it needs no database and no access to the server.
 *
 * Format: `base64url(JSON payload) "." base64url(Ed25519 signature over the
 * first part)`. Payload:
 *
 * - `v`: 1
 * - `aud`: {@link RELAY_TICKET_AUDIENCE}
 * - `tid`: tenant id (the relay rate-limits per tenant)
 * - `sub`: first 16 bytes of SHA-256 over the member's device key, hex; it
 *   lets the relay rate-limit per member without learning who it is
 * - `iat`, `exp`: seconds since the epoch
 *
 * Enabled by `MINDOODB_RELAY_TICKET_KEY`: an Ed25519 private key, PKCS#8 PEM
 * or its base64 DER. Unset, `POST /:tenantId/relay-tickets` answers 503.
 */

export const RELAY_TICKET_AUDIENCE = "mindoo-mail-relay";
export const RELAY_TICKET_TTL_SECONDS = 300;

export interface RelayTicketPayload {
  v: 1;
  aud: typeof RELAY_TICKET_AUDIENCE;
  tid: string;
  sub: string;
  iat: number;
  exp: number;
}

const encoder = new TextEncoder();
const utf8 = (text: string): Uint8Array<ArrayBuffer> => encoder.encode(text) as Uint8Array<ArrayBuffer>;

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const normalized = text.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(normalized + "=".repeat((4 - (normalized.length % 4)) % 4));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function pemBody(pem: string): string {
  return pem
    .replace(/-----BEGIN [^-]+-----/, "")
    .replace(/-----END [^-]+-----/, "")
    .replace(/\s+/g, "");
}

/** The signing key from `MINDOODB_RELAY_TICKET_KEY`, or null when unset. Throws on a malformed key. */
export async function importRelayTicketKey(value: string | undefined): Promise<CryptoKey | null> {
  const text = value?.trim();
  if (!text) return null;
  const der = fromBase64(pemBody(text));
  return await crypto.subtle.importKey("pkcs8", der, { name: "Ed25519" }, false, ["sign"]);
}

async function subjectOf(principal: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", utf8(principal)));
  return Array.from(digest.subarray(0, 16), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function issueRelayTicket(input: {
  key: CryptoKey;
  tenantId: string;
  principal: string;
  now?: number;
  ttlSeconds?: number;
}): Promise<{ ticket: string; expiresAt: number }> {
  const iat = Math.floor((input.now ?? Date.now()) / 1000);
  const exp = iat + (input.ttlSeconds ?? RELAY_TICKET_TTL_SECONDS);
  const payload: RelayTicketPayload = {
    v: 1,
    aud: RELAY_TICKET_AUDIENCE,
    tid: input.tenantId,
    sub: await subjectOf(input.principal),
    iat,
    exp,
  };
  const body = base64url(utf8(JSON.stringify(payload)));
  const signature = new Uint8Array(
    await crypto.subtle.sign({ name: "Ed25519" }, input.key, utf8(body)),
  );
  return { ticket: `${body}.${base64url(signature)}`, expiresAt: exp * 1000 };
}

/**
 * Checks a ticket against one or more public keys (raw 32-byte Ed25519,
 * base64 or base64url). Returns the payload, or null when the signature,
 * audience or expiry does not hold. The relay has its own copy of this logic.
 */
export async function verifyRelayTicket(
  ticket: string,
  publicKeys: string[],
  now = Date.now(),
): Promise<RelayTicketPayload | null> {
  const [body, signature, extra] = ticket.split(".");
  if (!body || !signature || extra !== undefined) return null;
  let payload: RelayTicketPayload;
  try {
    payload = JSON.parse(new TextDecoder().decode(fromBase64(body))) as RelayTicketPayload;
  } catch {
    return null;
  }
  if (payload.v !== 1 || payload.aud !== RELAY_TICKET_AUDIENCE || typeof payload.tid !== "string") return null;
  const seconds = Math.floor(now / 1000);
  if (typeof payload.exp !== "number" || payload.exp < seconds || payload.iat > seconds + 60) return null;
  for (const publicKey of publicKeys) {
    try {
      const key = await crypto.subtle.importKey("raw", fromBase64(publicKey), { name: "Ed25519" }, false, [
        "verify",
      ]);
      if (await crypto.subtle.verify({ name: "Ed25519" }, key, fromBase64(signature), utf8(body))) {
        return payload;
      }
    } catch {
      // not a usable key; try the next
    }
  }
  return null;
}
