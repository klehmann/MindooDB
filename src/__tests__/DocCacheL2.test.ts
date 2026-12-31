/**
 * Phase 1 (L1/L2 doc cache split) integration tests.
 *
 * Validates the four behavioral guarantees of the L2 read path:
 *
 *  1. Fresh L2 hit (changeSeq matches) returns the persisted doc
 *     without going through full materialization.
 *  2. Stale L2 hit (changeSeq < current) applies only the missing
 *     deltas and returns an updated doc.
 *  3. L2 miss / legacy v1 record falls through to full materialization.
 *  4. Flush-before-evict: dirty docs that get evicted from L1 are
 *     persisted to L2 first, so they survive across restarts even
 *     when the in-memory cache pressure caused them to be dropped
 *     before the periodic CacheManager flush.
 */

import { BaseMindooTenantFactory } from "../core/BaseMindooTenantFactory";
import { InMemoryContentAddressedStore } from "../core/appendonlystores/InMemoryContentAddressedStore";
import { InMemoryLocalCacheStore } from "../core/cache/LocalCacheStore";
import { CacheManager } from "../core/cache/CacheManager";
import {
  MindooTenant,
  MindooDoc,
  ContentAddressedStoreFactory,
  CreateStoreResult,
  OpenStoreOptions,
  PrivateUserId,
  StoreKind,
} from "../core/types";
import { NodeCryptoAdapter } from "../node/crypto/NodeCryptoAdapter";

/**
 * Store factory that re-uses a single underlying store per dbId across
 * re-opens, simulating a persistent backing store.
 */
class PersistentInMemoryStoreFactory implements ContentAddressedStoreFactory {
  private stores = new Map<string, InMemoryContentAddressedStore>();
  private attachmentStores = new Map<string, InMemoryContentAddressedStore>();

  createStore(dbId: string, options?: OpenStoreOptions): CreateStoreResult {
    let docStore = this.stores.get(dbId);
    if (!docStore) {
      docStore = new InMemoryContentAddressedStore(dbId, StoreKind.docs, undefined, options);
      this.stores.set(dbId, docStore);
    }
    let attachmentStore = this.attachmentStores.get(dbId);
    if (!attachmentStore) {
      attachmentStore = new InMemoryContentAddressedStore(
        dbId,
        StoreKind.attachments,
        undefined,
        options,
      );
      this.attachmentStores.set(dbId, attachmentStore);
    }
    return { docStore, attachmentStore };
  }
}

describe("BaseMindooDB L1/L2 document cache", () => {
  const crypto = new NodeCryptoAdapter();
  const tenantId = "test-l2-tenant";
  const adminPassword = "adminpw";
  const userPassword = "userpw";

  let cacheStore: InMemoryLocalCacheStore;
  let factory: BaseMindooTenantFactory;
  let tenant: MindooTenant;
  // Held only to keep references typed; the test setup pattern matches
  // DBCache.test.ts where these are stored for parity.
  let _adminUser: PrivateUserId;
  let _appUser: PrivateUserId;

  beforeEach(async () => {
    cacheStore = new InMemoryLocalCacheStore();
    factory = new BaseMindooTenantFactory(
      new PersistentInMemoryStoreFactory(),
      crypto,
      undefined,
      cacheStore,
    );

    const result = await factory.createTenant({
      tenantId,
      adminName: "CN=admin/O=test",
      adminPassword,
      userName: "CN=user/O=test",
      userPassword,
    });
    tenant = result.tenant;
    _adminUser = result.adminUser;
    _appUser = result.appUser;

    // Replace the default 5s-interval CacheManager with a 60s one so
    // tests don't race against the auto-flush. Tests trigger flushes
    // explicitly when needed.
    await switchToManualFlushManager();
  }, 30000);

  afterEach(async () => {
    await (tenant as any).disposeCacheManager?.();
  });

  /**
   * Replace the tenant's CacheManager with one that effectively never
   * auto-flushes. Tests opt in to flushes via `cacheManager.flush()`.
   */
  async function switchToManualFlushManager(): Promise<void> {
    const t = tenant as any;
    if (t.cacheManager) {
      const oldManager = t.cacheManager as CacheManager;
      // Stop the timer without flushing pending state - we want to start
      // each test from a known clean slate.
      const internalManager = oldManager as any;
      if (internalManager.timer) {
        clearTimeout(internalManager.timer);
        internalManager.timer = null;
      }
      internalManager.disposed = true;
      const store = oldManager.getStore();
      t.cacheManager = new CacheManager(store, { flushIntervalMs: 60000 });
    }
  }

  /**
   * Drop the in-memory database (and L1 doc cache) without disposing
   * the cache manager. The L2 cache store and underlying append-only
   * stores survive, simulating a process restart with whatever state
   * was previously persisted to the cache store.
   */
  function simulateRestartWithoutFlush(): void {
    const t = tenant as any;
    if (t.cacheManager) {
      const oldManager = t.cacheManager as any;
      if (oldManager.timer) {
        clearTimeout(oldManager.timer);
        oldManager.timer = null;
      }
      oldManager.disposed = true;
      const store = oldManager.getStore();
      t.cacheManager = new CacheManager(store, { flushIntervalMs: 60000 });
    }
    t.databaseCache.clear();
  }

  /**
   * Read the in-memory L1 doc cache size of a freshly-opened DB.
   * Used to assert eviction behavior.
   */
  function getL1Size(db: any): number {
    return db.docCache.size as number;
  }

  /**
   * Spy on the heavy crypto path to detect when full materialization
   * runs. `applyNewEntriesToCachedDocument` is the helper invoked by
   * both the stale-L2 read path and `syncStoreChanges`. We assert call
   * counts to verify which path each test exercises.
   */
  function spyOnHeavyMaterialization(db: any): jest.SpyInstance {
    return jest.spyOn(db, "applyNewEntriesToCachedDocument");
  }

  // ---------------------------------------------------------------------------
  // Test 1: Fresh L2 hit
  // ---------------------------------------------------------------------------

  it("returns a fresh L2 hit without re-materializing the doc", async () => {
    const db = await tenant.openDB("freshhit", { documentCacheConfig: { maxEntries: 4 } });
    const doc = await db.createDocument();
    const docId = doc.getId();
    await db.changeDoc(doc, (d: MindooDoc) => {
      d.getData().title = "Hello L2";
    });

    const cm = (tenant as any).cacheManager as CacheManager;
    await cm.flush();

    simulateRestartWithoutFlush();

    const db2 = await tenant.openDB("freshhit", { documentCacheConfig: { maxEntries: 4 } });
    const heavySpy = spyOnHeavyMaterialization(db2);

    const reloaded = await db2.getDocument(docId);
    expect(reloaded.getData().title).toBe("Hello L2");

    // Fresh L2 hit must NOT invoke the incremental delta path.
    expect(heavySpy).not.toHaveBeenCalled();

    // The doc must now live in L1 again.
    expect((db2 as any).docCache.has(docId)).toBe(true);

    heavySpy.mockRestore();
  }, 30000);

  // ---------------------------------------------------------------------------
  // Test 2: Stale L2 hit - applies only deltas
  // ---------------------------------------------------------------------------

  it("applies only the missing deltas on a stale L2 hit", async () => {
    const db = await tenant.openDB("stalehit", { documentCacheConfig: { maxEntries: 4 } });
    const doc = await db.createDocument();
    const docId = doc.getId();
    await db.changeDoc(doc, (d: MindooDoc) => {
      d.getData().title = "v1";
      d.getData().counter = 1;
    });

    // Persist v1 to L2 only - the next change will update L1 + index +
    // store but leave L2 intentionally stale.
    const cm = (tenant as any).cacheManager as CacheManager;
    await cm.flush();

    await db.changeDoc(doc, (d: MindooDoc) => {
      d.getData().title = "v2";
      d.getData().counter = 2;
    });

    // Re-flush so L2 has a v1 record AND the in-memory index reflects v2
    // after the restart pulls from the store. Without this re-flush of
    // db-meta, the restart would only see the v1 changeSeq and wouldn't
    // mark the doc as stale.
    //
    // Why we still want a stale L2 record: we manually downgrade L2 to
    // its v1-flush state below so the changeSeq sentinel is older than
    // the live index.
    const docKey = (await cm.getStore().list("doc")).find((id) => id.endsWith(`/${docId}`));
    expect(docKey).toBeTruthy();
    const v1Bytes = await cm.getStore().get("doc", docKey!);
    expect(v1Bytes).toBeTruthy();
    await cm.flush();

    simulateRestartWithoutFlush();

    // Re-write the L2 record back to its v1 contents so it carries the
    // older `changeSeq` sentinel even though the metadata checkpoint
    // (db-meta) and underlying store reflect v2.
    await cm.getStore().put("doc", docKey!, v1Bytes!);

    const db2 = await tenant.openDB("stalehit", { documentCacheConfig: { maxEntries: 4 } });

    // The DB initialization may have already touched the doc via
    // restoreFromCache + syncStoreChanges. Force an L1 miss so the next
    // getDocument has to consult L2.
    (db2 as any).docCache.delete(docId);
    (db2 as any).dirtyDocIds.delete(docId);

    const heavySpy = spyOnHeavyMaterialization(db2);

    const reloaded = await db2.getDocument(docId);
    expect(reloaded.getData().title).toBe("v2");
    expect(reloaded.getData().counter).toBe(2);

    // Stale L2 path SHOULD use the incremental helper exactly once.
    expect(heavySpy).toHaveBeenCalledTimes(1);

    // The doc must be cached in L1 with the up-to-date state and
    // marked dirty so the next flush re-anchors L2.
    expect((db2 as any).docCache.has(docId)).toBe(true);
    expect((db2 as any).dirtyDocIds.has(docId)).toBe(true);

    heavySpy.mockRestore();
  }, 30000);

  // ---------------------------------------------------------------------------
  // Test 3: L2 miss falls through to full materialization
  // ---------------------------------------------------------------------------

  it("falls through to full materialization when there is no L2 record", async () => {
    const db = await tenant.openDB("l2miss", { documentCacheConfig: { maxEntries: 4 } });
    const doc = await db.createDocument();
    const docId = doc.getId();
    await db.changeDoc(doc, (d: MindooDoc) => {
      d.getData().title = "no L2";
    });

    // Note: we deliberately do NOT flush - so no L2 record exists.
    simulateRestartWithoutFlush();

    const db2 = await tenant.openDB("l2miss", { documentCacheConfig: { maxEntries: 4 } });

    // Spy on the L2 read path itself to confirm it returned null.
    const tryL2Spy = jest.spyOn(db2 as any, "tryLoadFromL2");

    const reloaded = await db2.getDocument(docId);
    expect(reloaded.getData().title).toBe("no L2");

    expect(tryL2Spy).toHaveBeenCalled();
    const allReturnedNull = tryL2Spy.mock.results.every(
      (result) =>
        result.type === "return" &&
        (result.value as Promise<unknown>) instanceof Promise,
    );
    // The spy wrapper returns a Promise; assert the unwrapped value.
    const resolvedValues = await Promise.all(
      tryL2Spy.mock.results.map((result) => result.value as Promise<unknown>),
    );
    expect(resolvedValues.every((value) => value === null)).toBe(true);
    expect(allReturnedNull).toBe(true);

    tryL2Spy.mockRestore();
  }, 30000);

  // ---------------------------------------------------------------------------
  // Test 4: Flush-before-evict survival across maxEntries pressure
  // ---------------------------------------------------------------------------

  it("flushes dirty docs through L2 when L1 has to evict", async () => {
    // Tight L1 budget: only 3 docs in memory. We will create 8 dirty
    // docs without ever calling flush manually, so the only way the
    // 5+ evicted ones can survive a restart is via flush-before-evict.
    const db = await tenant.openDB("evictpressure", {
      documentCacheConfig: { maxEntries: 3 },
    });

    const docIds: string[] = [];
    for (let i = 0; i < 8; i++) {
      const d = await db.createDocument();
      const id = d.getId();
      docIds.push(id);
      await db.changeDoc(d, (doc: MindooDoc) => {
        doc.getData().idx = i;
        doc.getData().payload = `value-${i}`;
      });
    }

    // L1 must have shrunk back to <= 3 (eviction kicked in).
    expect(getL1Size(db)).toBeLessThanOrEqual(3);

    // We deliberately do NOT call `cacheManager.flush()` here. The only
    // mechanism that can keep evicted docs alive is flush-before-evict.
    // After restart we should still see all 8 docs.
    simulateRestartWithoutFlush();

    const db2 = await tenant.openDB("evictpressure", {
      documentCacheConfig: { maxEntries: 3 },
    });

    for (let i = 0; i < docIds.length; i++) {
      const reloaded = await db2.getDocument(docIds[i]);
      expect(reloaded.getData().idx).toBe(i);
      expect(reloaded.getData().payload).toBe(`value-${i}`);
    }
  }, 60000);

  it("persists each evicted doc once while loads run concurrently", async () => {
    const db = await tenant.openDB("evictconcurrent", {
      documentCacheConfig: { maxEntries: 4 },
    });
    const created = await db.createDocuments(
      Array.from({ length: 60 }, (_, i) => ({ initialValues: { idx: i, payload: `value-${i}` } })),
    );
    await (tenant as any).cacheManager.flush();
    simulateRestartWithoutFlush();

    const puts = new Map<string, number>();
    const store = (tenant as any).cacheManager.getStore();
    const originalPut = store.put.bind(store);
    store.put = async (type: string, id: string, value: Uint8Array) => {
      if (type === "doc") puts.set(id, (puts.get(id) ?? 0) + 1);
      return originalPut(type, id, value);
    };
    try {
      const db2 = await tenant.openDB("evictconcurrent", {
        documentCacheConfig: { maxEntries: 4 },
      });
      // Loads documents in parallel windows, like a summary/index build.
      const loaded = await Promise.all(created.map((doc) => db2.getDocument(doc.getId())));
      expect(loaded.map((doc) => doc.getData().idx)).toEqual(created.map((_, i) => i));
      expect(getL1Size(db2)).toBeLessThanOrEqual(4);
      expect(puts.size).toBeGreaterThan(0);
      expect(Math.max(...puts.values())).toBe(1);
    } finally {
      store.put = originalPut;
    }
  }, 60000);

  it("keeps documents of a scan iteration out of L2 (persistLoadedDocuments: false)", async () => {
    const db = await tenant.openDB("scanpass", { documentCacheConfig: { maxEntries: 4 } });
    const created = await db.createDocuments(
      Array.from({ length: 30 }, (_, i) => ({ initialValues: { idx: i } })),
    );
    await (tenant as any).cacheManager.flush();
    simulateRestartWithoutFlush();

    const docPuts: string[] = [];
    const store = (tenant as any).cacheManager.getStore();
    const originalPut = store.put.bind(store);
    store.put = async (type: string, id: string, value: Uint8Array) => {
      if (type === "doc") docPuts.push(id);
      return originalPut(type, id, value);
    };
    try {
      const db2 = await tenant.openDB("scanpass", { documentCacheConfig: { maxEntries: 4 } });
      const seen: number[] = [];
      for await (const { doc } of db2.iterateChangesSince(null, { persistLoadedDocuments: false })) {
        seen.push(doc.getData().idx as number);
      }
      expect(seen.sort((a, b) => a - b)).toEqual(created.map((_, i) => i));
      await (tenant as any).cacheManager.flush();
      expect(docPuts).toEqual([]);

      // Regular reads still persist what they materialize.
      for await (const _ of db2.iterateChangesSince(null)) {
        // drain
      }
      await (tenant as any).cacheManager.flush();
      expect(docPuts.length).toBeGreaterThan(0);
    } finally {
      store.put = originalPut;
    }
  }, 60000);

  it("still persists a document a regular read shares with a running scan load", async () => {
    const db = await tenant.openDB("scanshare", { documentCacheConfig: { maxEntries: 8 } });
    const [doc] = await db.createDocuments([{ initialValues: { idx: 1 } }]);
    await (tenant as any).cacheManager.flush();
    simulateRestartWithoutFlush();
    const db2 = (await tenant.openDB("scanshare", { documentCacheConfig: { maxEntries: 8 } })) as any;

    const scan = db2.loadDocumentInternal(doc.getId(), false);
    const regular = db2.loadDocumentInternal(doc.getId());
    const [a, b] = await Promise.all([scan, regular]);
    expect(a).toBe(b);
    expect(db2.dirtyDocIds.has(doc.getId())).toBe(true);
  }, 60000);

  it("persists a scanned document once the app reads it regularly", async () => {
    const db = await tenant.openDB("scanthenread", { documentCacheConfig: { maxEntries: 8 } });
    const [doc] = await db.createDocuments([{ initialValues: { idx: 1 } }]);
    await (tenant as any).cacheManager.flush();
    simulateRestartWithoutFlush();
    const db2 = (await tenant.openDB("scanthenread", { documentCacheConfig: { maxEntries: 8 } })) as any;

    for await (const _ of db2.iterateChangesSince(null, { persistLoadedDocuments: false })) {
      // scan
    }
    expect(db2.dirtyDocIds.has(doc.getId())).toBe(false);
    await db2.getDocument(doc.getId()); // L1 hit
    expect(db2.dirtyDocIds.has(doc.getId())).toBe(true);
  }, 60000);

  // ---------------------------------------------------------------------------
  // Test 5a: restoreToL2 leaves L1 empty at startup (Phase 3)
  // ---------------------------------------------------------------------------

  it("with restoreToL2=true leaves L1 empty and uses getMany", async () => {
    const db = await tenant.openDB("restoretol2", {
      documentCacheConfig: { maxEntries: 4 },
    });
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const d = await db.createDocument();
      ids.push(d.getId());
      await db.changeDoc(d, (doc: MindooDoc) => {
        doc.getData().idx = i;
      });
    }

    const cm = (tenant as any).cacheManager as CacheManager;
    await cm.flush();

    simulateRestartWithoutFlush();

    // Spy on getMany to confirm Phase 3 batched read path is used.
    const innerStore = cm.getStore();
    const getManySpy = jest.spyOn(innerStore, "getMany");

    const db2 = await tenant.openDB("restoretol2", {
      documentCacheConfig: { maxEntries: 4, restoreToL2: true },
    });

    // L1 must be empty after restore - even though L2 has records.
    expect((db2 as any).docCache.size).toBe(0);

    // restoreToL2 mode skips bulk reads since the docs aren't loaded
    // eagerly. So getMany should NOT have been called from
    // restoreFromCache during init.
    const restoreCalls = getManySpy.mock.calls.filter(
      ([type]) => type === "doc",
    );
    expect(restoreCalls.length).toBe(0);

    // Sanity-check that lazy reads still work via tryLoadFromL2.
    const reloaded = await db2.getDocument(ids[2]);
    expect(reloaded.getData().idx).toBe(2);
    expect((db2 as any).docCache.has(ids[2])).toBe(true);

    getManySpy.mockRestore();
  }, 30000);

  // ---------------------------------------------------------------------------
  // Test 5b: default restore uses batched getMany
  // ---------------------------------------------------------------------------

  it("eager restore uses batched getMany on the cache store", async () => {
    const db = await tenant.openDB("eagerbatch", {
      documentCacheConfig: { maxEntries: 16 },
    });
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const d = await db.createDocument();
      ids.push(d.getId());
      await db.changeDoc(d, (doc: MindooDoc) => {
        doc.getData().idx = i;
      });
    }

    const cm = (tenant as any).cacheManager as CacheManager;
    await cm.flush();

    simulateRestartWithoutFlush();

    const innerStore = cm.getStore();
    const getManySpy = jest.spyOn(innerStore, "getMany");

    const db2 = await tenant.openDB("eagerbatch", {
      documentCacheConfig: { maxEntries: 16 },
    });

    const docCalls = getManySpy.mock.calls.filter(([type]) => type === "doc");
    expect(docCalls.length).toBeGreaterThan(0);

    // L1 must contain the restored docs.
    expect((db2 as any).docCache.size).toBeGreaterThanOrEqual(ids.length);

    getManySpy.mockRestore();
  }, 30000);

  // ---------------------------------------------------------------------------
  // Test 5c: restoreBatchSize chunks the eager restore into multiple
  // getMany calls of the configured size. Bounds the transient
  // encrypted+decrypted memory peak during decryption.
  // ---------------------------------------------------------------------------

  it("eager restore honours documentCacheConfig.restoreBatchSize", async () => {
    const totalDocs = 7;
    const batchSize = 3;

    const db = await tenant.openDB("restoreBatchSize", {
      documentCacheConfig: { maxEntries: 32 },
    });
    for (let i = 0; i < totalDocs; i++) {
      const d = await db.createDocument();
      await db.changeDoc(d, (doc: MindooDoc) => {
        doc.getData().idx = i;
      });
    }

    const cm = (tenant as any).cacheManager as CacheManager;
    await cm.flush();

    simulateRestartWithoutFlush();

    const innerStore = cm.getStore();
    const getManySpy = jest.spyOn(innerStore, "getMany");

    const db2 = await tenant.openDB("restoreBatchSize", {
      documentCacheConfig: { maxEntries: 32, restoreBatchSize: batchSize },
    });

    const docCalls = getManySpy.mock.calls.filter(([type]) => type === "doc");
    expect(docCalls.length).toBe(Math.ceil(totalDocs / batchSize));
    for (const [, ids] of docCalls) {
      expect((ids as string[]).length).toBeLessThanOrEqual(batchSize);
    }

    expect((db2 as any).docCache.size).toBeGreaterThanOrEqual(totalDocs);

    getManySpy.mockRestore();
  }, 30000);

  // ---------------------------------------------------------------------------
  // Test 6: v1 (legacy) records are skipped on restore
  // ---------------------------------------------------------------------------

  it("skips legacy v1 doc cache records on restore", async () => {
    const db = await tenant.openDB("v1skip", { documentCacheConfig: { maxEntries: 4 } });
    const doc = await db.createDocument();
    const docId = doc.getId();
    await db.changeDoc(doc, (d: MindooDoc) => {
      d.getData().title = "with v2";
    });

    // Flush so we have a v2 record.
    const cm = (tenant as any).cacheManager as CacheManager;
    await cm.flush();

    // Forcibly downgrade the persisted doc to a v1 record by stripping
    // the version + freshness sentinels. Read the encrypted bytes,
    // decrypt+decode header, rewrite without `version`, re-encrypt+put.
    const encryptedStore = cm.getStore();
    const docKeys = await encryptedStore.list("doc");
    expect(docKeys.length).toBeGreaterThan(0);

    for (const key of docKeys) {
      const encryptedBytes = await encryptedStore.get("doc", key);
      if (!encryptedBytes) continue;

      const view = new DataView(
        encryptedBytes.buffer,
        encryptedBytes.byteOffset,
        encryptedBytes.byteLength,
      );
      const headerLen = view.getUint32(0, false);
      const headerBytes = encryptedBytes.slice(4, 4 + headerLen);
      const amBinary = encryptedBytes.slice(4 + headerLen);
      const header = JSON.parse(new TextDecoder().decode(headerBytes));

      const v1Header = JSON.stringify({
        id: header.id,
        createdAt: header.createdAt,
        lastModified: header.lastModified,
        decryptionKeyId: header.decryptionKeyId,
        isDeleted: header.isDeleted,
      });
      const v1HeaderBytes = new TextEncoder().encode(v1Header);

      const v1Value = new Uint8Array(4 + v1HeaderBytes.length + amBinary.length);
      const v1View = new DataView(v1Value.buffer);
      v1View.setUint32(0, v1HeaderBytes.length, false);
      v1Value.set(v1HeaderBytes, 4);
      v1Value.set(amBinary, 4 + v1HeaderBytes.length);

      await encryptedStore.put("doc", key, v1Value);
    }

    simulateRestartWithoutFlush();

    const db2 = await tenant.openDB("v1skip", { documentCacheConfig: { maxEntries: 4 } });

    // L1 must be empty after restore (the v1 record was skipped).
    expect((db2 as any).docCache.has(docId)).toBe(false);

    // Subsequent getDocument must still succeed by re-materializing
    // from the underlying store.
    const reloaded = await db2.getDocument(docId);
    expect(reloaded.getData().title).toBe("with v2");
  }, 30000);

  /** Count cache-store reads of doc records (single and batched). */
  function spyOnDocReads(): { gets: number; batches: number; batchedKeys: number; restore: () => void } {
    const store = (tenant as any).cacheManager.getStore();
    const get = store.get.bind(store);
    const getMany = store.getMany.bind(store);
    const stats = { gets: 0, batches: 0, batchedKeys: 0, restore: () => {} };
    store.get = async (type: string, id: string) => {
      if (type === "doc") stats.gets++;
      return get(type, id);
    };
    store.getMany = async (type: string, ids: string[]) => {
      if (type === "doc") {
        stats.batches++;
        stats.batchedKeys += ids.length;
      }
      return getMany(type, ids);
    };
    stats.restore = () => {
      store.get = get;
      store.getMany = getMany;
    };
    return stats;
  }

  async function createAndRestart(dbId: string, count: number): Promise<string[]> {
    const db = await tenant.openDB(dbId, { documentCacheConfig: { maxEntries: 64 } });
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      const doc = await db.createDocument();
      await db.changeDoc(doc, (d: MindooDoc) => {
        d.getData().idx = i;
      });
      ids.push(doc.getId());
    }
    await (tenant as any).cacheManager.flush();
    simulateRestartWithoutFlush();
    return ids;
  }

  it("skips L2 reads on a cold cache (no records known)", async () => {
    await createAndRestart("coldl2", 20);
    await (tenant as any).cacheManager.getStore().clear();
    const reads = spyOnDocReads();
    try {
      const db2 = await tenant.openDB("coldl2", { documentCacheConfig: { maxEntries: 64 } });
      let count = 0;
      for await (const _ of db2.iterateChangesSince(null)) count++;
      expect(count).toBe(20);
      expect(reads.gets).toBe(0);
      expect(reads.batches).toBe(0);
    } finally {
      reads.restore();
    }
  }, 60000);

  it("reads the L2 records of a prefetch window in one batch", async () => {
    const ids = await createAndRestart("batchl2", 20);
    const reads = spyOnDocReads();
    try {
      // No eager restore: reads go through the regular L2 path.
      const db2 = await tenant.openDB("batchl2", { documentCacheConfig: { maxEntries: 64, restoreLimit: 0 } });
      const heavySpy = spyOnHeavyMaterialization(db2);
      const seen: string[] = [];
      for await (const { doc } of db2.iterateChangesSince(null)) seen.push(doc.getId());
      expect(seen.sort()).toEqual([...ids].sort());
      expect(reads.gets).toBe(0);
      expect(reads.batches).toBeGreaterThan(0);
      expect(reads.batches).toBeLessThan(ids.length);
      expect(reads.batchedKeys).toBe(ids.length);
      // Fresh L2 hits: no replay.
      expect(heavySpy).not.toHaveBeenCalled();
      heavySpy.mockRestore();
    } finally {
      reads.restore();
    }
  }, 60000);

  it("still finds L2 records of an older checkpoint that does not track them", async () => {
    const ids = await createAndRestart("legacyl2", 10);
    const store = (tenant as any).cacheManager.getStore();
    const metaKeys = await store.list("db-meta");
    for (const key of metaKeys) {
      const checkpoint = JSON.parse(new TextDecoder().decode(await store.get("db-meta", key)));
      delete checkpoint.l2Tracked;
      delete checkpoint.l2RecordChangeSeqs;
      await store.put("db-meta", key, new TextEncoder().encode(JSON.stringify(checkpoint)));
    }
    const reads = spyOnDocReads();
    try {
      // No eager restore: reads go through the regular L2 path.
      const db2 = await tenant.openDB("legacyl2", { documentCacheConfig: { maxEntries: 64, restoreLimit: 0 } });
      const heavySpy = spyOnHeavyMaterialization(db2);
      for (const id of ids) {
        expect((await db2.getDocument(id)).getId()).toBe(id);
      }
      expect(reads.gets).toBe(ids.length);
      expect(heavySpy).not.toHaveBeenCalled();
      heavySpy.mockRestore();
    } finally {
      reads.restore();
    }
  }, 60000);

  describe("bulk deletes of more documents than L1 holds", () => {
    const openSmall = () => tenant.openDB("bulkdeletel2", { documentCacheConfig: { maxEntries: 4 } });

    async function createAll(db: Awaited<ReturnType<typeof openSmall>>, count: number) {
      const docs = await db.createDocuments(Array.from({ length: count }, (_, n) => ({ initialValues: { n } })));
      return docs.map((doc) => doc.getId());
    }

    it("leaves no document alive and brings every one back", async () => {
      const db = await openSmall();
      const ids = await createAll(db, 20);
      await db.deleteDocuments(ids);
      for (const id of ids) await expect(db.getDocument(id)).rejects.toThrow();
      for (const id of ids) await db.undeleteDocument(id);
      expect((await db.getAllDocumentIds()).sort()).toEqual([...ids].sort());
      for (const [n, id] of ids.entries()) expect((await db.getDocument(id)).getData().n).toBe(n);
    }, 30000);

    it("keeps nothing of a batch that was not written", async () => {
      const db = await openSmall();
      const ids = await createAll(db, 20);
      const internal = db as any;
      const put = internal.putLocalEntries;
      internal.putLocalEntries = async () => { throw new Error("disk full"); };
      await expect(db.deleteDocuments(ids)).rejects.toThrow("disk full");
      internal.putLocalEntries = put;
      for (const id of ids) {
        const doc = await db.getDocument(id);
        await db.changeDoc(doc, (d) => { d.getData().after = true; });
      }
      // Rebuilt from the store alone, every document has the later change.
      await internal.flushToCache(new InMemoryLocalCacheStore());
      internal.docCache.clear();
      await cacheStore.clear();
      internal.l2RecordChangeSeqs.clear();
      for (const id of ids) expect((await db.getDocument(id)).getData().after).toBe(true);
    }, 30000);

    it("heals a record that has the delete change but says alive", async () => {
      const db = await openSmall();
      const [id] = await createAll(db, 1);
      const internal = db as any;
      await db.deleteDocument(id);
      const cached = internal.docCache.get(id);
      cached.isDeleted = false;
      await internal.flushDirtyDocToCache((tenant as any).cacheManager.getStore(), internal.getCachePrefix(), id, cached);
      internal.docCache.delete(id);
      internal.dirtyDocIds.delete(id);
      internal.index.get(id).changeSeq += 1;
      await expect(db.getDocument(id)).rejects.toThrow();
      await db.undeleteDocument(id);
      expect((await db.getDocument(id)).getData().n).toBe(0);
    }, 30000);
  });

  it("undeletes many documents after a restart", async () => {
    const db = await tenant.openDB("bulkundelete", { documentCacheConfig: { maxEntries: 4 } });
    const ids: string[] = [];
    for (let i = 0; i < 140; i++) {
      const doc = await db.createDocument();
      ids.push(doc.getId());
      if (i % 20 === 0) {
        await db.changeDoc(doc, (d: MindooDoc) => {
          d.getData().n = i;
        });
      }
    }
    await db.deleteDocuments(ids);
    await ((tenant as any).cacheManager as CacheManager).flush();
    simulateRestartWithoutFlush();

    const db2 = await tenant.openDB("bulkundelete", { documentCacheConfig: { maxEntries: 4 } });
    expect(await db2.getAllDocumentIds()).toHaveLength(0);
    const result = await db2.undeleteDocuments(ids);
    expect(result.skipped).toEqual([]);
    expect((await db2.getAllDocumentIds()).sort()).toEqual([...ids].sort());
    expect((await db2.getDocument(ids[120])).getData().n).toBe(120);
  }, 60000);
});
