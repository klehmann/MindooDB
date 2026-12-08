/**
 * A guest's deposit (docs/accesscontrol.md §6.14): one MindooMail message as
 * a sealed `doc_create` under `memo_t<ticketId>`, with exactly one recipient
 * wrap (the mailbox's deposit key), attachments as chunks, signed with the
 * ticket key. Built the way BaseMindooDB builds a sealed create with
 * attachments in the create entry (`createDocument({ recipients, attachments })`),
 * without a tenant.
 */

import { Automerge } from "../core/automerge-adapter";
import type { CryptoAdapter } from "../core/crypto/CryptoAdapter";
import { buildEntrySigningBytes, entrySignatureFieldsFromEntry } from "../core/crypto/EntrySignature";
import { guestTicketDepositPrefix } from "../core/guestTickets";
import {
  CURRENT_STORE_ENTRY_VERSION,
  StoreKind,
  type AttachmentReference,
  type StoreEntry,
  type StoreEntryAttachmentRef,
  type StoreEntryMetadata,
} from "../core/types";
import { fingerprintPublicKeyPem } from "../core/userkeys/fingerprint";
import { sealBundle } from "../core/userkeys/sealedCrypto";
import { ENCRYPT_FOR_FIELD, sealedKeyId, type EncryptForEntry } from "../core/userkeys/sealedTypes";
import {
  computeContentHash,
  generateAttachmentChunkId,
  generateAttachmentId,
  generateDocEntryId,
  generateObjectId,
} from "../core/utils/idGeneration";
import type { PutEntriesAck } from "../core/appendonlystores/types";
import type { GuestTicketSession } from "../appendonlystores/network/GuestTicketClient";

/** `delivery.by` of a message a guest deposited. */
export const GUEST_DELIVERY_BY = "guest-ticket";

/** Attachment chunk size, as BaseMindooDB's default. */
const CHUNK_SIZE_BYTES = 256 * 1024;
/** Attachment encryption mode byte: random IV (BaseMindooTenant.ENCRYPTION_MODE_RANDOM). */
const ENCRYPTION_MODE_RANDOM = 0x00;

export interface GuestMessageAttachment {
  name: string;
  /** MIME type. */
  type: string;
  data: Uint8Array;
}

export interface GuestMessageInput {
  /** What the guest entered: shown as sender, not verified (the ticket and PIN are). */
  from: { name: string; email: string };
  subject: string;
  textBody: string;
  htmlBody?: string;
  attachments?: GuestMessageAttachment[];
  /** MindooMail account the message belongs to (the link names the inviting account). Default `guest-ticket`. */
  accountId?: string;
  /** Folder of that account the message lands in (its inbox). Default `inbox`. */
  mailboxId?: string;
  /** Display name of the ticket (shown to the guest), copied into `delivery`. */
  ticketDisplayName?: string;
}

export interface GuestDeposit {
  docId: string;
  /** The `doc_create` (docs store). */
  docEntries: StoreEntry[];
  /** The attachment chunks (attachments store). */
  attachmentEntries: StoreEntry[];
  /** The document fields as stored (strings plain, before the atomic tag). */
  fields: Record<string, unknown>;
}

const atomic = (value: string) => new ((Automerge as unknown as { ImmutableString: new (v: string) => unknown }).ImmutableString)(value);

/** Strings atomic (one Automerge value, not text), like mindoomail-format's `toStoredValue`. */
function hydrate(value: unknown): unknown {
  if (typeof value === "string") return atomic(value);
  if (Array.isArray(value)) return Array.from(value, hydrate);
  if (value && typeof value === "object" && !(value instanceof Uint8Array)) {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, entry]) => entry !== undefined)
        .map(([key, entry]) => [key, hydrate(entry)]),
    );
  }
  return value;
}

function safeAttachmentName(name: string, fallback: string): string {
  const cleaned = name
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[\\/]/g, "_")
    .replace(/^\.+/, "")
    .trim()
    .slice(0, 200);
  return cleaned || fallback;
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** AES-256-GCM, IV (12) + ciphertext: BaseMindooTenant.encryptPayload. */
async function encryptPayload(crypto: CryptoAdapter, key: CryptoKey, payload: Uint8Array): Promise<Uint8Array> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await crypto.getSubtle().encrypt({ name: "AES-GCM", iv: iv as BufferSource, tagLength: 128 }, key, payload.slice() as BufferSource),
  );
  const out = new Uint8Array(12 + ct.length);
  out.set(iv, 0);
  out.set(ct, 12);
  return out;
}

/** Mode byte + IV (12) + ciphertext: BaseMindooTenant.encryptAttachmentPayload (random IV). */
async function encryptAttachmentPayload(crypto: CryptoAdapter, key: CryptoKey, payload: Uint8Array): Promise<Uint8Array> {
  const inner = await encryptPayload(crypto, key, payload);
  const out = new Uint8Array(1 + inner.length);
  out[0] = ENCRYPTION_MODE_RANDOM;
  out.set(inner, 1);
  return out;
}

/** The message fields of mindoomail-format (format version 1). */
function messageFields(input: GuestMessageInput, docId: string, ticketId: string, receivedAt: string, attachments: Array<Record<string, unknown>>) {
  const textBody = input.textBody ?? "";
  const htmlBody = input.htmlBody ?? (textBody ? `<div style="white-space:pre-wrap">${escapeHtml(textBody)}</div>` : "");
  const preview = textBody.replace(/\s+/g, " ").trim().slice(0, 256);
  const accountId = input.accountId ?? GUEST_DELIVERY_BY;
  const mailboxId = input.mailboxId ?? "inbox";
  const from = { name: input.from.name.trim().slice(0, 200), email: input.from.email.trim().slice(0, 320) };
  return {
    type: "message",
    formatVersion: 1,
    accountId,
    providerObjectId: docId,
    threadId: docId,
    mailboxIds: [mailboxId],
    mailboxTags: `|${accountId}/${mailboxId}|`,
    from,
    fromName: from.name,
    fromEmail: from.email,
    sender: null,
    replyTo: [],
    to: [],
    toList: "",
    cc: [],
    ccList: "",
    bcc: [],
    subject: input.subject.slice(0, 998),
    preview,
    visiblePreview: preview,
    receivedAt,
    sentAt: receivedAt,
    isRead: false,
    isFlagged: false,
    hasAttachment: attachments.length > 0,
    hasCalendarPart: false,
    attachments,
    bodyState: "loaded",
    textBody,
    htmlBody,
    messageId: `<${docId}@guest-ticket.mindoodb>`,
    inReplyTo: [],
    references: [],
    headers: [],
    serverGone: false,
    localOnly: true,
    delivery: {
      by: GUEST_DELIVERY_BY,
      ticketId,
      ...(input.ticketDisplayName ? { ticketDisplayName: input.ticketDisplayName } : {}),
      envelopeFrom: from.email,
      envelopeTo: "",
      receivedAt,
    },
  };
}

/**
 * A document of an app's own format that a guest hands in (app guest pages,
 * guest folders): `type` and `fields` are the app's; the deposit adds
 * `attachments` (metadata of the files), `receivedAt` and `delivery`
 * (`by: "guest-ticket"`, the ticket id) and never lets the app set those.
 */
export interface GuestDocumentInput {
  /** The app's document type, e.g. `speaker.slides`: 1 to 80 letters, digits, `.`, `-`, `_`. */
  type: string;
  /** Plain JSON (strings become atomic values). */
  fields: Record<string, unknown>;
  attachments?: GuestMessageAttachment[];
}

const RESERVED_DOCUMENT_FIELDS = new Set(["type", "formatVersion", "attachments", "receivedAt", "delivery", "_attachments", "_encryptFor"]);

function documentFields(input: GuestDocumentInput, ticketId: string, receivedAt: string, attachments: Array<Record<string, unknown>>) {
  if (!/^[A-Za-z0-9._-]{1,80}$/.test(input.type)) throw new Error("guest deposit: type must be 1 to 80 letters, digits, '.', '-' or '_'");
  const json = JSON.stringify(input.fields ?? {});
  if (json.length > 256 * 1024) throw new Error("guest deposit: the fields are too large");
  const fields = JSON.parse(json) as Record<string, unknown>;
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) throw new Error("guest deposit: fields must be an object");
  for (const key of Object.keys(fields)) if (RESERVED_DOCUMENT_FIELDS.has(key) || key.startsWith("_")) delete fields[key];
  return {
    ...fields,
    type: input.type,
    formatVersion: 1,
    attachments,
    receivedAt,
    delivery: { by: GUEST_DELIVERY_BY, ticketId, receivedAt },
  };
}

/**
 * Build the entries of a deposit. `sign` signs with the ticket key
 * (`session.sign`), `signingPublicKey` is its PEM (`session.signingPublicKey`,
 * the key the server's token names).
 */
export async function buildGuestDeposit(input: {
  ticketId: string;
  /** SPKI PEM of the mailbox's deposit key (RSA-OAEP), from the link. */
  depositPublicKey: string;
  signingPublicKey: string;
  sign: (bytes: Uint8Array) => Promise<Uint8Array>;
  cryptoAdapter: CryptoAdapter;
  /** A Mindoo Mail message (mailboxes) … */
  message?: GuestMessageInput;
  /** … or a document of the app's own format (guest folders, app guest pages). */
  document?: GuestDocumentInput;
  /** Defaults to now. */
  receivedAt?: string;
}): Promise<GuestDeposit> {
  if (!input.message === !input.document) throw new Error("guest deposit: give either a message or a document");
  const crypto = input.cryptoAdapter;
  const subtle = crypto.getSubtle();
  const docId = `${guestTicketDepositPrefix(input.ticketId)}_${generateObjectId()}`;
  const keyId = sealedKeyId(docId);
  const now = Date.now();
  const receivedAt = input.receivedAt ?? new Date(now).toISOString();
  const dek = crypto.getRandomValues(new Uint8Array(32));
  const aesKey = await subtle.importKey("raw", dek as BufferSource, { name: "AES-GCM" }, false, ["encrypt"]);

  // Attachments: chunks under the document's sealed key, referenced from the create.
  const attachmentEntries: StoreEntry[] = [];
  const refs: AttachmentReference[] = [];
  const metadata: Array<Record<string, unknown>> = [];
  const usedNames = new Set<string>();
  for (const [index, attachment] of ((input.message ?? input.document)!.attachments ?? []).entries()) {
    let fileName = safeAttachmentName(attachment.name, `attachment-${index + 1}`);
    if (usedNames.has(fileName.toLowerCase())) {
      const dot = fileName.lastIndexOf(".");
      fileName = dot > 0 ? `${fileName.slice(0, dot)} (${index + 1})${fileName.slice(dot)}` : `${fileName} (${index + 1})`;
    }
    usedNames.add(fileName.toLowerCase());
    const mimeType = attachment.type || "application/octet-stream";
    const attachmentId = generateAttachmentId();
    let prevChunkId: string | null = null;
    let lastChunkId = "";
    const data = attachment.data;
    for (let offset = 0; offset < data.length; offset += CHUNK_SIZE_BYTES) {
      const chunk = data.slice(offset, Math.min(offset + CHUNK_SIZE_BYTES, data.length));
      const encryptedData = await encryptAttachmentPayload(crypto, aesKey, chunk);
      const chunkId = generateAttachmentChunkId(docId, attachmentId);
      const entry: StoreEntry = {
        entryType: "attachment_chunk",
        id: chunkId,
        contentHash: await computeContentHash(encryptedData, subtle),
        docId,
        dependencyIds: prevChunkId ? [prevChunkId] : [],
        createdAt: now,
        attachmentId,
        createdByPublicKey: input.signingPublicKey,
        decryptionKeyId: keyId,
        signature: await input.sign(encryptedData),
        originalSize: chunk.length,
        encryptedSize: encryptedData.length,
        encryptedData,
      };
      entry.metadataSignature = await input.sign(buildEntrySigningBytes(entrySignatureFieldsFromEntry(entry)));
      attachmentEntries.push(entry);
      prevChunkId = chunkId;
      lastChunkId = chunkId;
    }
    refs.push({
      attachmentId,
      fileName,
      mimeType,
      size: data.length,
      lastChunkId,
      decryptionKeyId: keyId,
      createdAt: now,
      createdBy: input.signingPublicKey,
    } as AttachmentReference);
    metadata.push({
      blobId: `doc:${fileName}`,
      name: attachment.name || fileName,
      fileName,
      type: mimeType,
      size: data.length,
      disposition: "attachment",
      stored: true,
    });
  }

  // The one recipient wrap: the deposit key.
  const fingerprint = await fingerprintPublicKeyPem(input.depositPublicKey, subtle);
  const recipients = await sealBundle({
    crypto,
    generations: [dek],
    wrapsTo: [{ kind: "device", fingerprint, publicKeyPem: input.depositPublicKey }],
  });
  recipients.epoch = 1;
  const encryptFor: Record<string, EncryptForEntry> = {
    [fingerprint]: { kind: "device", addedAt: now, addedBy: input.signingPublicKey, keyFingerprint: fingerprint, label: "mailbox" },
  };

  const fields = input.message
    ? messageFields(input.message, docId, input.ticketId, receivedAt, metadata)
    : documentFields(input.document!, input.ticketId, receivedAt, metadata);
  const doc = Automerge.change(Automerge.init<Record<string, unknown>>(), (d: Record<string, unknown>) => {
    d._attachments = refs.map((ref) => ({ ...ref }));
    d[ENCRYPT_FOR_FIELD] = JSON.parse(JSON.stringify(encryptFor));
    for (const [key, value] of Object.entries(fields)) d[key] = hydrate(value);
  });
  const changeBytes = Automerge.getLastLocalChange(doc);
  if (!changeBytes) throw new Error("guest deposit: no Automerge change");
  const decoded = Automerge.decodeChange(changeBytes);
  const encryptedData = await encryptPayload(crypto, aesKey, changeBytes);
  const attachmentRefs: StoreEntryAttachmentRef[] = refs
    .map((ref) => ({ attachmentId: ref.attachmentId, lastChunkId: ref.lastChunkId, size: ref.size }))
    .sort((a, b) => (a.attachmentId < b.attachmentId ? -1 : a.attachmentId > b.attachmentId ? 1 : 0));
  const meta: StoreEntryMetadata = {
    entryType: "doc_create",
    id: await generateDocEntryId(docId, decoded.hash, decoded.deps ?? [], subtle),
    contentHash: await computeContentHash(encryptedData, subtle),
    docId,
    dependencyIds: [],
    createdAt: now,
    createdByPublicKey: input.signingPublicKey,
    decryptionKeyId: keyId,
    signature: await input.sign(encryptedData),
    originalSize: changeBytes.length,
    encryptedSize: encryptedData.length,
    ...(attachmentRefs.length > 0 ? { attachmentRefs } : {}),
    recipients,
    entryVersion: CURRENT_STORE_ENTRY_VERSION,
  };
  meta.metadataSignature = await input.sign(buildEntrySigningBytes(entrySignatureFieldsFromEntry(meta)));
  return { docId, docEntries: [{ ...meta, encryptedData }], attachmentEntries, fields };
}

/**
 * Hand in a document of the app's own format (see {@link GuestDocumentInput}):
 * sealed to the deposit key like a message, under the ticket's prefix.
 */
export async function depositGuestDocument(
  session: GuestTicketSession,
  input: { dbId: string; depositPublicKey: string; document: GuestDocumentInput },
): Promise<{ docId: string; rejected: PutEntriesAck["rejected"] }> {
  const deposit = await buildGuestDeposit({
    ticketId: session.ticketId,
    depositPublicKey: input.depositPublicKey,
    signingPublicKey: session.signingPublicKey,
    sign: (bytes) => session.sign(bytes),
    cryptoAdapter: session.cryptoAdapter,
    document: input.document,
  });
  return pushDeposit(session, input.dbId, deposit);
}

async function pushDeposit(session: GuestTicketSession, dbId: string, deposit: GuestDeposit): Promise<{ docId: string; rejected: PutEntriesAck["rejected"] }> {
  const docsAck = await session.openStore(dbId, StoreKind.docs).putEntries(deposit.docEntries);
  if (docsAck.rejected.length > 0) return { docId: deposit.docId, rejected: docsAck.rejected };
  const rejected: PutEntriesAck["rejected"] = [];
  const store = session.openStore(dbId, StoreKind.attachments);
  // Batches of chunks, so one large file does not become one huge request.
  for (let i = 0; i < deposit.attachmentEntries.length; i += 8) {
    const ack = await store.putEntries(deposit.attachmentEntries.slice(i, i + 8));
    rejected.push(...ack.rejected);
  }
  return { docId: deposit.docId, rejected };
}

/**
 * Build and push a deposit with a signed-in session: the document first, then
 * its attachment chunks (skipped when the document is refused, e.g. over the
 * ticket's quota). Returns the server's refusals; empty means delivered.
 */
export async function depositGuestMessage(
  session: GuestTicketSession,
  input: { dbId: string; depositPublicKey: string; message: GuestMessageInput },
): Promise<{ docId: string; rejected: PutEntriesAck["rejected"] }> {
  const deposit = await buildGuestDeposit({
    ticketId: session.ticketId,
    depositPublicKey: input.depositPublicKey,
    signingPublicKey: session.signingPublicKey,
    sign: (bytes) => session.sign(bytes),
    cryptoAdapter: session.cryptoAdapter,
    message: input.message,
  });
  return pushDeposit(session, input.dbId, deposit);
}
