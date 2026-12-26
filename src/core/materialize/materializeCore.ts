/**
 * The CPU-heavy part of loading a document, without access to the store, the
 * directory or the tenant: check each entry's content hash and signature,
 * decrypt it, apply it to Automerge, and extract what an index needs (summary
 * fields). Everything that needs the database (which entries, whether an
 * author is trusted, which keys) is decided before, in the main thread, and
 * passed in. Runs in a worker (see MaterializationPool) or inline.
 *
 * Mirrors the fast path of BaseMindooDB.loadDocumentUncoalesced. Whatever
 * that path would handle specially (snapshot whose heads do not match, a key
 * that does not decrypt, a document over the load budget) is reported as
 * `ok: false`, and the caller loads the document the usual way.
 */
import { Automerge } from "../automerge-adapter";
import { applyChangesInSlices } from "../applyChangesInSlices";
import { assertDocumentLoadWithinBudget, getDocumentLoadBudget, setDocumentLoadBudget } from "../documentLoadGuard";
import { verifyEntrySignatureWithImportedKey } from "../crypto/EntrySignature";
import { computeContentHash } from "../utils/idGeneration";
import { snapshotHeadsMatch } from "../accesscontrol/materializationGuard";
import { extractSummaryFields } from "../indexing/summary/extractSummaryFields";
import type { ResolvedSummaryConfig } from "../indexing/summary/types";
import { extractFulltextFields } from "../indexing/fulltext/extractFulltextText";
import { extractVectorRows } from "../indexing/fulltext/VectorIndex";
import type { FulltextVectorRow } from "../cache/FulltextTable";
import type { ResolvedFulltextConfig } from "../indexing/fulltext/types";
import type { StoreEntryMetadata } from "../types";
import { automergeDocToJs, automergeValueToJs } from "./automergeToJs";
import { toSummaryValue } from "../indexing/summary/extractSummaryFields";
import { decodeChangeAttribution, type ChangeAttribution } from "../changeAttribution";

/** One store entry to verify, decrypt and apply. */
export interface MaterializeEntry {
  meta: StoreEntryMetadata;
  /** The encrypted payload as stored. */
  data: Uint8Array;
  /** The tenant's storage-format floor for this entry (BaseMindooDB.requiresMetadataSignature). */
  requireMetadataSignature: boolean;
}

export interface MaterializeTask {
  docId: string;
  /** A snapshot the planner chose; its heads must match the declared ones. */
  snapshot?: MaterializeEntry;
  /** Entries to apply (after the snapshot), in plan order. */
  entries: MaterializeEntry[];
  /** Symmetric key versions per decryptionKeyId, newest first. */
  keys: Record<string, Uint8Array[]>;
  /** Extract the summary fields with this configuration. */
  summary?: ResolvedSummaryConfig;
  /**
   * Extract the full-text fields with this configuration (see
   * DocumentFullTextIndex.applyDocument). With `extractors`, attachments that
   * an extractor would read make the result `fulltextNeedsDocument`.
   */
  fulltext?: { config: ResolvedFulltextConfig; extractors: boolean };
  /** The process's document load budget (setDocumentLoadBudget), in bytes. */
  loadBudget?: number | null;
  /**
   * History task (docs/history-index.md): apply `entries` one at a time in
   * the given (time) order, without a snapshot, and report the tracked
   * field values after each entry listed in `emitAfter` (ascending entry
   * indexes). Entries whose hash or signature fails are not applied.
   */
  history?: {
    fields: string[];
    emitAfter: number[];
    /**
     * Also report each entry's agent attribution (`ChangeAttribution`) in
     * `historyAttributions`, with the top-level fields an agent change touched.
     */
    attribution?: boolean;
  };
}

/** The agent attribution of one entry, with the top-level fields its change touched. */
export type HistoryEntryAttribution = ChangeAttribution & { fields: string[] };

/** Field values after one entry of a history task. */
export interface HistoryTaskState {
  /** Index of the entry in the task. */
  index: number;
  /** Values in the order of `history.fields`; `undefined` = absent. */
  values: unknown[];
}

export type MaterializeResult =
  | {
      docId: string;
      ok: true;
      /** Entry ids applied (snapshot first), for the automerge-hash mapping. */
      appliedEntryIds: string[];
      /** Entries skipped because the hash or signature did not verify. */
      invalidEntryIds: string[];
      /** `_lastModified` of the payload, if set. */
      payloadLastModified?: number;
      summaryFields?: Record<string, unknown>;
      /** Full-text fields, the attachment text under `attachmentText`. */
      fulltextFields?: Record<string, string>;
      attachmentText?: string | null;
      vectors?: FulltextVectorRow[];
      /** An attachment needs an extractor: index this document in the main thread. */
      fulltextNeedsDocument?: boolean;
      /** History task: the values after each `emitAfter` entry. */
      historyStates?: HistoryTaskState[];
      /** History task with `attribution`: per entry (`null`: no agent, or not applied). */
      historyAttributions?: Array<HistoryEntryAttribution | null>;
    }
  | { docId: string; ok: false; reason: string };

export interface MaterializeDeps {
  subtle: SubtleCrypto;
  /**
   * Synchronous crypto of the host (Node workers: `node:crypto`), used
   * instead of WebCrypto where it applies. Each function returns
   * `undefined` for an entry it does not handle (the async path then does).
   */
  sync?: {
    verify(entry: MaterializeEntry): boolean | undefined;
    decrypt(entry: MaterializeEntry, keys: Record<string, Uint8Array[]>): Uint8Array | null | undefined;
  };
  /** Imported Ed25519 verify keys per PEM (kept between tasks). */
  verifyKeys?: Map<string, Promise<CryptoKey>>;
  /** Imported AES keys per raw key (kept between tasks). */
  aesKeys?: Map<string, Promise<CryptoKey>>;
}

function pemToBytes(pem: string): ArrayBuffer {
  const base64 = pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

function bytesKey(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, "0");
  return out;
}

function verifyKey(deps: MaterializeDeps, pem: string): Promise<CryptoKey> {
  const cache = deps.verifyKeys;
  let key = cache?.get(pem);
  if (!key) {
    key = deps.subtle.importKey("spki", pemToBytes(pem), { name: "Ed25519" }, false, ["verify"]);
    cache?.set(pem, key);
  }
  return key;
}

function aesKey(deps: MaterializeDeps, raw: Uint8Array): Promise<CryptoKey> {
  const cache = deps.aesKeys;
  const id = cache ? bytesKey(raw) : "";
  let key = cache?.get(id);
  if (!key) {
    key = deps.subtle.importKey("raw", raw.slice(), { name: "AES-GCM" }, false, ["decrypt"]);
    cache?.set(id, key);
  }
  return key;
}

async function verifyEntry(deps: MaterializeDeps, entry: MaterializeEntry): Promise<boolean> {
  const sync = deps.sync?.verify(entry);
  if (sync !== undefined) return sync;
  if ((await computeContentHash(entry.data, deps.subtle)) !== entry.meta.contentHash) return false;
  const key = await verifyKey(deps, entry.meta.createdByPublicKey);
  return verifyEntrySignatureWithImportedKey(entry.meta, entry.data, key, deps.subtle, {
    requireMetadataSignature: entry.requireMetadataSignature,
  });
}

/** BaseMindooTenant.decryptPayload with the key versions passed in. */
async function decryptEntry(
  deps: MaterializeDeps,
  entry: MaterializeEntry,
  keys: Record<string, Uint8Array[]>,
): Promise<Uint8Array | null> {
  const payload = entry.data;
  if (payload.length < 12) return null;
  const sync = deps.sync?.decrypt(entry, keys);
  if (sync !== undefined) return sync;
  const iv = payload.slice(0, 12);
  const encrypted = payload.slice(12);
  for (const raw of keys[entry.meta.decryptionKeyId] ?? []) {
    try {
      const key = await aesKey(deps, raw);
      const plain = await deps.subtle.decrypt({ name: "AES-GCM", iv, tagLength: 128 }, key, encrypted);
      return new Uint8Array(plain);
    } catch {
      // another version of the key
    }
  }
  return null;
}

/** Attachments above this size are not extracted (DocumentFullTextIndex). */
const MAX_ATTACHMENT_EXTRACT_BYTES = 16 * 1024 * 1024;

/**
 * DocumentFullTextIndex.applyDocument without the index: the fields, and the
 * persisted attachment text (`extractedText`), read from the raw document
 * like `MindooDoc.getAttachments()`.
 */
function fulltextOf(
  doc: unknown,
  data: Record<string, unknown>,
  options: { config: ResolvedFulltextConfig; extractors: boolean },
): {
  fulltextFields: Record<string, string>;
  attachmentText: string | null;
  vectors: FulltextVectorRow[];
  fulltextNeedsDocument?: boolean;
} {
  const vectors = extractVectorRows(data, options.config.vectors);
  if (!options.config.enabled) return { fulltextFields: {}, attachmentText: null, vectors };
  const fulltextFields = extractFulltextFields(data, options.config);
  const attachments = ((doc as { _attachments?: unknown })._attachments ?? []) as Array<{
    extractedText?: unknown;
    extractionStatus?: unknown;
    size?: number;
  }>;
  const parts: string[] = [];
  let budget = options.config.maxFieldBytes;
  for (const attachment of attachments) {
    if (budget <= 0) break;
    if (typeof attachment.extractedText === "string") {
      const persisted = attachment.extractedText;
      if (persisted.trim().length > 0) {
        const clipped = persisted.length > budget ? persisted.slice(0, budget) : persisted;
        parts.push(clipped);
        budget -= clipped.length;
      }
      continue;
    }
    if (attachment.extractionStatus !== undefined) continue;
    if (options.extractors && (attachment.size ?? 0) <= MAX_ATTACHMENT_EXTRACT_BYTES) {
      // An extractor may read it: only the main thread can.
      return { fulltextFields, attachmentText: null, vectors, fulltextNeedsDocument: true };
    }
  }
  return { fulltextFields, attachmentText: parts.length > 0 ? parts.join(" ") : null, vectors };
}

/** The value of a field path of an Automerge document, as the summary stores it. */
export function historyFieldValue(doc: unknown, path: string): unknown {
  let current: unknown = doc;
  for (const segment of path.split(".")) {
    if (current === null || typeof current !== "object" || Array.isArray(current)) return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current === undefined ? undefined : toSummaryValue(automergeValueToJs(current));
}

/** See {@link MaterializeTask.history}. */
async function materializeHistory(task: MaterializeTask, deps: MaterializeDeps): Promise<MaterializeResult> {
  const { docId } = task;
  const history = task.history!;
  const verified = await Promise.all(task.entries.map((entry) => verifyEntry(deps, entry)));
  const invalidEntryIds = task.entries.filter((_, i) => !verified[i]).map((entry) => entry.meta.id);
  const decrypted = await Promise.all(
    task.entries.map((entry, i) => (verified[i] ? decryptEntry(deps, entry, task.keys) : Promise.resolve(null))),
  );
  if (decrypted.some((plain, i) => verified[i] && !plain)) return { docId, ok: false, reason: "key" };
  let doc = Automerge.init() as unknown;
  const appliedEntryIds: string[] = [];
  const historyStates: HistoryTaskState[] = [];
  const historyAttributions: Array<HistoryEntryAttribution | null> | undefined = history.attribution ? [] : undefined;
  let emit = 0;
  for (let i = 0; i < task.entries.length; i++) {
    const plain = decrypted[i];
    let attribution: ChangeAttribution | undefined;
    if (plain && historyAttributions) {
      try {
        attribution = decodeChangeAttribution(Automerge.decodeChange(plain).message);
      } catch {
        attribution = undefined;
      }
    }
    if (plain) {
      const before = attribution ? Automerge.getHeads(doc as never) : null;
      doc = Automerge.loadIncremental(doc as never, plain);
      appliedEntryIds.push(task.entries[i].meta.id);
      if (attribution && before) {
        // The top-level fields the agent's change touched (internal `_` fields left out).
        const fields = new Set<string>();
        try {
          for (const patch of Automerge.diff(doc as never, before, Automerge.getHeads(doc as never))) {
            const top = patch.path[0];
            if (typeof top === "string" && !top.startsWith("_")) fields.add(top);
          }
        } catch {
          // no field list
        }
        historyAttributions!.push({ ...attribution, fields: [...fields].sort() });
      } else if (historyAttributions) {
        historyAttributions.push(null);
      }
    } else if (historyAttributions) {
      historyAttributions.push(null);
    }
    while (emit < history.emitAfter.length && history.emitAfter[emit] < i) emit++;
    if (history.emitAfter[emit] === i) {
      historyStates.push({ index: i, values: history.fields.map((field) => historyFieldValue(doc, field)) });
      emit++;
    }
  }
  return { docId, ok: true, appliedEntryIds, invalidEntryIds, historyStates, ...(historyAttributions ? { historyAttributions } : {}) };
}

export async function materializeDocument(task: MaterializeTask, deps: MaterializeDeps): Promise<MaterializeResult> {
  const { docId } = task;
  if (task.history) {
    try {
      return await materializeHistory(task, deps);
    } catch (error) {
      return { docId, ok: false, reason: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
    }
  }
  const fail = (reason: string): MaterializeResult => ({ docId, ok: false, reason });
  const previousBudget = getDocumentLoadBudget();
  if (task.loadBudget !== undefined) setDocumentLoadBudget(task.loadBudget);
  try {
    const appliedEntryIds: string[] = [];
    let doc: unknown;
    let snapshotBytes: Uint8Array | null = null;
    if (task.snapshot) {
      if (!(await verifyEntry(deps, task.snapshot))) return fail("snapshot-signature");
      const plain = await decryptEntry(deps, task.snapshot, task.keys);
      if (!plain) return fail("key");
      assertDocumentLoadWithinBudget(docId, plain, []);
      doc = Automerge.load(plain);
      if (!snapshotHeadsMatch(Automerge.getHeads(doc as never), task.snapshot.meta.snapshotHeadHashes)) {
        return fail("snapshot-heads");
      }
      snapshotBytes = plain;
      appliedEntryIds.push(task.snapshot.meta.id);
    } else {
      doc = Automerge.init();
    }

    const verified = await Promise.all(task.entries.map((entry) => verifyEntry(deps, entry)));
    const invalidEntryIds = task.entries.filter((_, i) => !verified[i]).map((entry) => entry.meta.id);
    const toApply = task.entries.filter((_, i) => verified[i]);
    // Concurrently: WebCrypto answers asynchronously (Node: on its thread pool),
    // so awaiting one entry after the other would mostly wait.
    const decrypted = await Promise.all(toApply.map((entry) => decryptEntry(deps, entry, task.keys)));
    if (decrypted.some((plain) => !plain)) return fail("key");
    const changes = decrypted as Uint8Array[];
    appliedEntryIds.push(...toApply.map((entry) => entry.meta.id));
    if (changes.length > 0) {
      assertDocumentLoadWithinBudget(docId, snapshotBytes, changes);
      doc = applyChangesInSlices(doc as never, changes);
    }

    // As BaseMindooDB: `_lastModified` from the Automerge document itself.
    const lastModified = (doc as { _lastModified?: unknown })._lastModified;
    const data = task.summary || task.fulltext ? automergeDocToJs(doc) : {};
    const fulltext = task.fulltext ? fulltextOf(doc, data, task.fulltext) : null;
    return {
      docId,
      ok: true,
      appliedEntryIds,
      invalidEntryIds,
      ...(typeof lastModified === "number" ? { payloadLastModified: lastModified } : {}),
      ...(task.summary ? { summaryFields: extractSummaryFields(data, task.summary) } : {}),
      ...(fulltext ?? {}),
    };
  } catch (error) {
    return fail(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
  } finally {
    if (task.loadBudget !== undefined) setDocumentLoadBudget(previousBudget);
  }
}

/**
 * Materializes `tasks`, results in task order. The crypto of all tasks runs
 * concurrently (WebCrypto is asynchronous); Automerge work is synchronous and
 * runs one document at a time anyway.
 */
export function materializeDocuments(tasks: MaterializeTask[], deps: MaterializeDeps): Promise<MaterializeResult[]> {
  return Promise.all(tasks.map((task) => materializeDocument(task, deps)));
}
