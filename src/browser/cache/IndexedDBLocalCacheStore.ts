import type { LocalCacheRecord, LocalCacheStore } from "../../core/cache/LocalCacheStore";
import { isIndexedDBConnectionLostError } from "../appendonlystores/IndexedDBContentAddressedStore";

const STORE_NAME = "kv";
const SIZE_META_STORE = "size_meta";
const TOTAL_BYTES_KEY = "totalBytes";
const IDB_VERSION = 2;
const RECONNECT_RETRY_DELAYS_MS = [50, 250, 1000];

interface SizeMetaRecord {
  key: string;
  value: number;
}

function getPayloadBytes(value: ArrayBuffer | Uint8Array): number {
  return value.byteLength;
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function transactionToPromise(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () =>
      reject(tx.error ?? new Error("IndexedDB transaction aborted."));
  });
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

async function readStoredBytesValue(store: IDBObjectStore): Promise<number | null> {
  const record = (await requestToPromise(
    store.get(TOTAL_BYTES_KEY)
  )) as SizeMetaRecord | undefined;
  return typeof record?.value === "number" ? record.value : null;
}

async function writeStoredBytesValue(
  store: IDBObjectStore,
  value: number
): Promise<void> {
  await requestToPromise(
    store.put({ key: TOTAL_BYTES_KEY, value } satisfies SizeMetaRecord)
  );
}

async function computeCacheStoredBytes(store: IDBObjectStore): Promise<number> {
  let totalBytes = 0;

  await new Promise<void>((resolve, reject) => {
    const request = store.openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) {
        resolve();
        return;
      }

      totalBytes += getPayloadBytes(cursor.value as ArrayBuffer);
      cursor.continue();
    };
    request.onerror = () => reject(request.error);
  });

  return totalBytes;
}

/**
 * Browser IndexedDB-backed {@link LocalCacheStore}.
 *
 * Uses a single IndexedDB database with one object store.
 * Keys are stored as `<type>\0<id>` strings for efficient prefix scanning.
 */
export class IndexedDBLocalCacheStore implements LocalCacheStore {
  private readonly dbName: string;
  private db: IDBDatabase | null = null;
  private openPromise: Promise<IDBDatabase> | null = null;

  constructor(dbName: string = "mindoodb-cache") {
    this.dbName = dbName;
  }

  private async getDb(): Promise<IDBDatabase> {
    if (this.db) return this.db;
    if (this.openPromise) return this.openPromise;

    this.openPromise = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(this.dbName, IDB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
        if (!db.objectStoreNames.contains(SIZE_META_STORE)) {
          db.createObjectStore(SIZE_META_STORE, { keyPath: "key" });
        }
      };
      request.onsuccess = () => {
        this.db = request.result;
        this.db.onversionchange = () => {
          this.resetConnection();
        };
        this.db.onclose = () => {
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
    });

    return this.openPromise;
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
        this.resetConnection();
        await wait(RECONNECT_RETRY_DELAYS_MS[attempt]);
        await this.getDb();
      }
    }
    throw lastError;
  }

  private toKey(type: string, id: string): string {
    return `${type}\0${id}`;
  }

  /**
   * Returns the approximate payload bytes stored in this IndexedDB cache.
   *
   * The total reflects the raw `ArrayBuffer.byteLength` of cached values and
   * excludes IndexedDB structural overhead.
   */
  async getStoredBytes(): Promise<number> {
    return this.runWithReconnect(async () => {
      const db = await this.getDb();
      const tx = db.transaction(SIZE_META_STORE, "readonly");
      const sizeMetaStore = tx.objectStore(SIZE_META_STORE);
      return (await readStoredBytesValue(sizeMetaStore)) ?? 0;
    });
  }

  async get(type: string, id: string): Promise<Uint8Array | null> {
    return this.runWithReconnect(async () => {
    const db = await this.getDb();
    return new Promise<Uint8Array | null>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const store = tx.objectStore(STORE_NAME);
      const request = store.get(this.toKey(type, id));
      request.onsuccess = () => {
        const result = request.result;
        if (result === undefined) {
          resolve(null);
        } else {
          resolve(new Uint8Array(result));
        }
      };
      request.onerror = () => reject(request.error);
    });
    });
  }

  /**
   * Batch read that issues all `get` requests inside a single readonly
   * transaction. Compared to N independent `get` calls, this avoids the
   * per-call IndexedDB transaction setup/teardown cost and lets the engine
   * pipeline the underlying disk reads.
   *
   * Results are returned in the same order as `ids`. Missing entries become
   * `null` at their index.
   */
  async getMany(type: string, ids: string[]): Promise<Array<Uint8Array | null>> {
    if (ids.length === 0) return [];
    return this.runWithReconnect(async () => {
      const db = await this.getDb();
      return new Promise<Array<Uint8Array | null>>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, "readonly");
        const store = tx.objectStore(STORE_NAME);
        const results: Array<Uint8Array | null> = new Array(ids.length).fill(null);
        let firstError: unknown = null;

        for (let i = 0; i < ids.length; i++) {
          const index = i;
          const request = store.get(this.toKey(type, ids[i]));
          request.onsuccess = () => {
            const value = request.result;
            results[index] = value === undefined ? null : new Uint8Array(value);
          };
          request.onerror = () => {
            if (firstError === null) firstError = request.error;
          };
        }

        tx.oncomplete = () => {
          if (firstError !== null) reject(firstError);
          else resolve(results);
        };
        tx.onerror = () => reject(tx.error ?? firstError);
        tx.onabort = () =>
          reject(tx.error ?? firstError ?? new Error("IndexedDB transaction aborted."));
      });
    });
  }

  async put(type: string, id: string, value: Uint8Array): Promise<void> {
    return this.runWithReconnect(async () => {
    const db = await this.getDb();
    const tx = db.transaction([STORE_NAME, SIZE_META_STORE], "readwrite");
    const store = tx.objectStore(STORE_NAME);
    const sizeMetaStore = tx.objectStore(SIZE_META_STORE);
    const key = this.toKey(type, id);
    const existingValue = (await requestToPromise(
      store.get(key)
    )) as ArrayBuffer | undefined;
    const totalBytes = (await readStoredBytesValue(sizeMetaStore)) ?? 0;
    const nextValue = value.slice().buffer;
    const nextTotalBytes =
      totalBytes - getPayloadBytes(existingValue ?? new ArrayBuffer(0)) + nextValue.byteLength;
    store.put(nextValue, key);
    await writeStoredBytesValue(sizeMetaStore, Math.max(0, nextTotalBytes));
    await transactionToPromise(tx);
    });
  }

  async putMany(records: LocalCacheRecord[]): Promise<void> {
    if (records.length === 0) return;
    return this.runWithReconnect(async () => {
      const db = await this.getDb();
      const tx = db.transaction([STORE_NAME, SIZE_META_STORE], "readwrite");
      const store = tx.objectStore(STORE_NAME);
      const sizeMetaStore = tx.objectStore(SIZE_META_STORE);
      // The last of several records with the same key wins.
      const values = new Map(records.map(({ type, id, value }) => [this.toKey(type, id), value.slice().buffer]));
      const existing = await Promise.all(
        [...values.keys()].map((key) => requestToPromise(store.get(key)) as Promise<ArrayBuffer | undefined>),
      );
      let totalBytes = (await readStoredBytesValue(sizeMetaStore)) ?? 0;
      for (const value of existing) totalBytes -= getPayloadBytes(value ?? new ArrayBuffer(0));
      for (const [key, value] of values) {
        totalBytes += value.byteLength;
        store.put(value, key);
      }
      await writeStoredBytesValue(sizeMetaStore, Math.max(0, totalBytes));
      await transactionToPromise(tx);
    });
  }

  async delete(type: string, id: string): Promise<void> {
    return this.runWithReconnect(async () => {
    const db = await this.getDb();
    const tx = db.transaction([STORE_NAME, SIZE_META_STORE], "readwrite");
    const store = tx.objectStore(STORE_NAME);
    const sizeMetaStore = tx.objectStore(SIZE_META_STORE);
    const key = this.toKey(type, id);
    const existingValue = (await requestToPromise(
      store.get(key)
    )) as ArrayBuffer | undefined;
    const totalBytes = (await readStoredBytesValue(sizeMetaStore)) ?? 0;
    store.delete(key);
    await writeStoredBytesValue(
      sizeMetaStore,
      Math.max(0, totalBytes - getPayloadBytes(existingValue ?? new ArrayBuffer(0)))
    );
    await transactionToPromise(tx);
    });
  }

  async list(type: string): Promise<string[]> {
    return this.runWithReconnect(async () => {
    const db = await this.getDb();
    const prefix = `${type}\0`;

    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const store = tx.objectStore(STORE_NAME);
      const range = IDBKeyRange.bound(prefix, prefix + "\uffff", false, false);
      const request = store.getAllKeys(range);
      request.onsuccess = () => {
        const keys = request.result as string[];
        resolve(keys.map(k => k.slice(prefix.length)));
      };
      request.onerror = () => reject(request.error);
    });
    });
  }

  async listPrefix(type: string, idPrefix: string): Promise<string[]> {
    return this.runWithReconnect(async () => {
    const db = await this.getDb();
    const typePrefix = `${type}\0`;
    const prefix = `${typePrefix}${idPrefix}`;

    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const store = tx.objectStore(STORE_NAME);
      const range = IDBKeyRange.bound(prefix, prefix + "\uffff", false, false);
      const request = store.getAllKeys(range);
      request.onsuccess = () => {
        const keys = request.result as string[];
        resolve(keys.map(k => k.slice(typePrefix.length)));
      };
      request.onerror = () => reject(request.error);
    });
    });
  }

  async clear(): Promise<void> {
    return this.runWithReconnect(async () => {
    const db = await this.getDb();
    const tx = db.transaction([STORE_NAME, SIZE_META_STORE], "readwrite");
    const store = tx.objectStore(STORE_NAME);
    const sizeMetaStore = tx.objectStore(SIZE_META_STORE);
    store.clear();
    await writeStoredBytesValue(sizeMetaStore, 0);
    await transactionToPromise(tx);
    });
  }

  /**
   * Backfills the cache byte counter after upgrading an existing database.
   * Values are summed from the raw `ArrayBuffer.byteLength` of the `kv` store
   * and then persisted before callers observe the opened database.
   */
  private async backfillStoredBytesIfNeeded(db: IDBDatabase): Promise<void> {
    const readTx = db.transaction(SIZE_META_STORE, "readonly");
    const existingValue = await readStoredBytesValue(
      readTx.objectStore(SIZE_META_STORE)
    );
    if (existingValue !== null) {
      return;
    }

    const writeTx = db.transaction([STORE_NAME, SIZE_META_STORE], "readwrite");
    const store = writeTx.objectStore(STORE_NAME);
    const sizeMetaStore = writeTx.objectStore(SIZE_META_STORE);
    const totalBytes = await computeCacheStoredBytes(store);

    await writeStoredBytesValue(sizeMetaStore, totalBytes);
    await transactionToPromise(writeTx);
  }
}

/**
 * Reads the cache byte counter from an existing IndexedDB database without
 * constructing the higher-level cache abstraction or triggering a backfill.
 *
 * For older browser databases that predate the size counter, the helper falls
 * back to a read-only scan of the `kv` store instead of writing migration
 * metadata. The function returns `null` only when the database does not exist.
 */
async function openExistingIndexedDb(idbName: string): Promise<IDBDatabase | null> {
  return new Promise((resolve, reject) => {
    let createdDuringProbe = false;
    const request = indexedDB.open(idbName);

    request.onupgradeneeded = (event) => {
      if (event.oldVersion === 0) {
        createdDuringProbe = true;
        request.transaction?.abort();
      }
    };

    request.onsuccess = () => {
      resolve(request.result);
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

export async function readLocalCacheStoreBytes(
  idbName: string
): Promise<number | null> {
  const db = await openExistingIndexedDb(idbName);
  if (!db) {
    return null;
  }

  try {
    let totalBytes: number | null = null;
    if (db.objectStoreNames.contains(SIZE_META_STORE)) {
      const tx = db.transaction(SIZE_META_STORE, "readonly");
      totalBytes = await readStoredBytesValue(tx.objectStore(SIZE_META_STORE));
    }

    if (totalBytes === null) {
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        return null;
      }

      const scanTx = db.transaction(STORE_NAME, "readonly");
      totalBytes = await computeCacheStoredBytes(scanTx.objectStore(STORE_NAME));
      await transactionToPromise(scanTx);
    }

    return totalBytes;
  } finally {
    db.close();
  }
}

export interface LocalCacheStoreTypeEntryBytes {
  /** LocalCacheStore entry id (the part after `<type>\\0`). */
  id: string;
  bytes: number;
}

/**
 * Lists approximate payload bytes for every LocalCacheStore entry of `type`.
 *
 * Keys are stored as `<type>\\0<id>`; this helper scans that prefix with an
 * IDB key range. Returns `null` only when the database does not exist.
 */
export async function readLocalCacheStoreEntriesForType(
  idbName: string,
  type: string
): Promise<LocalCacheStoreTypeEntryBytes[] | null> {
  const db = await openExistingIndexedDb(idbName);
  if (!db) {
    return null;
  }

  try {
    if (!db.objectStoreNames.contains(STORE_NAME)) {
      return [];
    }

    const prefix = `${type}\0`;
    const range = IDBKeyRange.bound(prefix, `${prefix}\uffff`);
    const tx = db.transaction(STORE_NAME, "readonly");
    const store = tx.objectStore(STORE_NAME);
    const entries: LocalCacheStoreTypeEntryBytes[] = [];

    await new Promise<void>((resolve, reject) => {
      const request = store.openCursor(range);
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) {
          resolve();
          return;
        }
        const key = String(cursor.primaryKey);
        entries.push({
          id: key.slice(prefix.length),
          bytes: getPayloadBytes(cursor.value as ArrayBuffer | Uint8Array),
        });
        cursor.continue();
      };
      request.onerror = () => reject(request.error);
    });

    await transactionToPromise(tx);
    return entries;
  } finally {
    db.close();
  }
}

/**
 * Sums approximate payload bytes for all LocalCacheStore entries of `type`.
 * Returns `null` only when the database does not exist.
 */
export async function readLocalCacheStoreBytesForType(
  idbName: string,
  type: string
): Promise<number | null> {
  const entries = await readLocalCacheStoreEntriesForType(idbName, type);
  if (!entries) {
    return null;
  }
  return entries.reduce((sum, entry) => sum + entry.bytes, 0);
}
