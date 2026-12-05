/**
 * Chat rights of guest admissions (docs/accesscontrol.md §6.15, "chat from admission"):
 * record checks, what the server serves and which entries members trust.
 */
import {
  GUEST_ADMISSION_FORM,
  MAX_GUEST_ADMISSION_LIFETIME_MS,
  MAX_GUEST_CHAT_ADMISSION_LIFETIME_MS,
  guestAdmissionEnd,
  guestAdmissionMaxLifetime,
  guestAdmissionRecordProblem,
  parseGuestAdmissionExtension,
  guestChatMayRead,
  isGuestChatEntryShape,
  parseGuestAdmission,
  type GuestAdmissionRecord,
} from "../core/guestAdmissions";
import { MAX_GUEST_CHAT_INVITE_LIFETIME_MS, guestTicketRecordProblem, parseGuestTicket, GUEST_TICKET_FORM } from "../core/guestTickets";

const KEY = "-----BEGIN PUBLIC KEY-----\nabc\n-----END PUBLIC KEY-----";

function record(overrides: Partial<GuestAdmissionRecord> = {}): GuestAdmissionRecord {
  return {
    form: GUEST_ADMISSION_FORM,
    admissionId: "abcdefghijkl0123",
    ticketId: "ticket0123456789",
    dbId: "mchat_room",
    guestSigningKey: KEY,
    guestEncryptionKey: KEY,
    rights: ["call", "chatRead", "chatWrite"],
    readFrom: 1000,
    chat: { groupDocId: "group", readPrefixes: ["m_", "mg_"], writePrefix: "mg_abcdefghijkl0123_" },
    expiresAt: 10_000,
    createdAt: 0,
    ...overrides,
  };
}

describe("guest admissions with chat rights", () => {
  test("a record with chat rights names the group, what to read and a write prefix with the admission", () => {
    expect(guestAdmissionRecordProblem(record())).toBeNull();
    expect(guestAdmissionRecordProblem(record({ chat: undefined }))).toMatch(/group document/);
    // A generated id (hex ObjectId) is a group document too.
    expect(guestAdmissionRecordProblem(record({ chat: { groupDocId: "6a1f00aa11bb22cc33dd44ee", readPrefixes: ["m_", "mg_"], writePrefix: "mg_abcdefghijkl0123_" } }))).toBeNull();
    expect(guestAdmissionRecordProblem(record({ chat: { groupDocId: "group", readPrefixes: [] } }))).toMatch(/prefixes/);
    expect(guestAdmissionRecordProblem(record({ chat: { groupDocId: "group", readPrefixes: ["m_"], writePrefix: "m_" } }))).toMatch(/names the admission/);
    expect(guestAdmissionRecordProblem(record({ chat: { groupDocId: "group", readPrefixes: ["m_"], writePrefix: "mg_abcdefghijkl0123_" } }))).toMatch(/read what it writes/);
    expect(guestAdmissionRecordProblem(record({ rights: ["call", "chatRead"] }))).toMatch(/chatWrite/);
    expect(guestAdmissionRecordProblem(record({ rights: ["call"] }))).toMatch(/chatRead/);
    expect(guestAdmissionMaxLifetime(["call"])).toBe(MAX_GUEST_ADMISSION_LIFETIME_MS);
    expect(guestAdmissionMaxLifetime(["call", "chatRead"])).toBe(MAX_GUEST_CHAT_ADMISSION_LIFETIME_MS);
    const parsed = parseGuestAdmission(JSON.parse(JSON.stringify(record())));
    expect(parsed?.chat).toEqual(record().chat);
  });

  test("the guest reads the group document always, the chat's documents from readFrom on, nothing else", () => {
    const chat = record().chat!;
    expect(guestChatMayRead(chat, 1000, "group", 0)).toBe(true);
    expect(guestChatMayRead(chat, 1000, "m_202612_x", 999)).toBe(false);
    expect(guestChatMayRead(chat, 1000, "m_202612_x", 1000)).toBe(true);
    expect(guestChatMayRead(chat, 1000, "gl_ticket", 5000)).toBe(false);
  });

  test("members trust a guest's entry only under its prefix, the group's key and while the admission lasted", () => {
    const admission = { record: record(), createdAtTrusted: 1000 };
    const entry = { entryType: "doc_create", docId: "mg_abcdefghijkl0123_1", decryptionKeyId: "$sealed:group", receivedAt: 2000 };
    expect(isGuestChatEntryShape(admission, entry, "mchat_room")).toBe(true);
    expect(isGuestChatEntryShape(admission, { ...entry, docId: "m_202612_fake" }, "mchat_room")).toBe(false);
    expect(isGuestChatEntryShape(admission, { ...entry, decryptionKeyId: "default" }, "mchat_room")).toBe(false);
    expect(isGuestChatEntryShape(admission, { ...entry, entryType: "doc_delete" }, "mchat_room")).toBe(false);
    expect(isGuestChatEntryShape(admission, { ...entry, entryType: "attachment_chunk" }, "mchat_room")).toBe(false);
    expect(isGuestChatEntryShape({ ...admission, record: record({ rights: ["call", "chatRead", "chatWrite", "attachments"] }) }, { ...entry, entryType: "attachment_chunk" }, "mchat_room")).toBe(true);
    expect(isGuestChatEntryShape(admission, { ...entry, receivedAt: 20_000 }, "mchat_room")).toBe(false);
    expect(isGuestChatEntryShape(admission, entry, "mchat_other")).toBe(false);
    // No key material from a guest, and nothing without a trusted witness.
    expect(isGuestChatEntryShape(admission, { ...entry, recipients: { epoch: 999, bundle: "", wraps: [] } }, "mchat_room")).toBe(false);
    expect(isGuestChatEntryShape(admission, { ...entry, receivedAt: undefined }, "mchat_room")).toBe(false);
    // Never past the longest lifetime, whatever the record says.
    const long = { record: record({ expiresAt: 10 ** 13 }), createdAtTrusted: 1000 };
    expect(isGuestChatEntryShape(long, { ...entry, receivedAt: 1000 + 40 * 24 * 60 * 60 * 1000 }, "mchat_room")).toBe(false);
  });

  test("chat invitations: PIN required, longer lifetime, extensions move the end", () => {
    const ticket = {
      form: GUEST_TICKET_FORM,
      ticketId: "ticket0123456789",
      mode: "knock" as const,
      publicKey: KEY,
      dbId: "mchat_room",
      expiresAt: 10_000,
      displayName: "Chat",
      revoked: false,
      createdAt: 0,
    };
    expect(guestTicketRecordProblem(ticket)).toBeNull();
    expect(guestTicketRecordProblem({ ...ticket, purpose: "chat" })).toMatch(/need a PIN/);
    expect(guestTicketRecordProblem({ ...ticket, purpose: "other" as never })).toMatch(/unknown purpose/);
    expect(parseGuestTicket(JSON.parse(JSON.stringify({ ...ticket, purpose: "chat" })))?.purpose).toBe("chat");

    expect(guestAdmissionMaxLifetime(["call", "chatRead"], true)).toBe(MAX_GUEST_CHAT_INVITE_LIFETIME_MS);
    // Without chat rights a chat invitation is a call like any other.
    expect(guestAdmissionMaxLifetime(["call"], true)).toBe(MAX_GUEST_ADMISSION_LIFETIME_MS);
    const long = record({ expiresAt: 10 ** 13 });
    expect(guestAdmissionEnd({ record: long, createdAtTrusted: 1000 })).toBe(1000 + MAX_GUEST_CHAT_ADMISSION_LIFETIME_MS);
    expect(guestAdmissionEnd({ record: long, createdAtTrusted: 1000, validSince: 5000, maxLifetimeMs: MAX_GUEST_CHAT_INVITE_LIFETIME_MS })).toBe(
      5000 + MAX_GUEST_CHAT_INVITE_LIFETIME_MS,
    );
    expect(parseGuestAdmissionExtension({ form: "guestadmissionextension", admissionId: "abcdefghijkl0123", expiresAt: 99 })?.expiresAt).toBe(99);
    expect(parseGuestAdmissionExtension({ form: "guestadmissionextension", admissionId: "x", expiresAt: 99 })).toBeNull();
    expect(parseGuestAdmissionExtension({ form: "guestadmissionextension", admissionId: "abcdefghijkl0123" })).toBeNull();
  });
});
