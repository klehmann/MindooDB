/**
 * Relay tickets (server/relayTickets.ts): signed by the server, checked by the
 * mail relay with the public key only.
 */
import { generateKeyPairSync } from "crypto";

import { matchRoute } from "../cloudflare/http";
import {
  importRelayTicketKey,
  issueRelayTicket,
  RELAY_TICKET_AUDIENCE,
  RELAY_TICKET_TTL_SECONDS,
  verifyRelayTicket,
} from "../server/relayTickets";

function keyPair() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const pem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  // Raw 32-byte public key = last 32 bytes of the SPKI DER.
  const spki = publicKey.export({ format: "der", type: "spki" });
  const raw = Buffer.from(spki.subarray(spki.length - 32)).toString("base64");
  return { pem, raw };
}

describe("relay tickets", () => {
  it("issues a ticket the relay accepts with the public key", async () => {
    const { pem, raw } = keyPair();
    const key = (await importRelayTicketKey(pem))!;
    const now = Date.UTC(2026, 11, 2, 12, 0, 0);
    const { ticket, expiresAt } = await issueRelayTicket({ key, tenantId: "acme", principal: "device-key-pem", now });
    expect(expiresAt).toBe(now + RELAY_TICKET_TTL_SECONDS * 1000);
    const payload = await verifyRelayTicket(ticket, [raw], now + 1000);
    expect(payload).toMatchObject({ v: 1, aud: RELAY_TICKET_AUDIENCE, tid: "acme" });
    // The member is not named, only a stable hash.
    expect(payload!.sub).toMatch(/^[0-9a-f]{32}$/);
    expect(ticket).not.toContain("device-key-pem");
  });

  it("accepts the PEM body as plain base64 too, and is off without a key", async () => {
    const { pem } = keyPair();
    const body = pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
    expect(await importRelayTicketKey(body)).not.toBeNull();
    expect(await importRelayTicketKey("")).toBeNull();
    expect(await importRelayTicketKey(undefined)).toBeNull();
  });

  it("refuses expired, tampered and foreign-key tickets", async () => {
    const { pem, raw } = keyPair();
    const other = keyPair();
    const key = (await importRelayTicketKey(pem))!;
    const now = Date.UTC(2026, 11, 2, 12, 0, 0);
    const { ticket } = await issueRelayTicket({ key, tenantId: "acme", principal: "p", now });
    expect(await verifyRelayTicket(ticket, [raw], now + (RELAY_TICKET_TTL_SECONDS + 1) * 1000)).toBeNull();
    expect(await verifyRelayTicket(ticket, [other.raw], now)).toBeNull();
    const [body, signature] = ticket.split(".");
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body!, "base64url").toString()), tid: "evil" }))
      .toString("base64url");
    expect(await verifyRelayTicket(`${forged}.${signature}`, [raw], now)).toBeNull();
    // Key rotation: any of several public keys may match.
    expect(await verifyRelayTicket(ticket, [other.raw, raw], now)).not.toBeNull();
  });

  it("routes POST /:tenantId/relay-tickets on Cloudflare", () => {
    expect(matchRoute("POST", "/acme/relay-tickets")).toEqual({ kind: "relayTicket", tenantId: "acme" });
    expect(matchRoute("GET", "/acme/relay-tickets").kind).not.toBe("relayTicket");
  });
});
