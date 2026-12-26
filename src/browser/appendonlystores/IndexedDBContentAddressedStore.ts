/**
 * IndexedDB-backed ContentAddressedStore for browser environments.
 *
 * Provides persistent, indexed storage using the IndexedDB API. All indexing
 * is delegated to IDB itself (no in-memory maps), keeping memory usage low
 * even for stores with hundreds of thousands of entries.
 *
 * Schema (IDB version 2):
 *   - `entries`     : metadata per entry id, indexed by docId, contentHash,
 *                     (entryType, createdAt), (createdAt, id), and (receiptOrder, id)
 *   - `content`     : encrypted payload per contentHash with reference counting
 *   - `bloom_cache` : single cached bloom filter summary, incrementally updated
 *                     on inserts and fully rebuilt on purge or size threshold
 *   - `store_meta`  : small key/value records such as the next receipt-order counter
 *
 * @module IndexedDBContentAddressedStore
 */

import {
  StoreKind,
} from "../../core/appendonlystores/types";
import type {
  AttachmentReadPlan,
  AttachmentReadPlanOptions,
  ContentAddressedStore,
  DocumentMaterializationBatchPlan,
  DocumentMaterializationPlan,
  MaterializationPlanOptions,
  StoreIndexBuildStatus,
  AwaitIndexReadyOptions,
  StoreScanCursor,
  StoreScanFilters,
  StoreScanResult,
  StoreIdBloomSummary,
  StoreHead,
  OpenStoreOptions,
} from "../../core/appendonlystores/types";
import { MissingDependencyError } from "../../core/errors";
import { generateRandomUuid } from "../../core/utils/idGeneration";
import { planAttachmentReadByWalkingMetadata } from "../../core/appendonlystores/AttachmentReadPlanner";
import { computeBatchMaterializationPlan, computeDocumentMaterializationPlan } from "../../core/appendonlystores/MaterializationPlanner";
import { scanDocScopedEntries } from "../../core/appendonlystores/scanUtils";
import type {
  StoreEntry,
  StoreEntryMetadata,
  StoreEntryType,
} from "../../core/types";
import { Logger, MindooLogger, getDefaultLogLevel } from "../../core/logging";

// ---------------------------------------------------------------------------
// IDB Constants
// ---------------------------------------------------------------------------

const IDB_VERSION = 2;
const ENTRIES_STORE = "entries";
const CONTENT_STORE = "content";
const BLOOM_CACHE_STORE = "bloom_cache";
const META_STORE = "store_meta";

// Index names
const IDX_DOC_ID = "by_docId";
const IDX_ENTRY_TYPE_CREATED_AT = "by_entryType_createdAt";
const IDX_CREATED_AT_ID = "by_createdAt_id";
const IDX_RECEIPT_ORDER_ID = "by_receiptOrder_id";
const IDX_CONTENT_HASH = "by_contentHash";

// Bloom cache key
const BLOOM_CACHE_KEY = "current";
const RECEIPT_ORDER_COUNTER_KEY = "receiptOrderCounter";
const TOTAL_CONTENT_BYTES_KEY = "total_content_bytes";
const TOTAL_METADATA_BYTES_KEY = "total_metadata_bytes";
const STORE_EPOCH_KEY = "storeEpoch";
const MIGRATED_TO_KEY = "migratedTo";
const RECONNECT_RETRY_DELAYS_MS = [50, 250, 1000];

interface MetaValueRecord {
  key: string;
  value: number;
}

interface MetaStringValueRecord {
  key: string;
  value: string;
}

interface ContentRecord {
  contentHash: string;
  data: ArrayBufferLike | Uint8Array;
  refCount: number;
}

interface StoreByteTotals {
  contentBytes: number;
  metadataBytes: number;
  totalBytes: number;
}

function qualifyIndexedDbNamespace(namespace: string, storeKind: StoreKind): string {
  const separatorIndex = namespace.indexOf("-");
  if (separatorIndex === -1) {
    return `${namespace}_${storeKind}`;
  }
  return `${namespace.slice(0, separatorIndex)}_${storeKind}${namespace.slice(separatorIndex)}`;
}

export function isIndexedDBConnectionLostError(error: unknown): boolean {
  const name = error instanceof DOMException || error instanceof Error ? error.name : "";
  const message = error instanceof DOMException || error instanceof Error
    ? error.message
    : String(error ?? "");
  const normalized = message.toLowerCase();
  return name === "InvalidStateError"
    || name === "UnknownError"
    || normalized.includes("connection to indexed database server lost")
    || normalized.includes("connection to the database lost")
    || normalized.includes("database connection is closing")
    || normalized.includes("indexeddb transaction aborted");
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Browser-compatible bloom filter helpers (no Buffer dependency)
// ---------------------------------------------------------------------------

const DEFAULT_FALSE_POSITIVE_RATE = 0.01;
const DEFAULT_SALT = "mindoodb-bloom-v1";

function fnv1a32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function djb2_32(input: string): number {
  let hash = 5381;
  for (let i = 0; i < input.length; i++) {
    hash = ((hash << 5) + hash + input.charCodeAt(i)) >>> 0;
  }
  return hash >>> 0;
}

function computeBloomShape(
  itemCount: number,
  falsePositiveRate: number
): { bitCount: number; hashCount: number } {
  if (itemCount <= 0) {
    return { bitCount: 64, hashCount: 2 };
  }
  const ln2 = Math.log(2);
  const bitCount = Math.max(
    64,
    Math.ceil((-itemCount * Math.log(falsePositiveRate)) / (ln2 * ln2))
  );
  const hashCount = Math.max(1, Math.round((bitCount / itemCount) * ln2));
  return { bitCount, hashCount };
}

function bloomIndexes(
  id: string,
  bitCount: number,
  hashCount: number,
  salt: string
): number[] {
  const h1 = fnv1a32(`${salt}:${id}`);
  const h2 = djb2_32(`${id}:${salt}`) || 1;
  const indexes: number[] = [];
  for (let i = 0; i < hashCount; i++) {
    indexes.push((h1 + i * h2) % bitCount);
  }
  return indexes;
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Build a bloom filter summary from a list of entry IDs (browser-compatible).
 * Produces output identical to core bloom.ts but without Node.js Buffer.
 */
function createIdBloomSummaryBrowser(
  ids: string[],
  falsePositiveRate: number = DEFAULT_FALSE_POSITIVE_RATE
): StoreIdBloomSummary {
  const { bitCount, hashCount } = computeBloomShape(
    ids.length,
    falsePositiveRate
  );
  const bitset = new Uint8Array(Math.ceil(bitCount / 8));

  for (const id of ids) {
    const idxs = bloomIndexes(id, bitCount, hashCount, DEFAULT_SALT);
    for (const idx of idxs) {
      const byteIndex = Math.floor(idx / 8);
      const bitOffset = idx % 8;
      bitset[byteIndex] |= 1 << bitOffset;
    }
  }

  return {
    version: "bloom-v1",
    totalIds: ids.length,
    bitCount,
    hashCount,
    salt: DEFAULT_SALT,
    bitsetBase64: uint8ArrayToBase64(bitset),
  };
}

/**
 * Threshold multiplier for bloom filter rebuild.
 * When totalIds exceeds originalSizedFor * BLOOM_REBUILD_FACTOR the filter
 * is rebuilt from scratch to maintain the target false-positive rate.
 */
const BLOOM_REBUILD_FACTOR = 2;

/**
 * Incrementally add new IDs to an existing bloom filter summary.
 *
 * Because bloom filters only ever set bits to 1, adding IDs is safe without
 * a full recompute: decode the bitset, OR in the new bits, re-encode.
 *
 * Returns `null` when the filter should be fully rebuilt instead (totalIds
 * has grown past BLOOM_REBUILD_FACTOR * the size it was originally sized
 * for, meaning the false-positive rate has degraded beyond acceptable).
 */
function incrementalBloomUpdate(
  summary: StoreIdBloomSummary,
  newIds: string[]
): StoreIdBloomSummary | null {
  if (newIds.length === 0) return summary;

  const newTotal = summary.totalIds + newIds.length;

  // Check if the filter was sized for far fewer items than it now holds.
  // originalSizedFor is the item count the current bitCount/hashCount was
  // optimised for.  We back-derive it from the bloom shape formula:
  //   bitCount = -(n * ln(p)) / (ln2)^2  =>  n = -bitCount * (ln2)^2 / ln(p)
  const ln2 = Math.log(2);
  const originalSizedFor = Math.max(
    1,
    Math.floor(
      (-summary.bitCount * ln2 * ln2) /
        Math.log(DEFAULT_FALSE_POSITIVE_RATE)
    )
  );

  if (newTotal > originalSizedFor * BLOOM_REBUILD_FACTOR) {
    // False-positive rate has degraded too far; caller should rebuild.
    return null;
  }

  const bitset = base64ToUint8Array(summary.bitsetBase64);

  for (const id of newIds) {
    const idxs = bloomIndexes(
      id,
      summary.bitCount,
      summary.hashCount,
      summary.salt
    );
    for (const idx of idxs) {
      const byteIndex = Math.floor(idx / 8);
      const bitOffset = idx % 8;
      bitset[byteIndex] |= 1 << bitOffset;
    }
  }

  return {
    ...summary,
    totalIds: newTotal,
    bitsetBase64: uint8ArrayToBase64(bitset),
  };
}

// ---------------------------------------------------------------------------
// IDB helpers
// ---------------------------------------------------------------------------

/** Wrap an IDBRequest in a Promise. */
function reqToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/** Wrap an IDBTransaction completion in a Promise. */
function txToPromise(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () =>
      reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
}

/**
 * Returns the serialized metadata size used for approximate payload-byte
 * accounting. This excludes IndexedDB structural overhead such as keys,
 * indexes, and B-tree pages.
 */
function getMetadataPayloadBytes(metadata: StoreEntryMetadata): number {
  return JSON.stringify(metadata).length;
}

async function readNumericMetaValue(
  store: IDBObjectStore,
  key: string
): Promise<number | null> {
  const record = (await reqToPromise(
    store.get(key)
  )) as MetaValueRecord | undefined;
  return typeof record?.value === "number" ? record.value : null;
}

async function writeNumericMetaValue(
  store: IDBObjectStore,
  key: string,
  value: number
): Promise<void> {
  await reqToPromise(store.put({ key, value } satisfies MetaValueRecord));
}

async function computeStoredBytes(
  entriesStore: IDBObjectStore,
  contentStore: IDBObjectStore
): Promise<StoreByteTotals> {
  let contentBytes = 0;
  let metadataBytes = 0;

  await new Promise<void>((resolve, reject) => {
    const request = contentStore.openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) {
        resolve();
        return;
      }

      const record = cursor.value as ContentRecord;
      contentBytes += record.data.byteLength;
      cursor.continue();
    };
    request.onerror = () => reject(request.error);
  });

  await new Promise<void>((resolve, reject) => {
    const request = entriesStore.openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) {
        resolve();
        return;
      }

      metadataBytes += getMetadataPayloadBytes(
        cursor.value as StoreEntryMetadata
      );
      cursor.continue();
    };
    request.onerror = () => reject(request.error);
  });

  return {
    contentBytes,
    metadataBytes,
    totalBytes: contentBytes + metadataBytes,
  };
}

// ---------------------------------------------------------------------------
// Main class
// ---------------------------------------------------------------------------

/**
 * An IndexedDB-backed ContentAddressedStore.
 *
 * Each instance maps to a single IndexedDB database named
 * `mindoodb_<prefix>_<storeId>` where `prefix` comes from `options.basePath`
 * and defaults to `"default"`.
 *
 * Entries are stored in an `entries` object store with IDB indexes that
 * replace the in-memory Map indexes used by the InMemory and OnDisk stores.
 * Encrypted payloads are deduplicated via a `content` object store keyed
 * by `contentHash` with a `refCount` field.
 *
 * A single `bloom_cache` record avoids recomputing the bloom filter on every
 * `getIdBloomSummary()` call.
 */
export class IndexedDBContentAddressedStore implements ContentAddressedStore {
  private readonly storeId: string;
  private readonly storeKind: StoreKind;
  private readonly idbName: string;
  private readonly logger: Logger;

  private db: IDBDatabase | null = null;
  private openPromise: Promise<IDBDatabase> | null = null;

  constructor(
    storeId: string,
    storeKind: StoreKind = StoreKind.docs,
    logger?: Logger,
    options?: OpenStoreOptions,
  ) {
    this.storeId = storeId;
    this.storeKind = storeKind;
    this.logger =
      logger ??
      new MindooLogger(
        getDefaultLogLevel(),
        `IndexedDBStore:${storeId}:${storeKind}`,
        true
      );

    const prefix = (options?.basePath as string) || "default";
    this.idbName = `mindoodb_${qualifyIndexedDbNamespace(prefix, storeKind)}_${storeId}`;
  }

  // -------------------------------------------------------------------------
  // IDB lifecycle
  // -------------------------------------------------------------------------

  /** Lazily open the IDB database, creating object stores on first access. */
  private ensureOpen(): Promise<IDBDatabase> {
    if (this.db) {
      return Promise.resolve(this.db);
    }
    if (this.openPromise) {
      return this.openPromise;
    }

    this.openPromise = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(this.idbName, IDB_VERSION);

      request.onupgradeneeded = (event) => {
        const db = (event.target as IDBOpenDBRequest).result;
        const transaction = (event.target as IDBOpenDBRequest).transaction!;

        // entries store
        let entriesStore: IDBObjectStore;
        if (!db.objectStoreNames.contains(ENTRIES_STORE)) {
          entriesStore = db.createObjectStore(ENTRIES_STORE, {
            keyPath: "id",
          });
          entriesStore.createIndex(IDX_DOC_ID, "docId", { unique: false });
          entriesStore.createIndex(
            IDX_ENTRY_TYPE_CREATED_AT,
            ["entryType", "createdAt"],
            { unique: false }
          );
          entriesStore.createIndex(IDX_CREATED_AT_ID, ["createdAt", "id"], {
            unique: true,
          });
          entriesStore.createIndex(IDX_RECEIPT_ORDER_ID, ["receiptOrder", "id"], {
            unique: true,
          });
          entriesStore.createIndex(IDX_CONTENT_HASH, "contentHash", {
            unique: false,
          });
        } else {
          entriesStore = transaction.objectStore(ENTRIES_STORE);
          if (!entriesStore.indexNames.contains(IDX_RECEIPT_ORDER_ID)) {
            entriesStore.createIndex(IDX_RECEIPT_ORDER_ID, ["receiptOrder", "id"], {
              unique: true,
            });
          }
        }

        // content store
        if (!db.objectStoreNames.contains(CONTENT_STORE)) {
          db.createObjectStore(CONTENT_STORE, { keyPath: "contentHash" });
        }

        // bloom cache store
        if (!db.objectStoreNames.contains(BLOOM_CACHE_STORE)) {
          db.createObjectStore(BLOOM_CACHE_STORE, { keyPath: "key" });
        }

        // store meta
        let metaStore: IDBObjectStore;
        if (!db.objectStoreNames.contains(META_STORE)) {
          metaStore = db.createObjectStore(META_STORE, { keyPath: "key" });
        } else {
          metaStore = transaction.objectStore(META_STORE);
        }

        if ((event.oldVersion ?? 0) < 2) {
          let nextReceiptOrder = 1;
          const cursorReq = entriesStore.index(IDX_CREATED_AT_ID).openCursor();
          cursorReq.onsuccess = () => {
            const cursor = cursorReq.result;
            if (!cursor) {
              metaStore.put({
                key: RECEIPT_ORDER_COUNTER_KEY,
                value: nextReceiptOrder - 1,
              });
              return;
            }
            const metadata = cursor.value as StoreEntryMetadata;
            cursor.update({
              ...metadata,
              receiptOrder: nextReceiptOrder++,
            });
            cursor.continue();
          };
        }
      };

      request.onsuccess = () => {
        this.db = request.result;
        this.db.onversionchange = () => {
          this.logger.warn(
            "IndexedDB version change detected, closing connection"
          );
          this.resetConnection();
        };
        this.db.onclose = () => {
          this.logger.warn(
            `IndexedDB connection closed for ${this.idbName}; future operations will reopen it`
          );
          this.resetConnection();
        };
        void this.backfillStoredBytesIfNeeded(this.db)
          .then(() => resolve(this.db!))
          .catch((error) => {
            this.resetConnection();
            reject(error);
          });
      };

      request.onerror = () => {
        this.openPromise = null;
        reject(request.error);
      };

      request.onblocked = () => {
        this.logger.warn(
          `IndexedDB open blocked for ${this.idbName} – close other tabs?`
        );
      };
    });

    return this.openPromise;
  }

  // -------------------------------------------------------------------------
  // ContentAddressedStore interface
  // -------------------------------------------------------------------------

  getId(): string {
    return this.storeId;
  }

  getStoreKind(): StoreKind {
    return this.storeKind;
  }

  getCacheIdentity(): string {
    return `idb:${this.idbName}`;
  }

  private resetConnection(): void {
    const db = this.db;
    this.db = null;
    this.openPromise = null;
    try {
      db?.close();
    } catch {
      // Ignore close errors from already-invalid WebKit IDB handles.
    }
  }

  private async runWithReconnect<T>(
    opName: string,
    operation: () => Promise<T>
  ): Promise<T> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= RECONNECT_RETRY_DELAYS_MS.length; attempt++) {
      try {
        return await operation();
      } catch (error) {
        lastError = error;
        if (!isIndexedDBConnectionLostError(error) || attempt >= RECONNECT_RETRY_DELAYS_MS.length) {
          throw error;
        }
        this.logger.warn(
          `[idb-recovery] ${opName} failed for ${this.idbName}; reopening IndexedDB connection (attempt ${attempt + 1})`,
          error
        );
        this.resetConnection();
        await wait(RECONNECT_RETRY_DELAYS_MS[attempt]);
        await this.ensureOpen();
      }
    }
    throw lastError;
  }

  /**
   * Returns approximate payload bytes currently stored in this browser-backed
   * content-addressed store.
   *
   * `contentBytes` counts the encrypted payload blobs currently retained in the
   * deduplicated content store. `metadataBytes` counts the serialized metadata
   * entries. When multiple entries share the same `contentHash`, only the
   * first retained payload contributes to `contentBytes`; later references only
   * increase `refCount`.
   */
  async getStoredBytes(): Promise<StoreByteTotals> {
    return this.runWithReconnect("getStoredBytes", async () => {
      const db = await this.ensureOpen();
      const tx = db.transaction(META_STORE, "readonly");
      const metaOS = tx.objectStore(META_STORE);
      const contentBytes =
        (await readNumericMetaValue(metaOS, TOTAL_CONTENT_BYTES_KEY)) ?? 0;
      const metadataBytes =
        (await readNumericMetaValue(metaOS, TOTAL_METADATA_BYTES_KEY)) ?? 0;
      return {
        contentBytes,
        metadataBytes,
        totalBytes: contentBytes + metadataBytes,
      };
    });
  }

  async putEntries(entries: StoreEntry[]): Promise<void> {
    if (entries.length === 0) return;

    return this.runWithReconnect("putEntries", async () => {
    const db = await this.ensureOpen();
    const tx = db.transaction(
      [ENTRIES_STORE, CONTENT_STORE, BLOOM_CACHE_STORE, META_STORE],
      "readwrite"
    );
    const entriesOS = tx.objectStore(ENTRIES_STORE);
    const contentOS = tx.objectStore(CONTENT_STORE);
    const bloomOS = tx.objectStore(BLOOM_CACHE_STORE);
    const metaOS = tx.objectStore(META_STORE);

    const insertedIds: string[] = [];
    const counterRecord = (await reqToPromise(
      metaOS.get(RECEIPT_ORDER_COUNTER_KEY)
    )) as MetaValueRecord | undefined;
    let nextReceiptOrder =
      typeof counterRecord?.value === "number" ? counterRecord.value + 1 : 1;
    let totalContentBytes =
      (await readNumericMetaValue(metaOS, TOTAL_CONTENT_BYTES_KEY)) ?? 0;
    let totalMetadataBytes =
      (await readNumericMetaValue(metaOS, TOTAL_METADATA_BYTES_KEY)) ?? 0;

    for (const entry of entries) {
      // Check if entry already exists (skip duplicate)
      const existing = await reqToPromise(entriesOS.get(entry.id));
      if (existing) {
        this.logger.debug(`Entry ${entry.id} already exists, skipping`);
        continue;
      }

      // Separate metadata from encrypted data
      const { encryptedData, receiptOrder: _ignoredReceiptOrder, ...rest } = entry;
      const metadata: StoreEntryMetadata = {
        ...rest,
        receiptOrder: nextReceiptOrder++,
      };
      totalMetadataBytes += getMetadataPayloadBytes(metadata);

      // Store metadata
      await reqToPromise(entriesOS.put(metadata));

      // Deduplicate content
      const existingContent = (await reqToPromise(
        contentOS.get(entry.contentHash)
      )) as ContentRecord | undefined;
      if (existingContent) {
        existingContent.refCount += 1;
        await reqToPromise(contentOS.put(existingContent));
        this.logger.debug(
          `Content ${entry.contentHash.substring(0, 8)}... already exists (deduplicated)`
        );
      } else {
        await reqToPromise(
          contentOS.put({
            contentHash: entry.contentHash,
            data: encryptedData,
            refCount: 1,
          } satisfies ContentRecord)
        );
        totalContentBytes += encryptedData.byteLength;
        this.logger.debug(
          `Stored content for hash ${entry.contentHash.substring(0, 8)}...`
        );
      }

      insertedIds.push(entry.id);
      this.logger.debug(`Stored entry ${entry.id} for doc ${entry.docId}`);
    }

    if (insertedIds.length > 0) {
      await writeNumericMetaValue(
        metaOS,
        RECEIPT_ORDER_COUNTER_KEY,
        nextReceiptOrder - 1
      );
      await writeNumericMetaValue(
        metaOS,
        TOTAL_CONTENT_BYTES_KEY,
        totalContentBytes
      );
      await writeNumericMetaValue(
        metaOS,
        TOTAL_METADATA_BYTES_KEY,
        totalMetadataBytes
      );
    }

    // Incrementally update bloom cache with newly inserted IDs
    if (insertedIds.length > 0) {
      const cached = await reqToPromise(bloomOS.get(BLOOM_CACHE_KEY));

      if (cached && !cached.dirty && cached.summary) {
        // Try incremental update (returns null if rebuild is needed)
        const updated = incrementalBloomUpdate(
          cached.summary as StoreIdBloomSummary,
          insertedIds
        );
        if (updated) {
          await reqToPromise(
            bloomOS.put({
              key: BLOOM_CACHE_KEY,
              summary: updated,
              dirty: false,
            })
          );
          this.logger.debug(
            `Incrementally updated bloom cache (+${insertedIds.length} IDs, total ${updated.totalIds})`
          );
        } else {
          // Filter has grown past rebuild threshold; mark dirty for full recompute
          await reqToPromise(
            bloomOS.put({ key: BLOOM_CACHE_KEY, summary: null, dirty: true })
          );
          this.logger.debug(
            "Bloom cache exceeded rebuild threshold, marked dirty"
          );
        }
      } else {
        // No valid cache exists; mark dirty so next getIdBloomSummary() rebuilds
        await reqToPromise(
          bloomOS.put({ key: BLOOM_CACHE_KEY, summary: null, dirty: true })
        );
      }
    }

    await txToPromise(tx);
    });
  }

  /**
   * Apply witness receipts to already-stored entries (docs/accesscontrol.md §5.3).
   *
   * Updates the witness fields on the affected entry metadata and assigns each a
   * fresh `receiptOrder` (from the persisted counter) so the revision feed's
   * `scanEntriesSince` cursor re-discovers the now-witnessed entries. Receipts
   * whose entry is absent locally, or that match the stored witness, are skipped.
   */
  async applyWitnessReceipts(receipts: StoreEntryMetadata[]): Promise<void> {
    if (receipts.length === 0) return;

    return this.runWithReconnect("applyWitnessReceipts", async () => {
      const db = await this.ensureOpen();
      const tx = db.transaction([ENTRIES_STORE, META_STORE], "readwrite");
      const entriesOS = tx.objectStore(ENTRIES_STORE);
      const metaOS = tx.objectStore(META_STORE);

      const counterRecord = (await reqToPromise(
        metaOS.get(RECEIPT_ORDER_COUNTER_KEY)
      )) as MetaValueRecord | undefined;
      let nextReceiptOrder =
        typeof counterRecord?.value === "number" ? counterRecord.value + 1 : 1;

      let mutated = false;
      for (const receipt of receipts) {
        if (receipt.receivedAt === undefined) {
          continue;
        }
        const existing = (await reqToPromise(
          entriesOS.get(receipt.id)
        )) as StoreEntryMetadata | undefined;
        if (!existing) {
          continue;
        }
        if (
          existing.receivedAt === receipt.receivedAt &&
          existing.receivedByPublicKey === receipt.receivedByPublicKey
        ) {
          continue;
        }
        const updated: StoreEntryMetadata = {
          ...existing,
          receivedAt: receipt.receivedAt,
          receivedByPublicKey: receipt.receivedByPublicKey,
          receivedDateSignature: receipt.receivedDateSignature,
          receiptScheme: receipt.receiptScheme,
          receiptOrder: nextReceiptOrder++,
        };
        await reqToPromise(entriesOS.put(updated));
        mutated = true;
      }

      if (mutated) {
        await writeNumericMetaValue(
          metaOS,
          RECEIPT_ORDER_COUNTER_KEY,
          nextReceiptOrder - 1
        );
      }

      await txToPromise(tx);
    });
  }

  async getEntries(ids: string[]): Promise<StoreEntry[]> {
    if (ids.length === 0) return [];

    return this.runWithReconnect("getEntries", async () => {
    const db = await this.ensureOpen();
    const tx = db.transaction([ENTRIES_STORE, CONTENT_STORE], "readonly");
    const entriesOS = tx.objectStore(ENTRIES_STORE);
    const contentOS = tx.objectStore(CONTENT_STORE);

    // Pipeline all IDB requests inside the transaction instead of awaiting
    // each get sequentially (one event-loop turn per request). All metadata
    // gets are issued up front, then one content get per unique contentHash.
    const metadataResults = (await Promise.all(
      ids.map((id) => reqToPromise(entriesOS.get(id)))
    )) as Array<StoreEntryMetadata | undefined>;

    const uniqueHashes: string[] = [];
    const hashSeen = new Set<string>();
    for (const metadata of metadataResults) {
      if (metadata && !hashSeen.has(metadata.contentHash)) {
        hashSeen.add(metadata.contentHash);
        uniqueHashes.push(metadata.contentHash);
      }
    }
    const contentResults = await Promise.all(
      uniqueHashes.map((hash) => reqToPromise(contentOS.get(hash)))
    );
    const contentByHash = new Map<string, { data: ArrayBuffer } | undefined>();
    uniqueHashes.forEach((hash, i) => contentByHash.set(hash, contentResults[i]));

    const result: StoreEntry[] = [];
    for (let i = 0; i < ids.length; i++) {
      const metadata = metadataResults[i];
      if (!metadata) {
        this.logger.warn(`Entry ${ids[i]} not found`);
        continue;
      }
      const contentRecord = contentByHash.get(metadata.contentHash);
      if (!contentRecord) {
        this.logger.warn(
          `Content ${metadata.contentHash} not found for entry ${ids[i]}`
        );
        continue;
      }
      result.push({
        ...metadata,
        encryptedData: new Uint8Array(contentRecord.data),
      });
    }

    this.logger.debug(
      `Retrieved ${result.length} entries out of ${ids.length} requested`
    );
    return result;
    });
  }

  async getEntryMetadata(id: string): Promise<StoreEntryMetadata | null> {
    return this.runWithReconnect("getEntryMetadata", async () => {
      const db = await this.ensureOpen();
      const tx = db.transaction(ENTRIES_STORE, "readonly");
      const entriesOS = tx.objectStore(ENTRIES_STORE);
      const metadata = (await reqToPromise(entriesOS.get(id))) as StoreEntryMetadata | undefined;
      return metadata ?? null;
    });
  }

  async planAttachmentReadByWalkingMetadata(
    lastChunkId: string,
    attachmentSize: number,
    options: AttachmentReadPlanOptions,
  ): Promise<AttachmentReadPlan> {
    return planAttachmentReadByWalkingMetadata(this, lastChunkId, attachmentSize, options);
  }

  async hasEntries(ids: string[]): Promise<string[]> {
    if (ids.length === 0) return [];

    return this.runWithReconnect("hasEntries", async () => {
    const db = await this.ensureOpen();
    const tx = db.transaction(ENTRIES_STORE, "readonly");
    const entriesOS = tx.objectStore(ENTRIES_STORE);

    const existing: string[] = [];
    for (const id of ids) {
      const key = await reqToPromise(entriesOS.getKey(id));
      if (key !== undefined) {
        existing.push(id);
      }
    }

    this.logger.debug(
      `Found ${existing.length} existing entries out of ${ids.length} checked`
    );
    return existing;
    });
  }

  async findNewEntries(knownIds: string[]): Promise<StoreEntryMetadata[]> {
    return this.runWithReconnect("findNewEntries", async () => {
    const knownSet = new Set(knownIds);
    const db = await this.ensureOpen();
    const tx = db.transaction(ENTRIES_STORE, "readonly");
    const entriesOS = tx.objectStore(ENTRIES_STORE);

    const newEntries: StoreEntryMetadata[] = [];

    return new Promise<StoreEntryMetadata[]>((resolve, reject) => {
      const cursorReq = entriesOS.openCursor();
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor) {
          this.logger.debug(
            `Found ${newEntries.length} new entries out of total`
          );
          resolve(newEntries);
          return;
        }
        const metadata = cursor.value as StoreEntryMetadata;
        if (!knownSet.has(metadata.id)) {
          newEntries.push(metadata);
        }
        cursor.continue();
      };
      cursorReq.onerror = () => reject(cursorReq.error);
    });
    });
  }

  async findNewEntriesForDoc(
    knownIds: string[],
    docId: string
  ): Promise<StoreEntryMetadata[]> {
    return this.runWithReconnect("findNewEntriesForDoc", async () => {
    const knownSet = new Set(knownIds);
    const db = await this.ensureOpen();
    const tx = db.transaction(ENTRIES_STORE, "readonly");
    const entriesOS = tx.objectStore(ENTRIES_STORE);
    const index = entriesOS.index(IDX_DOC_ID);

    const newEntries: StoreEntryMetadata[] = [];

    return new Promise<StoreEntryMetadata[]>((resolve, reject) => {
      const cursorReq = index.openCursor(IDBKeyRange.only(docId));
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor) {
          this.logger.debug(
            `Found ${newEntries.length} new entries for doc ${docId}`
          );
          resolve(newEntries);
          return;
        }
        const metadata = cursor.value as StoreEntryMetadata;
        if (!knownSet.has(metadata.id)) {
          newEntries.push(metadata);
        }
        cursor.continue();
      };
      cursorReq.onerror = () => reject(cursorReq.error);
    });
    });
  }

  async findEntries(
    type: StoreEntryType,
    creationDateFrom: number | null,
    creationDateUntil: number | null
  ): Promise<StoreEntryMetadata[]> {
    return this.runWithReconnect("findEntries", async () => {
    const db = await this.ensureOpen();
    const tx = db.transaction(ENTRIES_STORE, "readonly");
    const entriesOS = tx.objectStore(ENTRIES_STORE);
    const index = entriesOS.index(IDX_ENTRY_TYPE_CREATED_AT);

    // Build key range on [entryType, createdAt]
    const lower = [type, creationDateFrom ?? -Infinity];
    const upper = [type, creationDateUntil ?? Infinity];
    const range = IDBKeyRange.bound(
      lower,
      upper,
      false, // lowerOpen: inclusive
      creationDateUntil !== null // upperOpen: exclusive when creationDateUntil is set
    );

    const results: StoreEntryMetadata[] = [];

    return new Promise<StoreEntryMetadata[]>((resolve, reject) => {
      const cursorReq = index.openCursor(range);
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor) {
          this.logger.debug(
            `Found ${results.length} entries of type ${type} in date range`
          );
          resolve(results);
          return;
        }
        results.push(cursor.value as StoreEntryMetadata);
        cursor.continue();
      };
      cursorReq.onerror = () => reject(cursorReq.error);
    });
    });
  }

  async getAllIds(): Promise<string[]> {
    return this.runWithReconnect("getAllIds", async () => {
    const db = await this.ensureOpen();
    const tx = db.transaction(ENTRIES_STORE, "readonly");
    const entriesOS = tx.objectStore(ENTRIES_STORE);
    const keys: string[] = [];

    return new Promise<string[]>((resolve, reject) => {
      const cursorReq = entriesOS.openKeyCursor();
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor) {
          this.logger.debug(`Returning ${keys.length} entry IDs`);
          resolve(keys);
          return;
        }
        keys.push(String(cursor.primaryKey));
        cursor.continue();
      };
      cursorReq.onerror = () => reject(cursorReq.error);
    });
    });
  }

  async scanEntriesSince(
    cursor: StoreScanCursor | null,
    limit: number = Number.MAX_SAFE_INTEGER,
    filters?: StoreScanFilters
  ): Promise<StoreScanResult> {
    return this.runWithReconnect("scanEntriesSince", async () => {
    // Doc-scoped fast path: stream the document's entries through the docId
    // index instead of cursoring over the whole entries store (one event-loop
    // round trip per record). Entry counts per document are small, so sorting
    // and filtering in JS is cheap.
    if (filters?.docId) {
      const docEntries = await this.readEntriesForDoc(filters.docId);
      return scanDocScopedEntries(docEntries, cursor, limit, filters);
    }

    const db = await this.ensureOpen();
    const tx = db.transaction(ENTRIES_STORE, "readonly");
    const entriesOS = tx.objectStore(ENTRIES_STORE);
    const index = entriesOS.index(IDX_RECEIPT_ORDER_ID);

    // Build lower bound from cursor
    let range: IDBKeyRange | null = null;
    if (cursor) {
      range = IDBKeyRange.lowerBound([cursor.receiptOrder, cursor.id], true);
    }

    const page: StoreEntryMetadata[] = [];

    return new Promise<StoreScanResult>((resolve, reject) => {
      const cursorReq = index.openCursor(range);
      let hasMore = false;

      cursorReq.onsuccess = () => {
        const idbCursor = cursorReq.result;
        if (!idbCursor) {
          const last = page.length > 0 ? page[page.length - 1] : null;
          resolve({
            entries: page,
            nextCursor: last
              ? { receiptOrder: last.receiptOrder ?? 0, id: last.id }
              : cursor,
            hasMore,
          });
          return;
        }

        const meta = idbCursor.value as StoreEntryMetadata;

        if (page.length >= limit) {
          // We already have enough entries. Check if this one matches filters
          // to determine hasMore.
          if (this.matchesScanFilters(meta, filters)) {
            hasMore = true;
          }
          const last = page[page.length - 1];
          resolve({
            entries: page,
            nextCursor: { receiptOrder: last.receiptOrder ?? 0, id: last.id },
            hasMore: true,
          });
          return;
        }

        if (this.matchesScanFilters(meta, filters)) {
          page.push(meta);
        }

        idbCursor.continue();
      };

      cursorReq.onerror = () => reject(cursorReq.error);
    });
    });
  }

  /**
   * Cheap head descriptor for incremental sync (see {@link StoreHead}).
   *
   * The epoch is created lazily on first read and persisted in the meta
   * store. `clearAllLocalData` deletes the whole IndexedDB database, so a
   * cleared store automatically starts a fresh epoch on next access.
   */
  async getStoreHead(): Promise<StoreHead> {
    return this.runWithReconnect("getStoreHead", async () => {
      const db = await this.ensureOpen();
      const tx = db.transaction(META_STORE, "readwrite");
      const metaOS = tx.objectStore(META_STORE);

      const epochRecord = (await reqToPromise(
        metaOS.get(STORE_EPOCH_KEY)
      )) as MetaStringValueRecord | undefined;
      let epoch = typeof epochRecord?.value === "string" && epochRecord.value.length > 0
        ? epochRecord.value
        : null;
      if (!epoch) {
        epoch = generateRandomUuid();
        await reqToPromise(
          metaOS.put({ key: STORE_EPOCH_KEY, value: epoch } satisfies MetaStringValueRecord)
        );
      }

      const maxReceiptOrder =
        (await readNumericMetaValue(metaOS, RECEIPT_ORDER_COUNTER_KEY)) ?? 0;
      await txToPromise(tx);
      return { epoch, maxReceiptOrder };
    });
  }

  /** Epoch of the store this one was completely copied into, if any. */
  async getMigratedTo(): Promise<string | null> {
    return this.runWithReconnect("getMigratedTo", async () => {
      const db = await this.ensureOpen();
      const tx = db.transaction(META_STORE, "readonly");
      const record = (await reqToPromise(
        tx.objectStore(META_STORE).get(MIGRATED_TO_KEY)
      )) as MetaStringValueRecord | undefined;
      return typeof record?.value === "string" ? record.value : null;
    });
  }

  async setMigratedTo(targetEpoch: string): Promise<void> {
    return this.runWithReconnect("setMigratedTo", async () => {
      const db = await this.ensureOpen();
      const tx = db.transaction(META_STORE, "readwrite");
      tx.objectStore(META_STORE).put({ key: MIGRATED_TO_KEY, value: targetEpoch } satisfies MetaStringValueRecord);
      await txToPromise(tx);
    });
  }

  async getIdBloomSummary(): Promise<StoreIdBloomSummary> {
    return this.runWithReconnect("getIdBloomSummary", async () => {
    const db = await this.ensureOpen();

    // Try to read from cache first
    const readTx = db.transaction(BLOOM_CACHE_STORE, "readonly");
    const bloomOS = readTx.objectStore(BLOOM_CACHE_STORE);
    const cached = await reqToPromise(bloomOS.get(BLOOM_CACHE_KEY));

    if (cached && !cached.dirty && cached.summary) {
      this.logger.debug("Returning cached bloom summary");
      return cached.summary as StoreIdBloomSummary;
    }

    // Recompute bloom summary
    this.logger.debug("Recomputing bloom summary");
    const ids = await this.getAllIds();
    const summary = createIdBloomSummaryBrowser(ids);

    // Persist to cache
    const writeTx = db.transaction(BLOOM_CACHE_STORE, "readwrite");
    const writeBloomOS = writeTx.objectStore(BLOOM_CACHE_STORE);
    await reqToPromise(
      writeBloomOS.put({
        key: BLOOM_CACHE_KEY,
        summary,
        dirty: false,
      })
    );
    await txToPromise(writeTx);

    return summary;
    });
  }

  async planDocumentMaterialization(
    docId: string,
    options?: MaterializationPlanOptions
  ): Promise<DocumentMaterializationPlan> {
    return this.runWithReconnect("planDocumentMaterialization", async () => {
      const entries = await this.readEntriesForDoc(docId);
      return computeDocumentMaterializationPlan(docId, entries, options);
    });
  }

  async planDocumentMaterializationBatch(
    docIds: string[],
    options?: MaterializationPlanOptions
  ): Promise<DocumentMaterializationBatchPlan> {
    return this.runWithReconnect("planDocumentMaterializationBatch", async () => {
      const all: StoreEntryMetadata[] = [];
      // Batch doc-scoped index reads so browser planning stays proportional to
      // the requested documents instead of loading the entire entries store.
      const concurrency = 16;
      for (let offset = 0; offset < docIds.length; offset += concurrency) {
        const batch = docIds.slice(offset, offset + concurrency);
        const batchResults = await Promise.all(
          batch.map((docId) => this.readEntriesForDoc(docId))
        );
        for (const entries of batchResults) {
          all.push(...entries);
        }
      }
      return computeBatchMaterializationPlan(all, docIds, options);
    });
  }

  async resolveDependencies(
    startId: string,
    options?: Record<string, unknown>
  ): Promise<string[]> {
    const stopAtEntryType = options?.stopAtEntryType as string | undefined;
    const maxDepth = options?.maxDepth as number | undefined;
    const includeStart = options?.includeStart !== false;

    return this.runWithReconnect("resolveDependencies", async () => {
    const db = await this.ensureOpen();
    const tx = db.transaction(ENTRIES_STORE, "readonly");
    const entriesOS = tx.objectStore(ENTRIES_STORE);

    const result: string[] = [];
    const visited = new Set<string>();
    const queue: Array<{ id: string; depth: number; from: string | null }> = [
      { id: startId, depth: 0, from: null },
    ];
    let queueIdx = 0;

    while (queueIdx < queue.length) {
      const { id, depth, from } = queue[queueIdx++];

      if (visited.has(id)) continue;
      visited.add(id);

      if (maxDepth !== undefined && depth > maxDepth) continue;

      const entry = (await reqToPromise(
        entriesOS.get(id)
      )) as StoreEntryMetadata | undefined;
      if (!entry) {
        throw new MissingDependencyError({
          startId,
          missingId: id,
          referencedBy: from,
          depth,
          resolvedCount: result.length,
        });
      }

      if (stopAtEntryType && entry.entryType === stopAtEntryType && id !== startId) {
        result.push(id);
        continue;
      }

      if (id !== startId || includeStart) {
        result.push(id);
      }

      for (const depId of entry.dependencyIds) {
        // Older versions wrote "" as the predecessor when appending to an empty attachment.
        if (depId && !visited.has(depId)) {
          queue.push({ id: depId, depth: depth + 1, from: id });
        }
      }
    }

    result.reverse();
    this.logger.debug(`Resolved ${result.length} dependencies for ${startId}`);
    return result;
    });
  }

  async purgeDocHistory(docId: string): Promise<void> {
    this.logger.info(`Purging entry history for document: ${docId}`);

    return this.runWithReconnect("purgeDocHistory", async () => {
    const db = await this.ensureOpen();
    const tx = db.transaction(
      [ENTRIES_STORE, CONTENT_STORE, BLOOM_CACHE_STORE, META_STORE],
      "readwrite"
    );
    const entriesOS = tx.objectStore(ENTRIES_STORE);
    const contentOS = tx.objectStore(CONTENT_STORE);
    const bloomOS = tx.objectStore(BLOOM_CACHE_STORE);
    const metaOS = tx.objectStore(META_STORE);
    const docIndex = entriesOS.index(IDX_DOC_ID);
    let totalContentBytes =
      (await readNumericMetaValue(metaOS, TOTAL_CONTENT_BYTES_KEY)) ?? 0;
    let totalMetadataBytes =
      (await readNumericMetaValue(metaOS, TOTAL_METADATA_BYTES_KEY)) ?? 0;

    // Collect all entries for this docId
    const entriesToPurge: StoreEntryMetadata[] = [];
    await new Promise<void>((resolve, reject) => {
      const cursorReq = docIndex.openCursor(IDBKeyRange.only(docId));
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor) {
          resolve();
          return;
        }
        entriesToPurge.push(cursor.value as StoreEntryMetadata);
        cursor.continue();
      };
      cursorReq.onerror = () => reject(cursorReq.error);
    });

    if (entriesToPurge.length === 0) {
      this.logger.debug(
        `No entries found for document ${docId}, nothing to purge`
      );
      return;
    }

    // Delete entries and decrement content ref counts
    for (const entry of entriesToPurge) {
      await reqToPromise(entriesOS.delete(entry.id));
      totalMetadataBytes -= getMetadataPayloadBytes(entry);

      const contentRecord = (await reqToPromise(
        contentOS.get(entry.contentHash)
      )) as ContentRecord | undefined;
      if (contentRecord) {
        const newCount = contentRecord.refCount - 1;
        if (newCount <= 0) {
          await reqToPromise(contentOS.delete(entry.contentHash));
          totalContentBytes -= contentRecord.data.byteLength;
          this.logger.debug(
            `Cleaned up orphaned content ${entry.contentHash.substring(0, 8)}...`
          );
        } else {
          contentRecord.refCount = newCount;
          await reqToPromise(contentOS.put(contentRecord));
        }
      }
    }

    // Invalidate bloom cache
    await reqToPromise(
      bloomOS.put({ key: BLOOM_CACHE_KEY, summary: null, dirty: true })
    );
    await writeNumericMetaValue(
      metaOS,
      TOTAL_CONTENT_BYTES_KEY,
      Math.max(0, totalContentBytes)
    );
    await writeNumericMetaValue(
      metaOS,
      TOTAL_METADATA_BYTES_KEY,
      Math.max(0, totalMetadataBytes)
    );

    await txToPromise(tx);
    this.logger.info(
      `Purged ${entriesToPurge.length} entries for document ${docId}`
    );
    });
  }

  async deleteEntriesForAttachment(docId: string, attachmentId: string): Promise<number> {
    const prefix = `${docId}_a_${attachmentId}_`;
    return this.deleteEntriesWhere(
      `deleteEntriesForAttachment:${attachmentId}`,
      (entry) => entry.docId === docId
        && entry.entryType === "attachment_chunk"
        && (entry.attachmentId === attachmentId || entry.id.startsWith(prefix))
    );
  }

  async deleteEntriesById(entryIds: string[]): Promise<number> {
    if (entryIds.length === 0) {
      return 0;
    }
    const ids = new Set(entryIds);
    return this.deleteEntriesWhere(
      "deleteEntriesById",
      (entry) => ids.has(entry.id)
    );
  }

  async clearAllLocalData(): Promise<void> {
    this.logger.info(`Clearing all local data for store ${this.storeId}`);

    if (this.db) {
      this.db.close();
      this.db = null;
      this.openPromise = null;
    }

    return new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase(this.idbName);
      request.onsuccess = () => {
        this.logger.info(`Deleted IndexedDB database ${this.idbName}`);
        resolve();
      };
      request.onerror = () => reject(request.error);
      request.onblocked = () => {
        this.logger.warn(
          `IndexedDB delete blocked for ${this.idbName} – close other tabs?`
        );
      };
    });
  }

  async awaitIndexReady(
    _options?: AwaitIndexReadyOptions
  ): Promise<StoreIndexBuildStatus> {
    return {
      phase: "ready",
      indexingEnabled: true,
      progress01: 1,
    };
  }

  getIndexBuildStatus(): StoreIndexBuildStatus {
    return {
      phase: "ready",
      indexingEnabled: true,
      progress01: 1,
    };
  }

  // -------------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------------

  private matchesScanFilters(
    meta: StoreEntryMetadata,
    filters?: StoreScanFilters
  ): boolean {
    if (filters?.docId && meta.docId !== filters.docId) {
      return false;
    }
    if (
      filters?.entryTypes &&
      filters.entryTypes.length > 0 &&
      !filters.entryTypes.includes(meta.entryType)
    ) {
      return false;
    }
    if (
      filters?.creationDateFrom !== undefined &&
      filters.creationDateFrom !== null &&
      meta.createdAt < filters.creationDateFrom
    ) {
      return false;
    }
    if (
      filters?.creationDateUntil !== undefined &&
      filters.creationDateUntil !== null &&
      meta.createdAt >= filters.creationDateUntil
    ) {
      return false;
    }
    return true;
  }

  private async deleteEntriesWhere(
    opName: string,
    predicate: (entry: StoreEntryMetadata) => boolean
  ): Promise<number> {
    return this.runWithReconnect(opName, async () => {
      const db = await this.ensureOpen();
      const tx = db.transaction(
        [ENTRIES_STORE, CONTENT_STORE, BLOOM_CACHE_STORE, META_STORE],
        "readwrite"
      );
      const entriesOS = tx.objectStore(ENTRIES_STORE);
      const contentOS = tx.objectStore(CONTENT_STORE);
      const bloomOS = tx.objectStore(BLOOM_CACHE_STORE);
      const metaOS = tx.objectStore(META_STORE);
      let totalContentBytes =
        (await readNumericMetaValue(metaOS, TOTAL_CONTENT_BYTES_KEY)) ?? 0;
      let totalMetadataBytes =
        (await readNumericMetaValue(metaOS, TOTAL_METADATA_BYTES_KEY)) ?? 0;
      let removedCount = 0;

      await new Promise<void>((resolve, reject) => {
        const cursorReq = entriesOS.openCursor();
        cursorReq.onsuccess = async () => {
          const cursor = cursorReq.result;
          if (!cursor) {
            resolve();
            return;
          }
          try {
            const entry = cursor.value as StoreEntryMetadata;
            if (predicate(entry)) {
              await reqToPromise(cursor.delete());
              totalMetadataBytes -= getMetadataPayloadBytes(entry);
              const contentRecord = (await reqToPromise(
                contentOS.get(entry.contentHash)
              )) as ContentRecord | undefined;
              if (contentRecord) {
                const nextRefCount = contentRecord.refCount - 1;
                if (nextRefCount <= 0) {
                  await reqToPromise(contentOS.delete(entry.contentHash));
                  totalContentBytes -= contentRecord.data.byteLength;
                } else {
                  contentRecord.refCount = nextRefCount;
                  await reqToPromise(contentOS.put(contentRecord));
                }
              }
              removedCount++;
            }
            cursor.continue();
          } catch (error) {
            reject(error);
          }
        };
        cursorReq.onerror = () => reject(cursorReq.error);
      });

      if (removedCount > 0) {
        await reqToPromise(
          bloomOS.put({ key: BLOOM_CACHE_KEY, summary: null, dirty: true })
        );
        await writeNumericMetaValue(
          metaOS,
          TOTAL_CONTENT_BYTES_KEY,
          Math.max(0, totalContentBytes)
        );
        await writeNumericMetaValue(
          metaOS,
          TOTAL_METADATA_BYTES_KEY,
          Math.max(0, totalMetadataBytes)
        );
      }
      await txToPromise(tx);
      return removedCount;
    });
  }

  private async readEntriesForDoc(docId: string): Promise<StoreEntryMetadata[]> {
    const db = await this.ensureOpen();
    const tx = db.transaction(ENTRIES_STORE, "readonly");
    const entriesOS = tx.objectStore(ENTRIES_STORE);
    const index = entriesOS.index(IDX_DOC_ID);
    const entries: StoreEntryMetadata[] = [];

    // Stream one document's metadata through the docId index so callers can
    // plan or hydrate per-doc state without a whole-store metadata read.
    return new Promise<StoreEntryMetadata[]>((resolve, reject) => {
      const cursorReq = index.openCursor(IDBKeyRange.only(docId));
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor) {
          resolve(entries);
          return;
        }
        entries.push(cursor.value as StoreEntryMetadata);
        cursor.continue();
      };
      cursorReq.onerror = () => reject(cursorReq.error);
    });
  }

  /**
   * Backfills the byte counters the first time an existing database is opened
   * after payload accounting is introduced. The backfill persists both totals
   * within one transaction so later writes start from a consistent baseline.
   */
  private async backfillStoredBytesIfNeeded(db: IDBDatabase): Promise<void> {
    const readTx = db.transaction(META_STORE, "readonly");
    const readMetaOS = readTx.objectStore(META_STORE);
    const contentBytes = await readNumericMetaValue(
      readMetaOS,
      TOTAL_CONTENT_BYTES_KEY
    );
    const metadataBytes = await readNumericMetaValue(
      readMetaOS,
      TOTAL_METADATA_BYTES_KEY
    );

    if (contentBytes !== null && metadataBytes !== null) {
      return;
    }

    const writeTx = db.transaction(
      [ENTRIES_STORE, CONTENT_STORE, META_STORE],
      "readwrite"
    );
    const totals = await computeStoredBytes(
      writeTx.objectStore(ENTRIES_STORE),
      writeTx.objectStore(CONTENT_STORE)
    );
    const writeMetaOS = writeTx.objectStore(META_STORE);
    await writeNumericMetaValue(
      writeMetaOS,
      TOTAL_CONTENT_BYTES_KEY,
      totals.contentBytes
    );
    await writeNumericMetaValue(
      writeMetaOS,
      TOTAL_METADATA_BYTES_KEY,
      totals.metadataBytes
    );
    await txToPromise(writeTx);
  }
}

/**
 * Reads content-addressed payload counters from an existing IndexedDB database
 * without opening the higher-level store abstraction or triggering a backfill.
 *
 * The returned byte counts reflect encrypted content payload bytes plus
 * serialized metadata payload bytes already persisted by the store. For older
 * browser databases that predate the byte counters, the helper falls back to a
 * read-only scan of the legacy stores instead of writing the missing totals.
 * When the database does not exist, the function returns `null`.
 */
export async function readContentAddressedStoreBytes(
  idbName: string
): Promise<Omit<StoreByteTotals, "totalBytes"> | null> {
  return new Promise((resolve, reject) => {
    let createdDuringProbe = false;
    const request = indexedDB.open(idbName);

    request.onupgradeneeded = (event) => {
      if (event.oldVersion === 0) {
        createdDuringProbe = true;
        request.transaction?.abort();
      }
    };

    request.onsuccess = async () => {
      const db = request.result;
      try {
        let contentBytes: number | null = null;
        let metadataBytes: number | null = null;

        if (db.objectStoreNames.contains(META_STORE)) {
          const tx = db.transaction(META_STORE, "readonly");
          const metaOS = tx.objectStore(META_STORE);
          contentBytes = await readNumericMetaValue(
            metaOS,
            TOTAL_CONTENT_BYTES_KEY
          );
          metadataBytes = await readNumericMetaValue(
            metaOS,
            TOTAL_METADATA_BYTES_KEY
          );
        }

        if (contentBytes === null || metadataBytes === null) {
          if (
            !db.objectStoreNames.contains(ENTRIES_STORE) ||
            !db.objectStoreNames.contains(CONTENT_STORE)
          ) {
            db.close();
            resolve(null);
            return;
          }

          const scanTx = db.transaction(
            [ENTRIES_STORE, CONTENT_STORE],
            "readonly"
          );
          const totals = await computeStoredBytes(
            scanTx.objectStore(ENTRIES_STORE),
            scanTx.objectStore(CONTENT_STORE)
          );
          await txToPromise(scanTx);
          contentBytes = totals.contentBytes;
          metadataBytes = totals.metadataBytes;
        }

        db.close();
        resolve({ contentBytes, metadataBytes });
      } catch (error) {
        db.close();
        reject(error);
      }
    };

    request.onerror = async () => {
      if (createdDuringProbe || request.error?.name === "AbortError") {
        try {
          await new Promise<void>((cleanupResolve) => {
            const cleanupRequest = indexedDB.deleteDatabase(idbName);
            cleanupRequest.onsuccess = () => cleanupResolve();
            cleanupRequest.onerror = () => cleanupResolve();
            cleanupRequest.onblocked = () => cleanupResolve();
          });
        } finally {
          resolve(null);
        }
        return;
      }

      reject(
        request.error ??
          new Error(`Could not open IndexedDB database "${idbName}".`)
      );
    };
  });
}
