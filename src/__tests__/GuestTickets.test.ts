/**
 * Guest tickets (docs/accesscontrol.md §6.14): the Argon2id implementation the
 * PIN hash rests on, the record checks, PIN normalization, and the server's
 * PIN/lock/quota bookkeeping (GuestTicketService) against a stub directory.
 */
import { randomBytes } from "crypto";

import { argon2id, blake2b } from "../core/crypto/argon2id";
import {
  GUEST_TICKET_MAX_FAILED_PINS,
  guestTicketDepositPrefix,
  guestTicketRecordProblem,
  hashGuestTicketPin,
  isGuestTicketEntryShape,
  normalizeGuestTicketPin,
  parseGuestTicket,
  verifyGuestTicketPin,
  type GuestTicketInfo,
  type GuestTicketRecord,
} from "../core/guestTickets";
import { validateAccessPolicy } from "../core/accesscontrol/types";
import { parsePolicyDoc } from "../core/accesscontrol/directoryProjection";
import { GuestTicketService } from "../server/GuestTicketService";
import { MemoryServerDataStore } from "../server/ServerDataStore";
import { GuestTicketPinWorkerPool } from "../node/server/GuestTicketPinWorker";
import { decodeGuestLink, encodeGuestLink } from "../guest/guestLink";
import { unwrapGuestContentKey, wrapGuestContentKey } from "../guest/guestKeyWrap";
import { NodeCryptoAdapter } from "../node/crypto/NodeCryptoAdapter";

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const rand = (n: number) => new Uint8Array(randomBytes(n));
const SMALL = { memoryKiB: 1024, iterations: 1 };

describe("BLAKE2b and Argon2id", () => {
  test("BLAKE2b-512 of 'abc' (RFC 7693, appendix A)", () => {
    expect(hex(blake2b(new TextEncoder().encode("abc")))).toBe(
      "ba80a53f981c4d0d6a2797b69f12f6e94c212f14685ac4b74b12bb6fdbffa2d17d87c5392aab792dc252d5de4533cc9518d38aa8dbf1925ab92386edd4009923",
    );
  });

  test("Argon2id test vector (RFC 9106 §5.3)", () => {
    const tag = argon2id(
      new Uint8Array(32).fill(1),
      new Uint8Array(16).fill(2),
      { memoryKiB: 32, iterations: 3, parallelism: 4, hashLength: 32 },
      { secret: new Uint8Array(8).fill(3), associatedData: new Uint8Array(12).fill(4) },
    );
    expect(hex(tag)).toBe("0d640df58d78766c08c037a34a8b53c9d01ef0452d75b65eb52520e96b01e659");
  });

  test("larger memory: several address blocks per segment, several passes and lanes", () => {
    // Expected values computed with @noble/hashes 1.8.0 (argon2id), an independent implementation.
    const e = new TextEncoder();
    expect(hex(argon2id(e.encode("password"), e.encode("somesalt"), { memoryKiB: 1024, iterations: 2, parallelism: 1, hashLength: 32 }))).toBe(
      "ec57ec9c0eaf51eeea2e92ffdcaa9cdee478f1927215b515b7b8d66657f41ed9",
    );
    expect(hex(argon2id(e.encode("pw"), e.encode("saltsalt"), { memoryKiB: 4096, iterations: 3, parallelism: 3, hashLength: 40 }))).toBe(
      "570b81ab15e23a7265ea8ebbd7b4fdeb37871149f8258725170629de069ac4526be94d029da5b415",
    );
  });
});

describe("guest ticket records", () => {
  const ticketId = "abcdefghij0123456789";
  const base = (): GuestTicketRecord => ({
    form: "guestticket",
    ticketId,
    mode: "deposit",
    publicKey: "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEA\n-----END PUBLIC KEY-----",
    dbId: "mmail_grant1",
    docIdPrefix: guestTicketDepositPrefix(ticketId),
    maxDocs: 1,
    expiresAt: Date.now() + 1000,
    pin: hashGuestTicketPin("123456", rand, SMALL),
    displayName: "Jane Doe",
    revoked: false,
    createdAt: Date.now(),
  });

  test("PIN normalization: case, spaces, Unicode compatibility", () => {
    expect(normalizeGuestTicketPin(" Ab 12\t")).toBe("ab12");
    expect(normalizeGuestTicketPin("ＡＢ１２")).toBe("ab12");
  });

  test("hash and verify", () => {
    const hash = hashGuestTicketPin("Secret 99", rand, SMALL);
    expect(verifyGuestTicketPin("secret99", hash)).toBe(true);
    expect(verifyGuestTicketPin("secret98", hash)).toBe(false);
    expect(() => hashGuestTicketPin("12", rand, SMALL)).toThrow(/at least 4/);
    // Parameters outside the server's bounds are refused, not computed.
    expect(() => verifyGuestTicketPin("secret99", { ...hash, memoryKiB: 1 << 22 })).toThrow(/out of bounds/);
  });

  test("structure: deposit prefix, mailbox target, read needs a document", () => {
    expect(guestTicketRecordProblem(base())).toBeNull();
    expect(guestTicketRecordProblem({ ...base(), rememberDays: 30 })).toBeNull();
    expect(guestTicketRecordProblem({ ...base(), rememberDays: 31 })).toMatch(/rememberDays/);
    expect(guestTicketRecordProblem({ ...base(), rememberDays: 1.5 })).toMatch(/rememberDays/);
    expect(guestTicketRecordProblem({ ...base(), docIdPrefix: "memo_" })).toMatch(/memo_tabcdefghij0123456789/);
    expect(guestTicketRecordProblem({ ...base(), dbId: "mcal_grant1" })).toMatch(/mailbox/);
    expect(guestTicketRecordProblem({ ...base(), dbId: "contacts" })).toMatch(/not a personal, team or shared ticket database/);
    // Shared ticket databases (speakers' folders of Mindoo Events): deposit and read.
    expect(guestTicketRecordProblem({ ...base(), dbId: "gfolders_events" })).toBeNull();
    expect(guestTicketRecordProblem({ ...base(), mode: "read", dbId: "gfolders_events", docId: "gfolder_lena", docIdPrefix: undefined, maxDocs: undefined })).toBeNull();
    expect(guestTicketRecordProblem({ ...base(), dbId: "gfolders_" })).toMatch(/not a personal/);
    expect(guestTicketRecordProblem({ ...base(), mode: "read", dbId: "mshare_grant1" })).toMatch(/one document/);
    expect(guestTicketRecordProblem({ ...base(), mode: "read", dbId: "mshare_grant1", docId: "msg_1", docIdPrefix: undefined })).toBeNull();
    expect(guestTicketRecordProblem({ ...base(), pin: { ...base().pin, iterations: 99 } })).toMatch(/PIN/);
  });

  test("parse round trip and entry shape", () => {
    const record = base();
    expect(parseGuestTicket(JSON.parse(JSON.stringify(record)))).toEqual(record);
    expect(parseGuestTicket({ form: "personalshares" })).toBeNull();
    const ok = { entryType: "doc_create", docId: `${record.docIdPrefix}_1`, decryptionKeyId: `$sealed:${record.docIdPrefix}_1` };
    expect(isGuestTicketEntryShape(record, ok, "mmail_grant1")).toBe(true);
    expect(isGuestTicketEntryShape(record, ok, "mmail_other")).toBe(false);
    expect(isGuestTicketEntryShape(record, { ...ok, entryType: "doc_change" }, "mmail_grant1")).toBe(false);
    expect(isGuestTicketEntryShape(record, { ...ok, decryptionKeyId: "default" }, "mmail_grant1")).toBe(false);
    expect(isGuestTicketEntryShape(record, { ...ok, docId: "memo_x", decryptionKeyId: "$sealed:memo_x" }, "mmail_grant1")).toBe(false);
  });

  test("tenant policy fields", () => {
    expect(() => validateAccessPolicy({ guestTickets: "members", guestTicketLimits: { maxLifetimeMs: 1000, maxBytes: 10 } })).not.toThrow();
    expect(() => validateAccessPolicy({ guestTickets: "all" as never })).toThrow(/guestTickets/);
    expect(() => validateAccessPolicy({ guestTicketLimits: { maxBytes: -1 } })).toThrow(/positive/);
    expect(() => validateAccessPolicy({ guestTicketLimits: { other: 1 } as never })).toThrow(/unknown/);
    const parsed = parsePolicyDoc({ guestTickets: "rules", guestTicketLimits: { maxBytes: 5, maxLifetimeMs: "x" } });
    expect(parsed.guestTickets).toBe("rules");
    expect(parsed.guestTicketLimits).toEqual({ maxBytes: 5, maxLifetimeMs: undefined });
  });
});

describe("GuestTicketService (server bookkeeping)", () => {
  const KEY = "-----BEGIN PUBLIC KEY-----\nguest\n-----END PUBLIC KEY-----";

  function stub(record: Partial<GuestTicketRecord> = {}) {
    const info: GuestTicketInfo = {
      ticketId: "abcdefghij0123456789",
      docId: "ptkt_abcdefghij0123456789",
      record: {
        form: "guestticket",
        ticketId: "abcdefghij0123456789",
        mode: "read",
        publicKey: KEY,
        dbId: "mshare_g",
        docId: "msg_1",
        maxUses: 2,
        expiresAt: Date.now() + 60000,
        pin: hashGuestTicketPin("2468", rand, SMALL),
        displayName: "Jane",
        revoked: false,
        createdAt: 0,
        ...record,
      },
      creatorSigningKey: "owner",
      createdAtTrusted: 0,
      owner: { prefix: "mshare_", grantDocId: "g" },
      deleted: false,
    };
    const directory = {
      current: info,
      async evaluateGuestTicket(key: string) {
        return key === KEY
          ? { ok: true as const, ticket: directory.current, limits: { maxDocs: directory.current.record.maxDocs ?? 1, maxUses: directory.current.record.maxUses ?? 1, maxBytes: 100 } }
          : { ok: false as const, reason: "unknown guest ticket" };
      },
      async getGuestTicket() {
        return directory.current;
      },
      async isGuestTicketOwner(_id: string, key: string) {
        return key === "owner";
      },
    };
    return directory;
  }

  test("wrong PINs count in total and lock; a new PIN hash starts over", async () => {
    const directory = stub();
    const data = new MemoryServerDataStore();
    const service = new GuestTicketService(directory, data, "t/guest-tickets.json");
    for (let i = 1; i < GUEST_TICKET_MAX_FAILED_PINS; i++) {
      expect(await service.signIn(KEY, "0000")).toMatchObject({ ok: false, remainingPinAttempts: GUEST_TICKET_MAX_FAILED_PINS - i });
    }
    // A correct PIN in between does not reset the count.
    expect(await service.signIn(KEY, "2468")).toEqual({ ok: true, ticketId: "abcdefghij0123456789" });
    expect(await service.signIn(KEY, "0000")).toMatchObject({ ok: false, locked: true, remainingPinAttempts: 0 });
    expect(await service.signIn(KEY, "2468")).toMatchObject({ ok: false, locked: true });
    expect(await service.check(KEY)).toMatchObject({ known: true, ok: false });
    expect(await service.isActive("abcdefghij0123456789", KEY)).toBe(false);

    // Persisted: a fresh service (server restart) sees the lock.
    const restarted = new GuestTicketService(directory, data, "t/guest-tickets.json");
    expect(await restarted.signIn(KEY, "2468")).toMatchObject({ ok: false, locked: true });
    expect((await restarted.statusFor("owner", ["abcdefghij0123456789"]))[0]).toMatchObject({ locked: true, failedPinAttempts: 5, uses: 1 });
    expect(await restarted.statusFor("someone else", ["abcdefghij0123456789"])).toEqual([]);

    directory.current = { ...directory.current, record: { ...directory.current.record, pin: hashGuestTicketPin("1357", rand, SMALL) } };
    expect(await restarted.signIn(KEY, "1357")).toEqual({ ok: true, ticketId: "abcdefghij0123456789" });
    // maxUses 2: both sign-ins counted, the third is refused.
    expect(await restarted.signIn(KEY, "1357")).toMatchObject({ ok: false, reason: expect.stringMatching(/spent/) });
  });

  test("deposit quotas over documents and bytes", () => {
    const service = new GuestTicketService(stub({ mode: "deposit" }), new MemoryServerDataStore(), "k");
    const limits = { maxDocs: 2, maxBytes: 100 };
    expect(service.recordDeposit("t1", { isCreate: true, bytes: 40 }, limits)).toBeNull();
    expect(service.recordDeposit("t1", { isCreate: false, bytes: 40 }, limits)).toBeNull();
    expect(service.recordDeposit("t1", { isCreate: false, bytes: 40 }, limits)).toMatch(/100 bytes/);
    expect(service.recordDeposit("t1", { isCreate: true, bytes: 10 }, limits)).toBeNull();
    expect(service.recordDeposit("t1", { isCreate: true, bytes: 1 }, limits)).toMatch(/2 document/);
    // Another ticket has its own counters.
    expect(service.recordDeposit("t2", { isCreate: true, bytes: 100 }, limits)).toBeNull();
  });

  test("parallel wrong PINs are counted one after the other: never more than five guesses", async () => {
    const directory = stub();
    const service = new GuestTicketService(directory, new MemoryServerDataStore(), "k");
    const results = await Promise.all(Array.from({ length: 12 }, () => service.signIn(KEY, "0000")));
    const guessed = results.filter((r) => !r.ok && "remainingPinAttempts" in r && r.remainingPinAttempts !== undefined);
    expect(guessed).toHaveLength(GUEST_TICKET_MAX_FAILED_PINS);
    expect(results.filter((r) => !r.ok && r.locked).length).toBe(12 - GUEST_TICKET_MAX_FAILED_PINS + 1);
  });

  test("the worker-thread verifier agrees with the inline one and keeps the event loop free", async () => {
    const pool = new GuestTicketPinWorkerPool({ size: 2 });
    try {
      const hash = hashGuestTicketPin("Pin 2468", rand, { memoryKiB: 8192, iterations: 2 });
      let ticks = 0;
      const timer = setInterval(() => ticks++, 5);
      const [right, wrong] = await Promise.all([pool.verify("pin2468", hash), pool.verify("pin2469", hash)]);
      clearInterval(timer);
      expect(right).toBe(true);
      expect(wrong).toBe(false);
      expect(ticks).toBeGreaterThan(0);
      const service = new GuestTicketService(stub({ pin: hash }), new MemoryServerDataStore(), "k", {
        verifyPin: (pin, h) => pool.verify(pin, h),
      });
      expect(await service.signIn(KEY, "PIN 2468")).toMatchObject({ ok: true });
    } finally {
      await pool.close();
    }
  });

});

describe("guest links", () => {
  const pem = "-----BEGIN PUBLIC KEY-----\n" + "A".repeat(70) + "\n-----END PUBLIC KEY-----";
  test("round trip; only https or loopback http servers", () => {
    const link = {
      mode: "upload" as const,
      serverUrl: "https://sync.example.com",
      tenantId: "acme",
      displayName: "Jane Doe",
      pinHint: "Ihr Geburtsdatum",
      deposit: { ticketId: "abcdefghij0123456789", privateKey: "MC4CAQAwBQYDK2VwBCIEI", dbId: "mmail_g1", depositKey: pem },
    };
    const fragment = encodeGuestLink(link);
    expect(fragment.startsWith("v1.")).toBe(true);
    const decoded = decodeGuestLink(`#${fragment}`)!;
    expect(decoded.deposit?.depositKey.replace(/\s+/g, "")).toBe(pem.replace(/\s+/g, ""));
    expect({ ...decoded, deposit: undefined }).toEqual({ ...link, deposit: undefined });
    expect(decodeGuestLink(encodeGuestLink({ ...link, serverUrl: "http://sync.example.com" }))).toBeNull();
    expect(decodeGuestLink(encodeGuestLink({ ...link, serverUrl: "http://127.0.0.1:1661" }))?.serverUrl).toBe("http://127.0.0.1:1661");
    expect(decodeGuestLink(encodeGuestLink({ ...link, serverUrl: "javascript:alert(1)" }))).toBeNull();
    expect(decodeGuestLink("v1.garbage")).toBeNull();
    expect(decodeGuestLink(encodeGuestLink({ ...link, deposit: undefined }))).toBeNull();
  });

  test("folder: a folder to read, with hand-ins", () => {
    const read = { ticketId: "abcdefghij0123456780", privateKey: "MC4CAQAwBQYDK2VwBCIEJ", dbId: "gfolders_events", docId: "gfolder_lena", contentKey: "a".repeat(43) };
    const deposit = { ticketId: "abcdefghij0123456781", privateKey: "MC4CAQAwBQYDK2VwBCIEK", dbId: "gfolders_events", depositKey: pem };
    const link = { mode: "folder" as const, serverUrl: "https://sync.example.com", tenantId: "acme", displayName: "Mindoo Events", read, deposit };
    const decoded = decodeGuestLink(encodeGuestLink(link))!;
    expect(decoded.mode).toBe("folder");
    expect(decoded.read).toEqual(read);
    expect(decoded.deposit?.ticketId).toBe(deposit.ticketId);
    // Without hand-ins it still opens; without the folder it is no link.
    expect(decodeGuestLink(encodeGuestLink({ ...link, deposit: undefined }))?.deposit).toBeUndefined();
    expect(decodeGuestLink(encodeGuestLink({ ...link, read: undefined } as never))).toBeNull();
  });

  test("ui: the app page for the link, only https origins and plain relative paths", () => {
    const read = { ticketId: "abcdefghij0123456780", privateKey: "MC4CAQAwBQYDK2VwBCIEJ", dbId: "gfolders_events", docId: "gfolder_lena", contentKey: "a".repeat(43) };
    const base = { mode: "folder" as const, serverUrl: "https://sync.example.com", tenantId: "acme", displayName: "Mindoo Events", read };
    const ui = { app: "mindoodb-app-events", entry: "speaker", origin: "https://app-events.mindoodb.com", path: "guest/speaker.html" };
    expect(decodeGuestLink(encodeGuestLink({ ...base, ui }))?.ui).toEqual(ui);
    // "Remember this device": the page asks only when the link says the ticket allows it.
    expect(decodeGuestLink(encodeGuestLink({ ...base, rememberDays: 30 }))?.rememberDays).toBe(30);
    expect(decodeGuestLink(encodeGuestLink({ ...base, rememberDays: 99 }))?.rememberDays).toBeUndefined();
    expect(decodeGuestLink(encodeGuestLink({ ...base, ui: { ...ui, origin: "http://localhost:4840" } }))?.ui?.origin).toBe("http://localhost:4840");
    for (const bad of [
      { ...ui, origin: "http://evil.example.com" },
      { ...ui, origin: "javascript:alert(1)" },
      { ...ui, origin: "https://app.example.com/sub" },
      { ...ui, path: "/guest.html" },
      { ...ui, path: "../guest.html" },
      { ...ui, path: "guest.html?x=1" },
      { ...ui, app: "a b" },
    ]) {
      // A bad page is dropped; the link still opens with the host's own page.
      const decoded = decodeGuestLink(encodeGuestLink({ ...base, ui: bad }));
      expect({ bad, ui: decoded?.ui }).toEqual({ bad, ui: undefined });
      expect(decoded?.read).toEqual(read);
    }
  });
});

describe("content key wrapped with the password (kw)", () => {
  const crypto = new NodeCryptoAdapter();
  const contentKey = Buffer.from(randomBytes(32)).toString("base64url");
  const cheap = { memoryKiB: 1024, iterations: 1 };

  test("the password opens it, normalized like the PIN; another one does not", async () => {
    const wrapped = await wrapGuestContentKey(contentKey, "Sommer Regen 2027", crypto, cheap);
    expect(JSON.stringify(wrapped)).not.toContain(contentKey);
    expect(await unwrapGuestContentKey(wrapped, "sommerregen2027", crypto)).toBe(contentKey);
    await expect(unwrapGuestContentKey(wrapped, "Winter Regen 2027", crypto)).rejects.toThrow(/does not open/);
    // A tampered nonce fails the tag check.
    await expect(unwrapGuestContentKey({ ...wrapped, i: "AAAAAAAAAAAAAAAA" }, "Sommer Regen 2027", crypto)).rejects.toThrow(/does not open/);
  });

  test("the link carries kw instead of the key; a malformed or too costly one drops the read part", async () => {
    const wrapped = await wrapGuestContentKey(contentKey, "Sommer Regen 2027", crypto, cheap);
    const base = { mode: "folder" as const, serverUrl: "https://sync.example.com", tenantId: "acme", displayName: "Mindoo Events" };
    const read = { ticketId: "abcdefghij0123456780", privateKey: "MC4CAQAwBQYDK2VwBCIEJ", dbId: "gfolders_events", docId: "gfolder_lena" };
    const fragment = encodeGuestLink({ ...base, read: { ...read, wrappedKey: wrapped } });
    expect(fragment).not.toContain(contentKey);
    const decoded = decodeGuestLink(fragment)!;
    expect(decoded.read).toEqual({ ...read, wrappedKey: wrapped });
    expect(decoded.read?.contentKey).toBeUndefined();
    expect(decodeGuestLink(encodeGuestLink({ ...base, read: { ...read, wrappedKey: { ...wrapped, m: 1 << 20 } } }))?.read).toBeUndefined();
    expect(decodeGuestLink(encodeGuestLink({ ...base, read: { ...read, wrappedKey: { ...wrapped, c: "short" } } }))?.read).toBeUndefined();
    // Plain links keep working.
    expect(decodeGuestLink(encodeGuestLink({ ...base, read: { ...read, contentKey } }))?.read?.contentKey).toBe(contentKey);
  });
});

