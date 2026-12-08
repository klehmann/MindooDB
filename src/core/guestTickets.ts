/**
 * Guest tickets (docs/accesscontrol.md §6.14): a person lets someone outside
 * the tenant deposit a message into their mailbox, or read exactly one
 * document, for a limited time and amount, without a grant.
 *
 * A ticket is a personal document `ptkt_<ticketId>` in `userdirectory`,
 * `$publicinfos`-encrypted so the sync server can read it, written by a device
 * of the owner. It carries the public half of a key pair made only for this
 * ticket (Ed25519); the private half travels to the guest in the link
 * fragment. The guest signs in with that key **and** a PIN, whose Argon2id
 * hash is in the ticket; the server checks both and locks the ticket after
 * {@link GUEST_TICKET_MAX_FAILED_PINS} wrong PINs.
 *
 * - `deposit`: sealed creates (one recipient wrap) of documents whose id starts
 *   with `memo_t<ticketId>` into one mailbox (`mmail_<grant>` or
 *   `tmail_<mailboxId>`), at most `maxDocs` documents and `maxBytes` bytes.
 * - `read`: the entries and attachments of exactly one document in one of the
 *   owner's databases, at most `maxUses` sign-ins.
 * - `knock`: nothing in any database. The guest may only ask to join a call in
 *   one database (a waiting-room message on its live channel) and receive the
 *   answers addressed to them. A member who lets them in writes a guest
 *   admission (`pgst_`, guestAdmissions.ts) for a key the guest's browser made.
 *   The PIN is optional here: a member admitting the guest is the second factor.
 *
 * Who may write tickets for a database: for `mmail_<grant>` (and the other
 * personal databases) a device of that grant's person, for `tmail_<id>` a
 * current member of the team's group, for a shared ticket database
 * ({@link GUEST_TICKET_SHARED_DATABASE_PREFIXES}: `gfolders_<name>`, a team's
 * folders for outside people) any current member who may read it. A
 * ticket written by anyone else counts for nothing.
 */

import { argon2id, type Argon2idParams } from "./crypto/argon2id";
import { personalDatabaseOwner } from "./builtinDbInvariants";
import { sealedKeyId } from "./userkeys/sealedTypes";

/** Id prefix of guest tickets in `userdirectory`. */
export const GUEST_TICKET_DOC_ID_PREFIX = "ptkt_";

/** `form` of a guest ticket. */
export const GUEST_TICKET_FORM = "guestticket";

/** Wrong PINs after which the server locks a ticket. */
export const GUEST_TICKET_MAX_FAILED_PINS = 5;

/** Ticket ids: 12 to 40 lowercase letters and digits. */
export const GUEST_TICKET_ID_REGEX = /^[a-z0-9]{12,40}$/;

/**
 * Shared databases of a team that guest tickets may target (deposit and read)
 * although they belong to no person: `gfolders_<name>` holds folders a team
 * keeps for people outside the tenant (read tickets, one folder each: a
 * speaker, a client, a supplier) and what they hand in (deposit tickets,
 * sealed to the team's deposit key). Any app can use them; Mindoo Events keeps
 * its speakers' folders in `gfolders_events`. Whoever may read such a
 * database may issue tickets for it, as for calls (§6.15).
 */
export const GUEST_TICKET_SHARED_DATABASE_PREFIXES: readonly string[] = ["gfolders_"];

/** Whether `dbId` is a shared ticket database ({@link GUEST_TICKET_SHARED_DATABASE_PREFIXES}). */
export function isSharedGuestTicketDatabase(dbId: string): boolean {
  return GUEST_TICKET_SHARED_DATABASE_PREFIXES.some((prefix) => dbId.startsWith(prefix) && dbId.length > prefix.length);
}

/** Databases a deposit ticket may target (messages into a mailbox, hand-ins into a shared ticket database). */
export const GUEST_TICKET_DEPOSIT_DATABASE_PREFIXES: readonly string[] = ["mmail_", "tmail_", ...GUEST_TICKET_SHARED_DATABASE_PREFIXES];

/** Default Argon2id parameters for ticket PINs (OWASP: 19 MiB, 2 passes, 1 lane). */
export const DEFAULT_GUEST_TICKET_PIN_PARAMS: Readonly<Argon2idParams> = {
  memoryKiB: 19456,
  iterations: 2,
  parallelism: 1,
  hashLength: 32,
};

/**
 * Bounds the server accepts for a ticket's PIN parameters: a ticket is
 * written by a member, and verifying it costs the server memory and time.
 */
export const GUEST_TICKET_PIN_PARAM_BOUNDS = {
  minMemoryKiB: 1024,
  maxMemoryKiB: 65536,
  minIterations: 1,
  maxIterations: 10,
  maxParallelism: 4,
} as const;

/** Defaults of the tenant policy limits (`guestTicketLimits`). */
/**
 * Admissions from a chat invitation (`purpose: "chat"`) last at most this long
 * from their creation or their latest extension (docs/accesscontrol.md §6.16).
 */
export const MAX_GUEST_CHAT_INVITE_LIFETIME_MS = 90 * 24 * 60 * 60 * 1000;

export const DEFAULT_GUEST_TICKET_LIMITS = {
  /** 90 days. */
  maxLifetimeMs: 90 * 24 * 60 * 60 * 1000,
  /** 25 MiB, like internal mail. */
  maxBytes: 25 * 1024 * 1024,
} as const;

export type GuestTicketMode = "deposit" | "read" | "knock";

/** Knock tickets: sign-ins (knocks) allowed by default. */
export const DEFAULT_KNOCK_TICKET_MAX_USES = 50;

/** How the PIN was chosen; only for the guest's page (hint) and the owner's UI. */
export type GuestTicketPinKind = "generated" | "knowledge" | "password";

export interface GuestTicketPinHash {
  algorithm: "argon2id";
  /** base64 */
  salt: string;
  /** base64 */
  hash: string;
  memoryKiB: number;
  iterations: number;
  parallelism: number;
}

export interface GuestTicketRecord {
  form: typeof GUEST_TICKET_FORM;
  ticketId: string;
  mode: GuestTicketMode;
  /** SPKI PEM of the ticket's Ed25519 public key. */
  publicKey: string;
  /**
   * Target database: `mmail_<grant>` / `tmail_<id>` (deposit), any database of
   * the owner (read), the database of the call's room (knock).
   */
  dbId: string;
  /** Deposit: the allowed document id prefix, always `memo_t<ticketId>`. */
  docIdPrefix?: string;
  /** Read: the one document the guest may read. */
  docId?: string;
  /** Deposit: at most this many documents (default 1). */
  maxDocs?: number;
  /** Read: at most this many sign-ins (default 1). Knock: knocks (default {@link DEFAULT_KNOCK_TICKET_MAX_USES}). */
  maxUses?: number;
  /** Deposit: bytes of all entries together (both stores); default and cap from the tenant policy. */
  maxBytes?: number;
  /** ms since epoch; judged by the server's clock. */
  expiresAt: number;
  /** Knock: not usable before this time (ms since epoch, server clock), e.g. 15 minutes before a meeting. */
  validFrom?: number;
  /** Knock: longest call the guest may stay in (the inviter's edition limit), for the guest's page. */
  maxCallMs?: number;
  /**
   * Knock: `"chat"` invites an external person into one chat for a longer time
   * (docs/accesscontrol.md §6.16): a PIN is required, the tenant policy
   * `guestChats` must allow it, and admissions from it may last up to
   * {@link MAX_GUEST_CHAT_INVITE_LIFETIME_MS} and be extended. Without it the
   * ticket lets guests into calls and meetings.
   */
  purpose?: "chat";
  /**
   * Read and deposit: how many days (1 to {@link GUEST_TICKET_MAX_REMEMBER_DAYS}) a
   * browser may stay signed in after the PIN, renewing its session with a key that
   * never leaves it ("remember this device"). Absent: every new session needs the PIN.
   * Revoking or expiring the ticket, a new PIN or the lock end remembered devices.
   */
  rememberDays?: number;
  /** Required for deposit and read tickets; optional for knock tickets. */
  pin?: GuestTicketPinHash;
  pinKind?: GuestTicketPinKind;
  /** Shown to the guest before they enter the PIN, e.g. "Your date of birth". */
  pinHint?: string;
  /** Shown to the guest ("Message to Jane Doe") and to the owner's mail client. */
  displayName: string;
  revoked: boolean;
  /** ms since epoch, client clock (informational). */
  createdAt: number;
}

/** A ticket as clients and the server see it, with what the directory resolved. */
export interface GuestTicketInfo {
  ticketId: string;
  docId: string;
  record: GuestTicketRecord;
  /** Signing key of the owner's device that wrote the ticket. */
  creatorSigningKey: string;
  /** Trusted time of the ticket's `doc_create`. */
  createdAtTrusted: number;
  /** The owner's grant (personal databases) or the team mailbox id (team databases). */
  owner: { prefix: string; grantDocId: string };
  /** The owner deleted the ticket document (counts as revoked). */
  deleted: boolean;
}

/** What a guest ticket token may do in its database, as the sync server's gate reports it. */
export type GuestTicketAccess =
  | { ticketId: string; mode: "deposit"; maxDocs: number; maxBytes: number }
  | { ticketId: string; mode: "read"; docId: string }
  | { ticketId: string; mode: "knock"; dbId: string };

/** What the server reports about a ticket to its owner. */
export interface GuestTicketStatus {
  ticketId: string;
  failedPinAttempts: number;
  locked: boolean;
  lockedAt?: number;
  /** Successful sign-ins. */
  uses: number;
  /** Deposit: documents accepted. */
  docs: number;
  /** Deposit: bytes accepted. */
  bytes: number;
  lastUsedAt?: number;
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

/** The deposit document id prefix of a ticket. */
/** Longest "remember this device" a ticket may allow (docs/accesscontrol.md §6.14). */
export const GUEST_TICKET_MAX_REMEMBER_DAYS = 30;

/** Most devices one ticket remembers at a time; the oldest goes first. */
export const GUEST_TICKET_MAX_REMEMBERED_DEVICES = 10;

/**
 * What a remembered device signs to renew its session without the PIN: the
 * server's challenge under its own domain, so the signature cannot stand for any
 * other use of the key.
 */
export function guestDeviceRenewalBytes(challenge: string): Uint8Array {
  return new TextEncoder().encode(`mindoodb-guest-device-renewal-v1\n${challenge}`);
}

export function guestTicketDepositPrefix(ticketId: string): string {
  return `memo_t${ticketId}`;
}

/**
 * Normalize a PIN before hashing and verifying: Unicode NFKC, lower case, all
 * whitespace removed. So `AB 12` and `ab12` are the same PIN; dates should be
 * entered through a date picker so `1.2.80` and `01.02.1980` agree.
 */
export function normalizeGuestTicketPin(pin: string): string {
  return pin.normalize("NFKC").toLowerCase().replace(/\s+/g, "");
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function fromBase64(value: string): Uint8Array {
  const binary = atob(value);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/** Hash a PIN for a new ticket (Argon2id, random 16-byte salt). */
export function hashGuestTicketPin(
  pin: string,
  randomBytes: (n: number) => Uint8Array,
  params: Partial<Argon2idParams> = {},
): GuestTicketPinHash {
  const normalized = normalizeGuestTicketPin(pin);
  if (normalized.length < 4) throw new Error("guest ticket: the PIN needs at least 4 characters");
  const full: Argon2idParams = { ...DEFAULT_GUEST_TICKET_PIN_PARAMS, ...params };
  const salt = randomBytes(16);
  const hash = argon2id(new TextEncoder().encode(normalized), salt, full);
  return {
    algorithm: "argon2id",
    salt: toBase64(salt),
    hash: toBase64(hash),
    memoryKiB: full.memoryKiB,
    iterations: full.iterations,
    parallelism: full.parallelism,
  };
}

/** Whether the PIN parameters are within {@link GUEST_TICKET_PIN_PARAM_BOUNDS}. */
export function guestTicketPinParamsAcceptable(pin: GuestTicketPinHash): boolean {
  const b = GUEST_TICKET_PIN_PARAM_BOUNDS;
  return (
    pin.algorithm === "argon2id" &&
    Number.isInteger(pin.memoryKiB) &&
    pin.memoryKiB >= b.minMemoryKiB &&
    pin.memoryKiB <= b.maxMemoryKiB &&
    Number.isInteger(pin.iterations) &&
    pin.iterations >= b.minIterations &&
    pin.iterations <= b.maxIterations &&
    Number.isInteger(pin.parallelism) &&
    pin.parallelism >= 1 &&
    pin.parallelism <= b.maxParallelism &&
    pin.memoryKiB >= 8 * pin.parallelism
  );
}

/** Constant-time comparison of two byte arrays of possibly different length. */
function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  let diff = a.length ^ b.length;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

/** Whether `pin` matches the ticket's hash. Throws on parameters outside the bounds. */
export function verifyGuestTicketPin(pin: string, hash: GuestTicketPinHash): boolean {
  if (!guestTicketPinParamsAcceptable(hash)) throw new Error("guest ticket: PIN parameters out of bounds");
  const expected = fromBase64(hash.hash);
  const actual = argon2id(new TextEncoder().encode(normalizeGuestTicketPin(pin)), fromBase64(hash.salt), {
    memoryKiB: hash.memoryKiB,
    iterations: hash.iterations,
    parallelism: hash.parallelism,
    hashLength: expected.length >= 16 && expected.length <= 64 ? expected.length : 32,
  });
  return equalBytes(actual, expected);
}

/** A short stable fingerprint of the PIN hash; a new PIN resets the server's lock. "" without a PIN. */
export function guestTicketPinFingerprint(hash: GuestTicketPinHash | undefined): string {
  return hash ? `${hash.salt}:${hash.hash}` : "";
}

/**
 * Structural checks of a record (used before writing and when reading): the
 * mode's fields, the deposit prefix, the PIN parameters. The owner check and
 * the policy are the directory's.
 */
export function guestTicketRecordProblem(record: GuestTicketRecord, extraPersonalPrefixes: readonly string[] = []): string | null {
  if (!GUEST_TICKET_ID_REGEX.test(record.ticketId)) return "ticket id must be 12 to 40 lowercase letters and digits";
  if (!record.publicKey || !record.publicKey.includes("PUBLIC KEY")) return "public key missing";
  if (!record.displayName || record.displayName.length > 200) return "display name must be 1 to 200 characters";
  if (!Number.isFinite(record.expiresAt) || record.expiresAt <= 0) return "expiresAt missing";
  if (record.rememberDays !== undefined) {
    if (record.mode === "knock") return "knock tickets cannot remember devices";
    if (!Number.isInteger(record.rememberDays) || record.rememberDays < 1 || record.rememberDays > GUEST_TICKET_MAX_REMEMBER_DAYS) {
      return `rememberDays must be 1 to ${GUEST_TICKET_MAX_REMEMBER_DAYS}`;
    }
  }
  if (record.pin || record.mode !== "knock") {
    if (!record.pin || !guestTicketPinParamsAcceptable(record.pin)) return "PIN hash missing or its parameters out of bounds";
    if (!record.pin.salt || !record.pin.hash) return "PIN hash missing";
  }
  if (record.mode === "knock") {
    if (!/^[A-Za-z0-9_.:-]{1,200}$/.test(record.dbId)) return "knock tickets name the database of the call";
    if (record.maxUses !== undefined && (!Number.isInteger(record.maxUses) || record.maxUses < 1 || record.maxUses > 10000)) {
      return "maxUses must be 1 to 10000";
    }
    if (record.validFrom !== undefined && (!Number.isFinite(record.validFrom) || record.validFrom >= record.expiresAt)) {
      return "validFrom must be before expiresAt";
    }
    if (record.maxCallMs !== undefined && (!Number.isInteger(record.maxCallMs) || record.maxCallMs < 60_000)) {
      return "maxCallMs must be at least a minute";
    }
    if (record.docId || record.docIdPrefix || record.maxDocs !== undefined || record.maxBytes !== undefined) {
      return "knock tickets open no documents";
    }
    if (record.purpose !== undefined && record.purpose !== "chat") return `unknown purpose "${String(record.purpose)}"`;
    if (record.purpose === "chat" && !record.pin) return "chat invitations need a PIN";
    return null;
  }
  if (record.purpose !== undefined) return "only knock tickets have a purpose";
  if (!personalDatabaseOwner(record.dbId, extraPersonalPrefixes) && !isSharedGuestTicketDatabase(record.dbId)) {
    return `"${record.dbId}" is not a personal, team or shared ticket database`;
  }
  if (record.mode === "deposit") {
    if (!GUEST_TICKET_DEPOSIT_DATABASE_PREFIXES.some((p) => record.dbId.startsWith(p))) {
      return `deposit tickets target a mailbox (mmail_ or tmail_) or a shared ticket database (${GUEST_TICKET_SHARED_DATABASE_PREFIXES.join(", ")})`;
    }
    if (record.docIdPrefix !== guestTicketDepositPrefix(record.ticketId)) {
      return `deposit tickets use the document id prefix "${guestTicketDepositPrefix(record.ticketId)}"`;
    }
    if (record.maxDocs !== undefined && (!Number.isInteger(record.maxDocs) || record.maxDocs < 1 || record.maxDocs > 1000)) {
      return "maxDocs must be 1 to 1000";
    }
  } else if (record.mode === "read") {
    if (!record.docId) return "read tickets name one document";
    if (record.maxUses !== undefined && (!Number.isInteger(record.maxUses) || record.maxUses < 1 || record.maxUses > 1000)) {
      return "maxUses must be 1 to 1000";
    }
  } else {
    return `unknown mode "${String((record as { mode?: unknown }).mode)}"`;
  }
  if (record.maxBytes !== undefined && (!Number.isInteger(record.maxBytes) || record.maxBytes < 1)) {
    return "maxBytes must be a positive integer";
  }
  return null;
}

/** The record in a decrypted ticket document, or null when it is not one. */
export function parseGuestTicket(data: Record<string, unknown> | null | undefined): GuestTicketRecord | null {
  if (!data || text(data.form) !== GUEST_TICKET_FORM) return null;
  const ticketId = text(data.ticketId);
  const mode = text(data.mode);
  const publicKey = text(data.publicKey);
  const dbId = text(data.dbId);
  const displayName = text(data.displayName);
  const expiresAt = num(data.expiresAt);
  if (
    !ticketId ||
    (mode !== "deposit" && mode !== "read" && mode !== "knock") ||
    !publicKey ||
    !dbId ||
    !displayName ||
    expiresAt === undefined
  ) {
    return null;
  }
  let pin: GuestTicketPinHash | undefined;
  if (isObject(data.pin)) {
    if (text(data.pin.algorithm) !== "argon2id") return null;
    pin = {
      algorithm: "argon2id",
      salt: text(data.pin.salt) ?? "",
      hash: text(data.pin.hash) ?? "",
      memoryKiB: num(data.pin.memoryKiB) ?? 0,
      iterations: num(data.pin.iterations) ?? 0,
      parallelism: num(data.pin.parallelism) ?? 0,
    };
  } else if (mode !== "knock") {
    return null;
  }
  const pinKind = text(data.pinKind);
  const record: GuestTicketRecord = {
    form: GUEST_TICKET_FORM,
    ticketId,
    mode,
    publicKey,
    dbId,
    expiresAt,
    ...(pin ? { pin } : {}),
    displayName,
    revoked: data.revoked === true,
    createdAt: num(data.createdAt) ?? 0,
  };
  const docIdPrefix = text(data.docIdPrefix);
  if (docIdPrefix) record.docIdPrefix = docIdPrefix;
  const docId = text(data.docId);
  if (docId) record.docId = docId;
  for (const field of ["maxDocs", "maxUses", "maxBytes", "validFrom", "maxCallMs", "rememberDays"] as const) {
    const value = num(data[field]);
    if (value !== undefined) record[field] = value;
  }
  if (pinKind === "generated" || pinKind === "knowledge" || pinKind === "password") record.pinKind = pinKind;
  const pinHint = text(data.pinHint);
  if (pinHint) record.pinHint = pinHint;
  // An unknown purpose stays in the record, so the structural check refuses the ticket.
  const purpose = text(data.purpose);
  if (purpose) record.purpose = purpose as "chat";
  return record;
}

/** Compare signing keys ignoring PEM whitespace. */
export function normalizeGuestTicketKey(pem: string): string {
  return pem.replace(/\s+/g, "");
}

/**
 * Whether a store entry is one a ticket may have written (structure only):
 * a deposit ticket's sealed `doc_create` or attachment chunk under its prefix
 * in its database. Read tickets write nothing.
 */
export function isGuestTicketEntryShape(
  record: GuestTicketRecord,
  entry: { entryType: string; docId: string; decryptionKeyId?: string },
  dbId: string,
): boolean {
  if (record.mode !== "deposit" || dbId !== record.dbId) return false;
  if (entry.entryType !== "doc_create" && entry.entryType !== "attachment_chunk") return false;
  if (!entry.docId || !entry.docId.startsWith(guestTicketDepositPrefix(record.ticketId))) return false;
  return entry.decryptionKeyId === sealedKeyId(entry.docId);
}
