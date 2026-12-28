/**
 * A guest reads the one document of a read ticket (docs/accesscontrol.md
 * §6.14). The owner encrypts that document with a symmetric key of its own
 * (a named key, `MindooTenant.createGuestShareKey`), which travels to the
 * guest only in the link fragment; the server serves the ciphertext of that
 * one document after the PIN check.
 */

import { Automerge } from "../core/automerge-adapter";
import type { StoreEntry } from "../core/types";
import { StoreKind } from "../core/types";
import type { GuestTicketSession } from "../appendonlystores/network/GuestTicketClient";

export interface GuestDocumentAttachment {
  attachmentId: string;
  fileName: string;
  mimeType: string;
  size: number;
  data: Uint8Array;
}

export interface GuestDocument {
  docId: string;
  /** The document's fields, typed values (atomic strings) as plain values. */
  data: Record<string, unknown>;
  attachments: GuestDocumentAttachment[];
}

/** The content key from the link: base64url (or base64) of 32 bytes. */
export function decodeGuestContentKey(value: string | Uint8Array): Uint8Array {
  if (value instanceof Uint8Array) return value;
  const b64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  if (out.length !== 32) throw new Error("guest read: the content key must be 32 bytes");
  return out;
}

async function decryptAesGcm(key: CryptoKey, subtle: SubtleCrypto, ivAndCiphertext: Uint8Array): Promise<Uint8Array> {
  const iv = ivAndCiphertext.slice(0, 12);
  const ct = ivAndCiphertext.slice(12);
  return new Uint8Array(await subtle.decrypt({ name: "AES-GCM", iv: iv as BufferSource, tagLength: 128 }, key, ct as BufferSource));
}

function plain(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (value instanceof Uint8Array || value instanceof Date) return value;
  const immutable = (Automerge as unknown as { ImmutableString?: new (v: string) => unknown }).ImmutableString;
  if (immutable && value instanceof immutable) return String(value);
  if (Array.isArray(value)) return value.map(plain);
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, plain(v)]));
}

/**
 * Fetch and decrypt the read ticket's document and its attachments.
 * `contentKey` is the key from the link (see {@link decodeGuestContentKey}).
 */
export async function readGuestDocument(
  session: GuestTicketSession,
  input: { dbId: string; docId: string; contentKey: string | Uint8Array; withAttachments?: boolean },
): Promise<GuestDocument> {
  const subtle = session.cryptoAdapter.getSubtle();
  const key = await subtle.importKey("raw", decodeGuestContentKey(input.contentKey) as BufferSource, { name: "AES-GCM" }, false, ["decrypt"]);
  const docs = session.openStore(input.dbId, StoreKind.docs);
  const metas = await docs.findNewEntriesForDoc([], input.docId);
  const entries = await docs.getEntries(metas.map((m) => m.id));
  const changes: Uint8Array[] = [];
  let snapshot: Uint8Array | null = null;
  for (const entry of entries) {
    if (entry.docId !== input.docId) continue;
    if (entry.entryType === "doc_create" || entry.entryType === "doc_change") {
      changes.push(await decryptAesGcm(key, subtle, entry.encryptedData));
    } else if (entry.entryType === "doc_snapshot") {
      snapshot = await decryptAesGcm(key, subtle, entry.encryptedData);
    }
  }
  if (changes.length === 0 && !snapshot) throw new Error("guest read: the document is not available");
  const base = snapshot ? Automerge.load<Record<string, unknown>>(snapshot) : Automerge.init<Record<string, unknown>>();
  const [doc] = Automerge.applyChanges(base, changes);
  const data = plain(Automerge.toJS(doc)) as Record<string, unknown>;

  const attachments: GuestDocumentAttachment[] = [];
  const refs = Array.isArray(data._attachments) ? (data._attachments as Array<Record<string, unknown>>) : [];
  if (input.withAttachments !== false && refs.length > 0) {
    const store = session.openStore(input.dbId, StoreKind.attachments);
    const chunkMetas = await store.findNewEntriesForDoc([], input.docId);
    const chunks = new Map<string, StoreEntry>();
    for (const entry of await store.getEntries(chunkMetas.map((m) => m.id))) chunks.set(entry.id, entry);
    for (const ref of refs) {
      const ordered: StoreEntry[] = [];
      const visited = new Set<string>();
      let cursor = typeof ref.lastChunkId === "string" ? ref.lastChunkId : "";
      while (cursor) {
        const chunk = chunks.get(cursor);
        if (!chunk) throw new Error(`guest read: attachment chunk ${cursor} is missing`);
        // The order comes from the entries themselves, so it need not have an end.
        if (visited.has(cursor)) throw new Error(`guest read: attachment chunk chain leads back to ${cursor}`);
        visited.add(cursor);
        ordered.push(chunk);
        cursor = chunk.dependencyIds[0] ?? "";
      }
      ordered.reverse();
      const parts: Uint8Array[] = [];
      for (const chunk of ordered) parts.push(await decryptAesGcm(key, subtle, chunk.encryptedData.slice(1)));
      const size = parts.reduce((n, p) => n + p.length, 0);
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const part of parts) {
        bytes.set(part, offset);
        offset += part.length;
      }
      attachments.push({
        attachmentId: String(ref.attachmentId ?? ""),
        fileName: String(ref.fileName ?? "attachment"),
        mimeType: String(ref.mimeType ?? "application/octet-stream"),
        size,
        data: bytes,
      });
    }
  }
  return { docId: input.docId, data, attachments };
}
