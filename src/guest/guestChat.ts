/**
 * A guest in a meeting's chat (docs/accesscontrol.md §6.15, "chat from
 * admission"), without a tenant.
 *
 * A member admitted the guest's own keys with chat rights and added the
 * guest's RSA key as a reader of the chat's group document, without the
 * earlier history. The server serves the guest only that group document and
 * the chat's documents it witnessed from the admission on, and accepts from
 * the guest only creates and changes of documents under the guest's own
 * prefix (which names the admission).
 *
 * Reading: the group document's recipient blocks hold the key series; the
 * guest opens the generations wrapped to its key and decrypts the chat's
 * entries (IV + AES-GCM, any generation) and replays them with Automerge.
 * Writing: a document under the group's key series (`$sealed:<group>`), signed
 * with the guest's key, the way BaseMindooDB builds one.
 *
 * Authenticity: the server checks every member's and guest's signature on
 * push, and only holders of the group key produce entries that decrypt. The
 * guest does not check member signatures itself (it holds no directory).
 */

import { Automerge } from "../core/automerge-adapter";
import type { CryptoAdapter } from "../core/crypto/CryptoAdapter";
import { buildEntrySigningBytes, entrySignatureFieldsFromEntry } from "../core/crypto/EntrySignature";
import { CURRENT_STORE_ENTRY_VERSION, StoreKind, type StoreEntry, type StoreEntryMetadata } from "../core/types";
import { openBundleRange } from "../core/userkeys/sealedCrypto";
import { sealedKeyId, type EntryRecipients } from "../core/userkeys/sealedTypes";
import { computeContentHash, generateDocEntryId } from "../core/utils/idGeneration";
import { HttpTransport } from "../appendonlystores/network/HttpTransport";
import { ClientNetworkContentAddressedStore } from "../appendonlystores/network/ClientNetworkContentAddressedStore";
import { signAsGuest, type GuestCallKeys } from "./guestCall";

/** A document of the chat as the guest reads it. */
export interface GuestChatDocument {
  docId: string;
  /** Fields, atomic strings as plain strings. */
  data: Record<string, unknown>;
  /** Server time the document was created (ms). */
  createdAt: number;
  /** Written by this guest. */
  mine: boolean;
  deleted: boolean;
}

interface DocState {
  doc: Record<string, unknown>;
  /** Automerge change hash → store entry id, for the dependencies of a change. */
  entryByHash: Map<string, string>;
  createdAt: number;
  createdBy: string;
  deleted: boolean;
  applied: Set<string>;
  /** A doc_create or snapshot was applied: the document is complete enough to show. */
  hasBase: boolean;
}

const atomic = (value: string) => new ((Automerge as unknown as { ImmutableString: new (v: string) => unknown }).ImmutableString)(value);

function hydrate(value: unknown): unknown {
  if (typeof value === "string") return atomic(value);
  if (Array.isArray(value)) return Array.from(value, hydrate);
  if (value && typeof value === "object" && !(value instanceof Uint8Array) && !(value instanceof Date)) {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, entry]) => [key, hydrate(entry)]));
  }
  return value;
}

function plain(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (value instanceof Uint8Array || value instanceof Date) return value;
  const immutable = (Automerge as unknown as { ImmutableString?: new (v: string) => unknown }).ImmutableString;
  if (immutable && value instanceof immutable) return String(value);
  if (Array.isArray(value)) return value.map(plain);
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, entry]) => [key, plain(entry)]));
}

function sameKey(a: string, b: string): boolean {
  const body = (pem: string) => pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  return body(a) === body(b);
}

export class GuestChat {
  private readonly docsStore: ClientNetworkContentAddressedStore;
  private readonly known = new Set<string>();
  private readonly docs = new Map<string, DocState>();
  /** Generations of the group's key series this guest holds, by epoch. */
  private readonly generations = new Map<number, Uint8Array>();
  private readonly aesKeys = new Map<number, CryptoKey>();
  /** Entries no generation the guest holds opens; tried again when a new one arrives. */
  private readonly unreadable = new Map<string, StoreEntry>();

  constructor(
    private readonly options: {
      serverUrl: string;
      tenantId: string;
      dbId: string;
      /** The chat's group document (the admission names it). */
      groupDocId: string;
      /** The guest's own prefix for documents it writes (the admission names it). */
      writePrefix?: string;
      keys: GuestCallKeys;
      /** The admitted guest's token (`signInAdmittedGuest`); called before each request. */
      token: () => string | Promise<string>;
      cryptoAdapter: CryptoAdapter;
    },
  ) {
    const transport = new HttpTransport({
      baseUrl: `${options.serverUrl.replace(/\/+$/, "")}/${options.tenantId}`,
      tenantId: options.tenantId,
      dbId: options.dbId,
      storeKind: StoreKind.docs,
    });
    this.docsStore = new ClientNetworkContentAddressedStore(
      options.dbId,
      StoreKind.docs,
      transport,
      options.cryptoAdapter,
      "$guest",
      options.keys.signingKey,
      options.keys.decryptionKey,
      undefined,
      options.keys.signingPublicKey,
    );
    this.docsStore.setExternalTokenProvider(async () => options.token());
  }

  /** Whether the guest holds a key of the chat yet (a member added it as a reader). */
  get canRead(): boolean {
    return this.generations.size > 0;
  }

  /** Fetch what is new and return every document the guest can read, oldest first. */
  async refresh(): Promise<GuestChatDocument[]> {
    const metas = await this.docsStore.findNewEntries([...this.known, ...this.unreadable.keys()]);
    const generationsBefore = this.generations.size;
    const entries = metas.length > 0 ? await this.docsStore.getEntries(metas.map((meta) => meta.id)) : [];
    // Keys first: the group document's recipient blocks.
    for (const entry of entries) {
      if (entry.docId === this.options.groupDocId && entry.recipients) await this.ingestKeys(entry.recipients);
    }
    // A new generation may open what could not be read before.
    const retry = this.generations.size > generationsBefore ? [...this.unreadable.values()] : [];
    const ordered = [...retry, ...entries].sort((a, b) => (a.receivedAt ?? a.createdAt) - (b.receivedAt ?? b.createdAt));
    for (const entry of ordered) {
      if (await this.apply(entry)) {
        this.known.add(entry.id);
        this.unreadable.delete(entry.id);
      } else {
        this.unreadable.set(entry.id, entry);
      }
    }
    return [...this.docs.entries()]
      .filter(([docId, state]) => docId !== this.options.groupDocId && state.hasBase)
      .map(([docId, state]) => ({
        docId,
        data: plain(state.doc) as Record<string, unknown>,
        createdAt: state.createdAt,
        mine: sameKey(state.createdBy, this.options.keys.signingPublicKey),
        deleted: state.deleted,
      }))
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  private async ingestKeys(recipients: EntryRecipients): Promise<void> {
    try {
      const range = await openBundleRange({ crypto: this.options.cryptoAdapter, recipients, privateKey: this.options.keys.decryptionKey });
      for (const { epoch, key } of range) this.generations.set(epoch, key);
    } catch {
      // A block from before the guest was a reader: nothing for it.
    }
  }

  private async aesKey(epoch: number): Promise<CryptoKey> {
    let key = this.aesKeys.get(epoch);
    if (!key) {
      key = await this.options.cryptoAdapter
        .getSubtle()
        .importKey("raw", this.generations.get(epoch)! as BufferSource, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
      this.aesKeys.set(epoch, key);
    }
    return key;
  }

  private async decrypt(payload: Uint8Array): Promise<Uint8Array | null> {
    const subtle = this.options.cryptoAdapter.getSubtle();
    const epochs = [...this.generations.keys()].sort((a, b) => b - a);
    for (const epoch of epochs) {
      try {
        return new Uint8Array(
          await subtle.decrypt(
            { name: "AES-GCM", iv: payload.slice(0, 12) as BufferSource, tagLength: 128 },
            await this.aesKey(epoch),
            payload.slice(12) as BufferSource,
          ),
        );
      } catch {
        // another generation
      }
    }
    return null;
  }

  /** Applies one entry; false when it cannot be read (yet). */
  private async apply(entry: StoreEntry): Promise<boolean> {
    if (entry.entryType === "attachment_chunk") return true;
    const state =
      this.docs.get(entry.docId) ??
      ({
        doc: Automerge.init<Record<string, unknown>>(),
        entryByHash: new Map(),
        createdAt: entry.receivedAt ?? entry.createdAt,
        createdBy: entry.createdByPublicKey,
        deleted: false,
        applied: new Set(),
        hasBase: false,
      } satisfies DocState);
    if (state.applied.has(entry.id)) return true;
    if (entry.entryType === "doc_delete") {
      state.deleted = true;
    } else if (entry.entryType === "doc_undelete") {
      state.deleted = false;
    } else if (entry.entryType === "doc_create" || entry.entryType === "doc_change" || entry.entryType === "doc_snapshot") {
      const bytes = await this.decrypt(entry.encryptedData);
      if (!bytes) return false;
      if (entry.entryType === "doc_snapshot") {
        state.doc = Automerge.merge(state.doc, Automerge.load<Record<string, unknown>>(bytes));
      } else {
        const decoded = Automerge.decodeChange(bytes);
        if (decoded.hash) state.entryByHash.set(decoded.hash, entry.id);
        [state.doc] = Automerge.applyChanges(state.doc, [bytes]);
      }
      if (entry.entryType === "doc_create") {
        state.createdAt = entry.receivedAt ?? entry.createdAt;
        state.createdBy = entry.createdByPublicKey;
      }
      if (entry.entryType !== "doc_change") state.hasBase = true;
    } else {
      return true;
    }
    state.applied.add(entry.id);
    this.docs.set(entry.docId, state);
    return true;
  }

  private async sign(bytes: Uint8Array): Promise<Uint8Array> {
    return signAsGuest(this.options.cryptoAdapter, this.options.keys, bytes);
  }

  /** The store entry for one local Automerge change of `docId`. */
  private async entryFor(docId: string, state: DocState, changeBytes: Uint8Array, entryType: "doc_create" | "doc_change"): Promise<StoreEntry> {
    const crypto = this.options.cryptoAdapter;
    const subtle = crypto.getSubtle();
    const epoch = Math.max(...this.generations.keys());
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(
      await subtle.encrypt({ name: "AES-GCM", iv: iv as BufferSource, tagLength: 128 }, await this.aesKey(epoch), changeBytes as BufferSource),
    );
    const encryptedData = new Uint8Array(12 + ct.length);
    encryptedData.set(iv, 0);
    encryptedData.set(ct, 12);
    const decoded = Automerge.decodeChange(changeBytes);
    const deps = decoded.deps ?? [];
    const meta: StoreEntryMetadata = {
      entryType,
      id: await generateDocEntryId(docId, decoded.hash!, deps, subtle),
      contentHash: await computeContentHash(encryptedData, subtle),
      docId,
      dependencyIds: deps.map((hash) => state.entryByHash.get(hash)).filter((id): id is string => Boolean(id)),
      createdAt: Date.now(),
      createdByPublicKey: this.options.keys.signingPublicKey,
      decryptionKeyId: sealedKeyId(this.options.groupDocId),
      signature: await this.sign(encryptedData),
      originalSize: changeBytes.length,
      encryptedSize: encryptedData.length,
      entryVersion: CURRENT_STORE_ENTRY_VERSION,
    };
    meta.metadataSignature = await this.sign(buildEntrySigningBytes(entrySignatureFieldsFromEntry(meta)));
    if (decoded.hash) state.entryByHash.set(decoded.hash, meta.id);
    return { ...meta, encryptedData };
  }

  private async push(entry: StoreEntry): Promise<void> {
    const ack = await this.docsStore.putEntries([entry]);
    if (ack.rejected.length > 0) throw new Error(`guest chat: ${ack.rejected.map((item) => item.reason).join("; ")}`);
    this.known.add(entry.id);
  }

  /**
   * Write a new document under the guest's prefix (`<writePrefix><suffix>`),
   * strings as atomic values. Needs `chatWrite` and a key of the chat.
   */
  async create(suffix: string, fields: Record<string, unknown>): Promise<string> {
    if (!this.options.writePrefix) throw new Error("guest chat: this guest may not write");
    if (!this.canRead) throw new Error("guest chat: no key of the chat yet");
    if (!/^[a-z0-9_]{1,80}$/.test(suffix)) throw new Error("guest chat: invalid document id");
    const docId = `${this.options.writePrefix}${suffix}`;
    const doc = Automerge.change(Automerge.init<Record<string, unknown>>(), (draft: Record<string, unknown>) => {
      for (const [key, value] of Object.entries(fields)) draft[key] = hydrate(value);
    });
    const change = Automerge.getLastLocalChange(doc);
    if (!change) throw new Error("guest chat: nothing to write");
    const state: DocState = {
      doc,
      entryByHash: new Map(),
      createdAt: Date.now(),
      createdBy: this.options.keys.signingPublicKey,
      deleted: false,
      applied: new Set(),
      hasBase: true,
    };
    const entry = await this.entryFor(docId, state, change, "doc_create");
    await this.push(entry);
    state.applied.add(entry.id);
    this.docs.set(docId, state);
    return docId;
  }

  /** Change fields of one of the guest's own documents. */
  async update(docId: string, fields: Record<string, unknown>): Promise<void> {
    const state = this.docs.get(docId);
    if (!state || !this.options.writePrefix || !docId.startsWith(this.options.writePrefix)) {
      throw new Error("guest chat: only the guest's own documents can be changed");
    }
    const next = Automerge.change(state.doc, (draft: Record<string, unknown>) => {
      for (const [key, value] of Object.entries(fields)) {
        if (value === undefined) delete draft[key];
        else draft[key] = hydrate(value);
      }
    });
    const change = Automerge.getLastLocalChange(next);
    if (!change) return;
    const entry = await this.entryFor(docId, state, change, "doc_change");
    await this.push(entry);
    state.doc = next;
    state.applied.add(entry.id);
  }
}
