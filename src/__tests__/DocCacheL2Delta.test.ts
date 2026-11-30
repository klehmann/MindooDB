/**
 * Incremental L2 flushes (doc cache header v3): a large document that changed
 * a little is persisted as a delta record (`Automerge.saveSince`) instead of a
 * full `Automerge.save`, and read back as base + deltas.
 *
 * Covers: many changes → reload gives the same heads and content (eager
 * restore and lazy L2 reads), compaction into a new base, a delta written
 * after the last metadata checkpoint (crash), an unreadable delta, deltas of
 * an older base, small documents (always full), and v2 records.
 */
import * as Automerge from "@automerge/automerge";
import { randomBytes } from "node:crypto";

import { BaseMindooTenantFactory } from "../core/BaseMindooTenantFactory";
import { InMemoryContentAddressedStore } from "../core/appendonlystores/InMemoryContentAddressedStore";
import { CacheManager } from "../core/cache/CacheManager";
import { InMemoryLocalCacheStore } from "../core/cache/LocalCacheStore";
import {
  ContentAddressedStoreFactory,
  CreateStoreResult,
  MindooDB,
  MindooDoc,
  MindooTenant,
  OpenStoreOptions,
  StoreKind,
} from "../core/types";
import { NodeCryptoAdapter } from "../node/crypto/NodeCryptoAdapter";

class PersistentInMemoryStoreFactory implements ContentAddressedStoreFactory {
  private stores = new Map<string, CreateStoreResult>();
  createStore(dbId: string, options?: OpenStoreOptions): CreateStoreResult {
    let result = this.stores.get(dbId);
    if (!result) {
      result = {
        docStore: new InMemoryContentAddressedStore(dbId, StoreKind.docs, undefined, options),
        attachmentStore: new InMemoryContentAddressedStore(dbId, StoreKind.attachments, undefined, options),
      };
      this.stores.set(dbId, result);
    }
    return result;
  }
}

/** ~400 kB of text that barely compresses, so the document passes the delta threshold. */
function bulkyText(): string {
  return randomBytes(300_000).toString("base64");
}

describe("BaseMindooDB incremental L2 flushes", () => {
  const crypto = new NodeCryptoAdapter();
  let rawStore: InMemoryLocalCacheStore;
  let tenant: MindooTenant;

  beforeEach(async () => {
    rawStore = new InMemoryLocalCacheStore();
    const factory = new BaseMindooTenantFactory(new PersistentInMemoryStoreFactory(), crypto, undefined, rawStore);
    const result = await factory.createTenant({
      tenantId: "l2-delta-tenant",
      adminName: "CN=admin/O=test",
      adminPassword: "adminpw",
      userName: "CN=user/O=test",
      userPassword: "userpw",
    });
    tenant = result.tenant;
    replaceCacheManager();
  }, 30000);

  afterEach(async () => {
    await (tenant as any).disposeCacheManager?.();
  });

  /** A cache manager that never flushes on its own; the old one is stopped without flushing. */
  function replaceCacheManager(): CacheManager {
    const t = tenant as any;
    const old = t.cacheManager as any;
    if (old.timer) clearTimeout(old.timer);
    old.timer = null;
    old.disposed = true;
    t.cacheManager = new CacheManager(old.getStore(), { flushIntervalMs: 3_600_000 });
    return t.cacheManager;
  }

  function cm(): CacheManager {
    return (tenant as any).cacheManager as CacheManager;
  }

  /** Drop the open databases; the cache store and the document stores stay. */
  function restart(): void {
    replaceCacheManager();
    (tenant as any).databaseCache.clear();
  }

  function internalDoc(db: MindooDB, docId: string) {
    return (db as any).docCache.get(docId).doc as Automerge.Doc<any>;
  }

  async function keys(type: string): Promise<string[]> {
    return (await rawStore.list(type)).sort();
  }

  async function createBigDoc(db: MindooDB): Promise<string> {
    const doc = await db.createDocument();
    await db.changeDoc(doc, (d: MindooDoc) => {
      const data = d.getData() as any;
      data.body = new Automerge.ImmutableString(bulkyText());
      data.counter = 0;
      data.items = [];
    });
    return doc.getId();
  }

  async function edit(db: MindooDB, docId: string, i: number): Promise<void> {
    const doc = await db.getDocument(docId);
    await db.changeDoc(doc, (d: MindooDoc) => {
      const data = d.getData() as any;
      data.counter = i;
      data.items.push(`item-${i}`);
    });
  }

  it("writes deltas for a large document and reads them back identically", async () => {
    const db = await tenant.openDB("deltas");
    const docId = await createBigDoc(db);
    await cm().flush();
    const baseKeys = await keys("doc");
    const baseBytes = await rawStore.get("doc", baseKeys.find((k) => k.endsWith(`/${docId}`))!);

    for (let i = 1; i <= 10; i++) {
      await edit(db, docId, i);
      await cm().flush();
    }

    // One base record, unchanged, plus ten small deltas.
    const baseKey = (await keys("doc")).find((k) => k.endsWith(`/${docId}`))!;
    expect(await rawStore.get("doc", baseKey)).toEqual(baseBytes);
    const deltaKeys = (await keys("docdelta")).filter((k) => k.startsWith(`${baseKey}#`));
    expect(deltaKeys).toHaveLength(10);
    for (const key of deltaKeys) {
      expect((await rawStore.get("docdelta", key))!.byteLength).toBeLessThan(2000);
    }

    const heads = Automerge.getHeads(internalDoc(db, docId));
    const json = Automerge.toJS(internalDoc(db, docId));

    // Eager restore (default) and lazy L2 reads both see the latest state,
    // straight from L2 (no entry from the store applied).
    for (const restoreToL2 of [false, true]) {
      restart();
      const db2 = await tenant.openDB("deltas", { documentCacheConfig: { restoreToL2 } });
      (db2 as any).docCache.delete(docId);
      const heavy = jest.spyOn(db2 as any, "applyNewEntriesToCachedDocument");
      const reloaded = await db2.getDocument(docId);
      expect(heavy).not.toHaveBeenCalled();
      expect(reloaded.getData().counter).toBe(10);
      expect(Automerge.getHeads(internalDoc(db2, docId))).toEqual(heads);
      expect(Automerge.toJS(internalDoc(db2, docId))).toEqual(json);
      heavy.mockRestore();
    }

    // Read once with deltas, the chain is compacted on the next flush (so it
    // is not read slowly again), and later changes start a new chain.
    restart();
    const db3 = await tenant.openDB("deltas");
    await db3.getDocument(docId);
    await cm().flush();
    expect(await rawStore.get("doc", baseKey)).not.toEqual(baseBytes);
    expect((await keys("docdelta")).filter((k) => k.startsWith(`${baseKey}#`))).toHaveLength(0);
    await edit(db3, docId, 11);
    await cm().flush();
    expect((await keys("docdelta")).filter((k) => k.startsWith(`${baseKey}#`))).toEqual([`${baseKey}#1`]);
    restart();
    const db4 = await tenant.openDB("deltas");
    expect((await db4.getDocument(docId)).getData().counter).toBe(11);
  }, 120000);

  it("compacts a long chain into a new base and drops the old deltas", async () => {
    const db = await tenant.openDB("compact");
    const docId = await createBigDoc(db);
    await cm().flush();
    const baseKey = (await keys("doc")).find((k) => k.endsWith(`/${docId}`))!;
    const firstBase = await rawStore.get("doc", baseKey);

    // 32 deltas fit; the 33rd flush writes a full record instead.
    for (let i = 1; i <= 33; i++) {
      await edit(db, docId, i);
      await cm().flush();
    }
    expect(await rawStore.get("doc", baseKey)).not.toEqual(firstBase);
    expect((await keys("docdelta")).filter((k) => k.startsWith(`${baseKey}#`))).toHaveLength(0);
    expect((db as any).l2DeltaCounts.has(docId)).toBe(false);

    await edit(db, docId, 34);
    await cm().flush();
    expect((await keys("docdelta")).filter((k) => k.startsWith(`${baseKey}#`))).toEqual([`${baseKey}#1`]);

    const heads = Automerge.getHeads(internalDoc(db, docId));
    restart();
    const db2 = await tenant.openDB("compact");
    const reloaded = await db2.getDocument(docId);
    expect(reloaded.getData().counter).toBe(34);
    expect(Automerge.getHeads(internalDoc(db2, docId))).toEqual(heads);
  }, 180000);

  it("ignores a delta written after the last checkpoint (crash) and catches up from the store", async () => {
    const db = await tenant.openDB("crash");
    const docId = await createBigDoc(db);
    await cm().flush();
    await edit(db, docId, 1);
    await cm().flush();
    const metaKey = (await keys("db-meta")).find((k) => k.endsWith("crash"))!;
    const checkpointBefore = await rawStore.get("db-meta", metaKey);

    await edit(db, docId, 2);
    await cm().flush();
    const heads = Automerge.getHeads(internalDoc(db, docId));
    // The process died after the delta, before the checkpoint was written.
    await rawStore.put("db-meta", metaKey, checkpointBefore!);

    restart();
    const db2 = await tenant.openDB("crash");
    (db2 as any).docCache.delete(docId);
    const reloaded = await db2.getDocument(docId);
    expect(reloaded.getData().counter).toBe(2);
    expect(Automerge.getHeads(internalDoc(db2, docId))).toEqual(heads);
  }, 60000);

  it("stops at an unreadable delta and loads the rest from the store", async () => {
    const db = await tenant.openDB("torn");
    const docId = await createBigDoc(db);
    await cm().flush();
    for (let i = 1; i <= 3; i++) {
      await edit(db, docId, i);
      await cm().flush();
    }
    const baseKey = (await keys("doc")).find((k) => k.endsWith(`/${docId}`))!;
    const heads = Automerge.getHeads(internalDoc(db, docId));
    // A torn write: the second delta lost its tail.
    const torn = (await rawStore.get("docdelta", `${baseKey}#2`))!;
    await rawStore.put("docdelta", `${baseKey}#2`, torn.slice(0, Math.floor(torn.byteLength / 2)));

    for (const restoreToL2 of [false, true]) {
      restart();
      const db2 = await tenant.openDB("torn", { documentCacheConfig: { restoreToL2 } });
      (db2 as any).docCache.delete(docId);
      const reloaded = await db2.getDocument(docId);
      expect(reloaded.getData().counter).toBe(3);
      expect(reloaded.getData().items).toEqual(["item-1", "item-2", "item-3"]);
      expect(Automerge.getHeads(internalDoc(db2, docId))).toEqual(heads);
    }
  }, 60000);

  it("ignores deltas of an older base (crash during compaction)", async () => {
    const db = await tenant.openDB("oldgen");
    const docId = await createBigDoc(db);
    await cm().flush();
    for (let i = 1; i <= 3; i++) {
      await edit(db, docId, i);
      await cm().flush();
    }
    const baseKey = (await keys("doc")).find((k) => k.endsWith(`/${docId}`))!;
    const metaKey = (await keys("db-meta")).find((k) => k.endsWith("oldgen"))!;
    const oldDeltas = await Promise.all([1, 2, 3].map((n) => rawStore.get("docdelta", `${baseKey}#${n}`)));
    const oldCheckpoint = await rawStore.get("db-meta", metaKey);

    // Force a full record (as compaction does), then pretend the old deltas
    // and the old checkpoint (listing three deltas) survived a crash.
    (db as any).l2Chains.get(docId).count = 32;
    await edit(db, docId, 4);
    await cm().flush();
    const heads = Automerge.getHeads(internalDoc(db, docId));
    for (let n = 1; n <= 3; n++) await rawStore.put("docdelta", `${baseKey}#${n}`, oldDeltas[n - 1]!);
    await rawStore.put("db-meta", metaKey, oldCheckpoint!);

    restart();
    const db2 = await tenant.openDB("oldgen");
    (db2 as any).docCache.delete(docId);
    const reloaded = await db2.getDocument(docId);
    expect(reloaded.getData().counter).toBe(4);
    expect(Automerge.getHeads(internalDoc(db2, docId))).toEqual(heads);
  }, 60000);

  it("drops deltas the checkpoint does not list (older MindooDB wrote the checkpoint)", async () => {
    const db = await tenant.openDB("unlisted");
    const docId = await createBigDoc(db);
    await cm().flush();
    for (let i = 1; i <= 3; i++) {
      await edit(db, docId, i);
      await cm().flush();
    }
    const baseKey = (await keys("doc")).find((k) => k.endsWith(`/${docId}`))!;
    expect((await keys("docdelta")).filter((k) => k.startsWith(`${baseKey}#`))).toHaveLength(3);
    const heads = Automerge.getHeads(internalDoc(db, docId));

    // A version without deltas rewrote the checkpoint: no l2DeltaCounts.
    const store = cm().getStore();
    const metaKey = (await store.list("db-meta")).find((k) => k.endsWith("unlisted"))!;
    const checkpoint = JSON.parse(new TextDecoder().decode((await store.get("db-meta", metaKey))!));
    expect(checkpoint.l2DeltaCounts[docId]).toBe(3);
    delete checkpoint.l2DeltaCounts;
    await store.put("db-meta", metaKey, new TextEncoder().encode(JSON.stringify(checkpoint)));

    restart();
    const db2 = await tenant.openDB("unlisted");
    expect((await keys("docdelta")).filter((k) => k.startsWith(`${baseKey}#`))).toHaveLength(0);
    (db2 as any).docCache.delete(docId);
    const reloaded = await db2.getDocument(docId);
    expect(reloaded.getData().counter).toBe(3);
    expect(Automerge.getHeads(internalDoc(db2, docId))).toEqual(heads);
  }, 60000);

  it("keeps writing small documents in full", async () => {
    const db = await tenant.openDB("small");
    const doc = await db.createDocument();
    for (let i = 1; i <= 3; i++) {
      await db.changeDoc(await db.getDocument(doc.getId()), (d: MindooDoc) => {
        (d.getData() as any).counter = i;
      });
      await cm().flush();
    }
    expect(await keys("docdelta")).toEqual([]);
    restart();
    const db2 = await tenant.openDB("small");
    expect((await db2.getDocument(doc.getId())).getData().counter).toBe(3);
  }, 60000);

  it("still reads v2 records", async () => {
    const db = await tenant.openDB("v2");
    const docId = await createBigDoc(db);
    await cm().flush();
    const store = cm().getStore();
    const baseKey = (await store.list("doc")).find((k) => k.endsWith(`/${docId}`))!;
    const value = (await store.get("doc", baseKey))!;
    const view = new DataView(value.buffer, value.byteOffset, value.byteLength);
    const headerLen = view.getUint32(0, false);
    const header = JSON.parse(new TextDecoder().decode(value.slice(4, 4 + headerLen)));
    expect(header.version).toBe(3);
    // Rewrite as the v2 writer did: no kind, no gen.
    delete header.kind;
    delete header.gen;
    header.version = 2;
    const headerBytes = new TextEncoder().encode(JSON.stringify(header));
    const v2 = new Uint8Array(4 + headerBytes.length + value.length - 4 - headerLen);
    new DataView(v2.buffer).setUint32(0, headerBytes.length, false);
    v2.set(headerBytes, 4);
    v2.set(value.slice(4 + headerLen), 4 + headerBytes.length);
    await store.put("doc", baseKey, v2);

    restart();
    const db2 = await tenant.openDB("v2");
    (db2 as any).docCache.delete(docId);
    const heavy = jest.spyOn(db2 as any, "applyNewEntriesToCachedDocument");
    const reloaded = await db2.getDocument(docId);
    expect(heavy).not.toHaveBeenCalled();
    expect(reloaded.getData().counter).toBe(0);
    heavy.mockRestore();

    // The next flush starts a v3 chain with a full record.
    await edit(db2, docId, 1);
    await cm().flush();
    expect(await keys("docdelta")).toEqual([]);
    const rewritten = (await store.get("doc", baseKey))!;
    const len = new DataView(rewritten.buffer, rewritten.byteOffset).getUint32(0, false);
    expect(JSON.parse(new TextDecoder().decode(rewritten.slice(4, 4 + len))).version).toBe(3);
  }, 60000);
});
