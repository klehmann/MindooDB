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

/** Id prefix of guest admissions in `userdirectory`. */
export const GUEST_ADMISSION_DOC_ID_PREFIX = "pgst_";
/** Id prefix of guest admission revocations in `userdirectory`. */
export const GUEST_ADMISSION_REVOCATION_DOC_ID_PREFIX = "pgrv_";

export const GUEST_ADMISSION_FORM = "guestadmission";
export const GUEST_ADMISSION_REVOCATION_FORM = "guestadmissionrevocation";

/** Admission ids: 12 to 40 lowercase letters and digits. */
export const GUEST_ADMISSION_ID_REGEX = /^[a-z0-9]{12,40}$/;

/** Longest an admission may last (a meeting, plus some slack). */
export const MAX_GUEST_ADMISSION_LIFETIME_MS = 24 * 60 * 60 * 1000;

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
  /** ms since epoch, server clock. */
  expiresAt: number;
  /** ms since epoch, client clock (informational). */
  createdAt: number;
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
}

/** What a guest admission token may do, as the sync server's gate reports it. */
export interface GuestAdmissionAccess {
  admissionId: string;
  dbId: string;
  rights: GuestAdmissionRight[];
  readFrom?: number;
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
  return record;
}

/** The record in a decrypted revocation document, or null when it is not one. */
export function parseGuestAdmissionRevocation(
  data: Record<string, unknown> | null | undefined,
): GuestAdmissionRevocationRecord | null {
  if (!data || text(data.form) !== GUEST_ADMISSION_REVOCATION_FORM) return null;
  const admissionId = text(data.admissionId);
  if (!admissionId || !GUEST_ADMISSION_ID_REGEX.test(admissionId)) return null;
  return { form: GUEST_ADMISSION_REVOCATION_FORM, admissionId, revokedAt: num(data.revokedAt) ?? 0 };
}

/** Live sub-channels a guest with an admission may use (`call:<id>`). */
export const GUEST_CALL_CHANNEL_REGEX = /^call:[A-Za-z0-9_-]{1,64}$/;

/** The waiting room of a database's live channel (knocks and answers). */
export const LOBBY_CHANNEL = "lobby";

/** Valid live sub-channel names: the lobby and call channels. */
export function isLiveSubChannel(channel: string): boolean {
  return channel === LOBBY_CHANNEL || GUEST_CALL_CHANNEL_REGEX.test(channel);
}
