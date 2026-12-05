/**
 * Guest admissions (docs/accesscontrol.md §6.15): a member lets a guest who
 * knocked with a knock ticket (guestTickets.ts) into a call.
 *
 * The guest's browser made its own key pair when it opened the link
 * (Ed25519 to sign, RSA-OAEP to receive keys); it sent only the public halves
 * with its knock. The admission names exactly these keys. Whoever has the link
 * (and the PIN) can only knock; only the browser holding the admitted private
 * key gets in.
 *
 * An admission is a personal document `pgst_<admissionId>` in `userdirectory`,
 * `$publicinfos`-encrypted so the sync server and the media gateway can check
 * it, written by a device of a member who can read the call's database. It
 * holds no name: the name the guest typed stays inside the room, encrypted.
 *
 * Any member who can read the database may end an admission early with a
 * revocation `pgrv_<admissionId>_<random>`: letting someone in needs the rule,
 * putting them out does not.
 */

import { MAX_GUEST_CHAT_INVITE_LIFETIME_MS } from "./guestTickets";

/** Id prefix of guest admissions in `userdirectory`. */
export const GUEST_ADMISSION_DOC_ID_PREFIX = "pgst_";
/** Id prefix of guest admission revocations in `userdirectory`. */
export const GUEST_ADMISSION_REVOCATION_DOC_ID_PREFIX = "pgrv_";
/** Id prefix of guest admission extensions in `userdirectory` (§6.16). */
export const GUEST_ADMISSION_EXTENSION_DOC_ID_PREFIX = "pgex_";

export const GUEST_ADMISSION_FORM = "guestadmission";
export const GUEST_ADMISSION_REVOCATION_FORM = "guestadmissionrevocation";
export const GUEST_ADMISSION_EXTENSION_FORM = "guestadmissionextension";

/** Admission ids: 12 to 40 lowercase letters and digits. */
export const GUEST_ADMISSION_ID_REGEX = /^[a-z0-9]{12,40}$/;

/** Longest an admission may last (a meeting, plus some slack). */
export const MAX_GUEST_ADMISSION_LIFETIME_MS = 24 * 60 * 60 * 1000;
/** Longest an admission with chat rights may last: a meeting's chat stays readable a while after it. */
export const MAX_GUEST_CHAT_ADMISSION_LIFETIME_MS = 31 * 24 * 60 * 60 * 1000;

/**
 * What one admitted guest may write into a chat in all (documents and bytes,
 * attachments included), counted by the server like a deposit ticket's quota.
 */
export const GUEST_CHAT_WRITE_LIMITS = { maxDocs: 2000, maxBytes: 200 * 1024 * 1024 } as const;

/** Document id prefixes: a lowercase letter, then letters, digits and `_`. */
const DOC_PREFIX_REGEX = /^[a-z][a-z0-9_]{0,63}$/;

/**
 * Which documents of the database a guest with chat rights reaches
 * (docs/accesscontrol.md §6.15, "chat from admission"). The server serves
 * only these, and of them only what it witnessed from `readFrom` on, plus
 * every entry of the group document (its key series is how the guest reads).
 * The guest writes only documents whose id starts with `writePrefix`, which
 * names the admission, so whose a document is follows from its id.
 */
export interface GuestAdmissionChat {
  /** The group document whose key series encrypts the chat (the guest is one of its readers). */
  groupDocId: string;
  /** Id prefixes of the documents the guest reads, e.g. `m_` and `mg_`. */
  readPrefixes: string[];
  /** With `chatWrite`: the prefix of the guest's own documents, ending in `<admissionId>_`. */
  writePrefix?: string;
}

/**
 * What an admitted guest may do. Stage 1 knows only `call`: the call's live
 * sub-channels (`call:<id>`) of the database and a media token. The chat
 * rights are reserved for guests who read and write a meeting's chat.
 */
export type GuestAdmissionRight = "call" | "chatRead" | "chatWrite" | "attachments";

const RIGHTS: readonly GuestAdmissionRight[] = ["call", "chatRead", "chatWrite", "attachments"];

export interface GuestAdmissionRecord {
  form: typeof GUEST_ADMISSION_FORM;
  admissionId: string;
  /** The knock ticket the guest came with. */
  ticketId: string;
  /** The call's database (the knock ticket's). */
  dbId: string;
  /** SPKI PEM of the Ed25519 key the guest's browser made. */
  guestSigningKey: string;
  /** SPKI PEM of the guest's RSA-OAEP key; members seal keys for the guest to it. */
  guestEncryptionKey: string;
  rights: GuestAdmissionRight[];
  /** Chat rights: entries witnessed before this time stay out of the guest's reach. */
  readFrom?: number;
  /** Chat rights: which documents. */
  chat?: GuestAdmissionChat;
  /** ms since epoch, server clock. */
  expiresAt: number;
  /** ms since epoch, client clock (informational). */
  createdAt: number;
}

/**
 * A member moved an admission's end (§6.16): the latest extension a member
 * who can read the database wrote counts, and the admission's lifetime limit
 * is measured from when the server witnessed it.
 */
export interface GuestAdmissionExtensionRecord {
  form: typeof GUEST_ADMISSION_EXTENSION_FORM;
  admissionId: string;
  /** The new end, ms since epoch, server clock. */
  expiresAt: number;
  /** ms since epoch, client clock (informational). */
  extendedAt: number;
}

export interface GuestAdmissionRevocationRecord {
  form: typeof GUEST_ADMISSION_REVOCATION_FORM;
  admissionId: string;
  /** ms since epoch, client clock (informational). */
  revokedAt: number;
}

/** An admission as the directory resolved it. */
export interface GuestAdmissionInfo {
  admissionId: string;
  docId: string;
  record: GuestAdmissionRecord;
  /** Signing key of the member's device that let the guest in. */
  admittedBySigningKey: string;
  /** Trusted time of the admission's `doc_create`. */
  createdAtTrusted: number;
  /** A member ended it (`pgrv_`) or its writer deleted it. */
  revoked: boolean;
  /**
   * Since when its lifetime counts: the creation, or the trusted time of the
   * extension (`pgex_`) that set `record.expiresAt`. Default `createdAtTrusted`.
   */
  validSince?: number;
  /** Its longest lifetime from `validSince` (chat invitations last longer). Default by rights. */
  maxLifetimeMs?: number;
  /** It came from a chat invitation (a knock ticket with `purpose: "chat"`). */
  chatInvitation?: boolean;
}

/** What a guest admission token may do, as the sync server's gate reports it. */
export interface GuestAdmissionAccess {
  admissionId: string;
  dbId: string;
  rights: GuestAdmissionRight[];
  readFrom?: number;
  chat?: GuestAdmissionChat;
  /** The guest's RSA key (the server wraps what it serves the guest to it). */
  guestEncryptionKey?: string;
}

/** The longest lifetime an admission with these rights may have. */
export function guestAdmissionMaxLifetime(rights: readonly GuestAdmissionRight[], chatInvitation = false): number {
  if (chatInvitation && rights.includes("chatRead")) return MAX_GUEST_CHAT_INVITE_LIFETIME_MS;
  return rights.includes("chatRead") ? MAX_GUEST_CHAT_ADMISSION_LIFETIME_MS : MAX_GUEST_ADMISSION_LIFETIME_MS;
}

/** When an admission ends at the latest: its end, capped to its lifetime limit. */
export function guestAdmissionEnd(
  admission: Pick<GuestAdmissionInfo, "record" | "createdAtTrusted" | "validSince" | "maxLifetimeMs">,
): number {
  const since = admission.validSince ?? admission.createdAtTrusted;
  return Math.min(admission.record.expiresAt, since + (admission.maxLifetimeMs ?? guestAdmissionMaxLifetime(admission.record.rights)));
}

/** Whether a guest with chat access may read `docId` at witness time `at` (ms). */
export function guestChatMayRead(chat: GuestAdmissionChat, readFrom: number | undefined, docId: string, at: number): boolean {
  if (docId === chat.groupDocId) return true;
  if (!chat.readPrefixes.some((prefix) => docId.startsWith(prefix))) return false;
  return readFrom === undefined || at >= readFrom;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (isObject(value) && "val" in value) return String(value.val);
  return null;
}

function num(value: unknown): number | undefined {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(n) ? n : undefined;
}

/** Structural checks before writing and when reading; validity is the directory's. */
export function guestAdmissionRecordProblem(record: GuestAdmissionRecord): string | null {
  if (!GUEST_ADMISSION_ID_REGEX.test(record.admissionId)) return "admission id must be 12 to 40 lowercase letters and digits";
  if (!/^[a-z0-9]{12,40}$/.test(record.ticketId)) return "ticket id missing";
  if (!/^[A-Za-z0-9_.:-]{1,200}$/.test(record.dbId)) return "database id missing";
  if (!record.guestSigningKey.includes("PUBLIC KEY") || record.guestSigningKey.length > 1000) {
    return "the guest's signing key is missing";
  }
  if (!record.guestEncryptionKey.includes("PUBLIC KEY") || record.guestEncryptionKey.length > 2000) {
    return "the guest's encryption key is missing";
  }
  if (record.rights.length === 0 || !record.rights.includes("call")) return "an admission includes the call";
  if (record.rights.some((right) => !RIGHTS.includes(right))) return "unknown right";
  if ((record.rights.includes("chatWrite") || record.rights.includes("attachments")) && !record.rights.includes("chatRead")) {
    return "writing to the chat needs reading it";
  }
  if (record.readFrom !== undefined && !Number.isFinite(record.readFrom)) return "readFrom must be a time";
  if (record.rights.includes("chatRead")) {
    const chat = record.chat;
    if (!chat || !/^[a-z0-9][a-z0-9_]{0,63}$/.test(chat.groupDocId)) return "chat rights need the chat's group document";
    if (!chat.readPrefixes.length || chat.readPrefixes.some((prefix) => !DOC_PREFIX_REGEX.test(prefix))) {
      return "chat rights need the prefixes of the documents to read";
    }
    if (record.rights.includes("chatWrite")) {
      if (!chat.writePrefix || !DOC_PREFIX_REGEX.test(chat.writePrefix) || !chat.writePrefix.endsWith(`${record.admissionId}_`)) {
        return "writing to the chat needs a prefix that names the admission";
      }
      if (!chat.readPrefixes.some((prefix) => chat.writePrefix!.startsWith(prefix))) return "the guest must read what it writes";
    } else if (chat.writePrefix) {
      return "a write prefix needs the chatWrite right";
    }
  } else if (record.chat) {
    return "chat documents need the chatRead right";
  }
  if (!Number.isFinite(record.expiresAt) || record.expiresAt <= 0) return "expiresAt missing";
  return null;
}

/** The record in a decrypted admission document, or null when it is not one. */
export function parseGuestAdmission(data: Record<string, unknown> | null | undefined): GuestAdmissionRecord | null {
  if (!data || text(data.form) !== GUEST_ADMISSION_FORM) return null;
  const admissionId = text(data.admissionId);
  const ticketId = text(data.ticketId);
  const dbId = text(data.dbId);
  const guestSigningKey = text(data.guestSigningKey);
  const guestEncryptionKey = text(data.guestEncryptionKey);
  const expiresAt = num(data.expiresAt);
  const rights = Array.isArray(data.rights)
    ? data.rights.map((right) => text(right)).filter((right): right is GuestAdmissionRight => RIGHTS.includes(right as GuestAdmissionRight))
    : [];
  if (!admissionId || !ticketId || !dbId || !guestSigningKey || !guestEncryptionKey || expiresAt === undefined) return null;
  const record: GuestAdmissionRecord = {
    form: GUEST_ADMISSION_FORM,
    admissionId,
    ticketId,
    dbId,
    guestSigningKey,
    guestEncryptionKey,
    rights,
    expiresAt,
    createdAt: num(data.createdAt) ?? 0,
  };
  const readFrom = num(data.readFrom);
  if (readFrom !== undefined) record.readFrom = readFrom;
  if (isObject(data.chat)) {
    const groupDocId = text(data.chat.groupDocId);
    const readPrefixes = Array.isArray(data.chat.readPrefixes)
      ? data.chat.readPrefixes.map((prefix) => text(prefix)).filter((prefix): prefix is string => Boolean(prefix))
      : [];
    const writePrefix = text(data.chat.writePrefix);
    if (groupDocId) record.chat = { groupDocId, readPrefixes, ...(writePrefix ? { writePrefix } : {}) };
  }
  return record;
}

/** The record in a decrypted revocation document, or null when it is not one. */
/** The record in a decrypted extension document, or null when it is not one. */
export function parseGuestAdmissionExtension(
  data: Record<string, unknown> | null | undefined,
): GuestAdmissionExtensionRecord | null {
  if (!data || text(data.form) !== GUEST_ADMISSION_EXTENSION_FORM) return null;
  const admissionId = text(data.admissionId);
  const expiresAt = num(data.expiresAt);
  if (!admissionId || !GUEST_ADMISSION_ID_REGEX.test(admissionId) || expiresAt === undefined || expiresAt <= 0) return null;
  return { form: GUEST_ADMISSION_EXTENSION_FORM, admissionId, expiresAt, extendedAt: num(data.extendedAt) ?? 0 };
}

export function parseGuestAdmissionRevocation(
  data: Record<string, unknown> | null | undefined,
): GuestAdmissionRevocationRecord | null {
  if (!data || text(data.form) !== GUEST_ADMISSION_REVOCATION_FORM) return null;
  const admissionId = text(data.admissionId);
  if (!admissionId || !GUEST_ADMISSION_ID_REGEX.test(admissionId)) return null;
  return { form: GUEST_ADMISSION_REVOCATION_FORM, admissionId, revokedAt: num(data.revokedAt) ?? 0 };
}

/**
 * Whether `entry` in `dbId` is one an admitted guest may have written into
 * the chat: a create or change of its own documents (`writePrefix`), or a
 * chunk of their attachments, under the chat's key series, witnessed while the
 * admission lasted. Structure and time only; the server checked the token when
 * the guest pushed it.
 */
export function isGuestChatEntryShape(
  admission: Pick<GuestAdmissionInfo, "record" | "createdAtTrusted" | "validSince" | "maxLifetimeMs">,
  entry: { entryType: string; docId: string; decryptionKeyId?: string; receivedAt?: number; recipients?: unknown },
  dbId: string,
): boolean {
  const { record } = admission;
  const chat = record.chat;
  if (!chat?.writePrefix || record.dbId !== dbId || !record.rights.includes("chatWrite")) return false;
  if (!entry.docId || !entry.docId.startsWith(chat.writePrefix)) return false;
  const kinds = record.rights.includes("attachments") ? ["doc_create", "doc_change", "attachment_chunk"] : ["doc_create", "doc_change"];
  if (!kinds.includes(entry.entryType)) return false;
  if (entry.decryptionKeyId !== `$sealed:${chat.groupDocId}`) return false;
  // No key material from a guest: a recipient block on its entry would be read
  // as the group's key series (the group document alone carries those).
  if (entry.recipients !== undefined && entry.recipients !== null) return false;
  // Only what a trusted server witnessed while the admission lasted. Attachment
  // chunks carry no witness receipt: they count only through the guest's
  // witnessed document whose signed `attachmentRefs` name them.
  if (entry.receivedAt === undefined) return entry.entryType === "attachment_chunk";
  const end = guestAdmissionEnd(admission);
  if (entry.receivedAt < admission.createdAtTrusted - 5 * 60_000 || entry.receivedAt > end) return false;
  return true;
}

/** Live sub-channels a guest with an admission may use (`call:<id>`). */
export const GUEST_CALL_CHANNEL_REGEX = /^call:[A-Za-z0-9_-]{1,64}$/;

/** The waiting room of a database's live channel (knocks and answers). */
export const LOBBY_CHANNEL = "lobby";

/** Valid live sub-channel names: the lobby and call channels. */
export function isLiveSubChannel(channel: string): boolean {
  return channel === LOBBY_CHANNEL || GUEST_CALL_CHANNEL_REGEX.test(channel);
}
