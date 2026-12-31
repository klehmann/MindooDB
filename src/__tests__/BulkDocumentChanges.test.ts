import { BaseMindooTenantFactory } from "../core/BaseMindooTenantFactory";
import { InMemoryContentAddressedStoreFactory } from "../appendonlystores/InMemoryContentAddressedStoreFactory";
import { InMemoryLocalCacheStore } from "../core/cache/LocalCacheStore";
import { BulkChangeError } from "../core/errors";
import { MindooDB, MindooTenant } from "../core/types";
import { NodeCryptoAdapter } from "../node/crypto/NodeCryptoAdapter";

/**
 * `changeDocs()` and `applyDocumentUpdates()`: the same result as one
 * `changeDoc()` / `applyDocumentUpdate()` per document, with one store write
 * per part.
 */
describe("bulk document changes", () => {
  let tenant: MindooTenant;
  let db: MindooDB;
  let userName: string;

  beforeEach(async () => {
    const factory = new BaseMindooTenantFactory(
      new InMemoryContentAddressedStoreFactory(),
      new NodeCryptoAdapter(),
      undefined,
      new InMemoryLocalCacheStore(),
    );
    userName = "CN=user/O=test";
    const result = await factory.createTenant({
      tenantId: "bulkchanges",
      adminName: "CN=admin/O=test",
      adminPassword: "adminpw",
      userName,
      userPassword: "userpw",
    });
    tenant = result.tenant;
    db = await tenant.openDB("bulk", { documentCacheConfig: { maxEntries: 8 } });
  }, 30000);

  afterEach(async () => {
    await (tenant as any).disposeCacheManager?.();
  });

  const create = async (count: number) =>
    (await db.createDocuments(Array.from({ length: count }, (_, n) => ({ initialValues: { n } })))).map((d) => d.getId());

  /** Every document as the store alone gives it, without any cache. */
  const stored = async (ids: string[]) => {
    const internal = db as any;
    internal.docCache.clear();
    internal.dirtyDocIds.clear();
    await internal.cacheManager.getStore().clear();
    return Promise.all(ids.map(async (id) => (await db.getDocument(id)).getData() as Record<string, unknown>));
  };

  /** Records every store write made during `run`. */
  const writes = async (run: () => Promise<unknown>) => {
    const internal = db as any;
    const put = internal.putLocalEntries;
    const sizes: number[] = [];
    internal.putLocalEntries = function (entries: unknown[]) {
      sizes.push(entries.length);
      return put.call(this, entries);
    };
    try {
      await run();
    } finally {
      internal.putLocalEntries = put;
    }
    return sizes;
  };

  it("changes more documents than the cache holds, one write per part", async () => {
    const ids = await create(25);
    let result;
    const sizes = await writes(async () => {
      result = await db.changeDocs(ids, (doc, index) => { doc.getData().square = index * index; }, { batchSize: 10 });
    });
    expect(sizes).toEqual([10, 10, 5]);
    expect(result).toEqual({ changed: ids, skipped: [] });
    for (const [n, id] of ids.entries()) expect((await db.getDocument(id)).getData()).toMatchObject({ n, square: n * n });
    (await stored(ids)).forEach((data, n) => expect(data).toMatchObject({ n, square: n * n }));
  }, 30000);

  it("ends a part when its changes get large", async () => {
    const ids = await create(12);
    const text = "x".repeat(10);
    const noise = () => Array.from({ length: 90_000 }, () => Math.random().toString(36).slice(2, 12)).join(text);
    const sizes = await writes(() => db.changeDocs(ids, (doc) => { doc.getData().big = noise(); }));
    expect(sizes.length).toBeGreaterThan(1);
    expect(sizes.reduce((sum, size) => sum + size, 0)).toBe(12);
  }, 60000);

  it("leaves the same history as single changes", async () => {
    const [single, bulk] = await create(2);
    const attribution = { kind: "agent" as const, via: "Test" };
    await db.changeDoc(await db.getDocument(single), (d) => { d.getData().a = 1; }, { attribution });
    await db.changeDocs([bulk], (d) => { d.getData().a = 1; }, { attribution });
    const historyOf = async (id: string) => {
      const list: unknown[] = [];
      for await (const step of db.iterateDocumentHistory(id)) {
        list.push([Object.keys(step).sort(), (step.doc?.getData() as any)?.a, (step as any).attribution, (step as any).changeCreatedByPublicKey]);
      }
      return list;
    };
    const history = await historyOf(bulk);
    expect(history).toEqual(await historyOf(single));
    expect(JSON.stringify(history)).toContain('"via":"Test"');
  }, 30000);

  it("skips missing and deleted documents", async () => {
    const ids = await create(3);
    await db.deleteDocument(ids[1]);
    const missing = "00000000000000000000beef";
    const result = await db.changeDocs([...ids, missing], (d) => { d.getData().done = true; });
    expect(result).toEqual({ changed: [ids[0], ids[2]], skipped: [ids[1], missing] });
  }, 30000);

  it("applies repeated ids in the given order", async () => {
    const [id, other] = await create(2);
    const result = await db.changeDocs([id, other, id, id], (d, index) => {
      d.getData().trail = `${d.getData().trail ?? ""}${index}`;
    });
    expect(result.changed).toEqual([id, other]);
    const [data] = await stored([id]);
    expect(data.trail).toBe("023");
  }, 30000);

  it("writes nothing when a callback of the first part throws", async () => {
    const ids = await create(20);
    const sizes = await writes(async () => {
      await expect(db.changeDocs(ids, (d, index) => {
        d.getData().touched = true;
        if (index === 13) throw new Error("no");
      })).rejects.toThrow(/^no$/);
    });
    expect(sizes).toEqual([]);
    for (const id of ids) expect((await db.getDocument(id)).getData().touched).toBeUndefined();
    for (const id of ids) await db.changeDoc(await db.getDocument(id), (d) => { d.getData().later = true; });
    for (const data of await stored(ids)) {
      expect(data.touched).toBeUndefined();
      expect(data.later).toBe(true);
    }
  }, 30000);

  it("names what is already changed when a later part fails", async () => {
    const ids = await create(9);
    const error = await db.changeDocs(ids, (d, index) => {
      d.getData().touched = true;
      if (index === 7) throw new Error("no");
    }, { batchSize: 3 }).then(() => null, (e) => e);
    expect(error).toBeInstanceOf(BulkChangeError);
    expect((error as BulkChangeError).changed).toEqual(ids.slice(0, 6));
    expect(((error as BulkChangeError).cause as Error).message).toBe("no");
    const data = await stored(ids);
    expect(data.map((d) => d.touched === true)).toEqual(ids.map((_, n) => n < 6));
  }, 30000);

  it("keeps a change made while the part was prepared, cached or evicted", async () => {
    const ids = await create(3);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered = 0;
    const running = db.changeDocs(ids, async (d) => {
      entered++;
      await gate;
      d.getData().bulk = true;
    });
    while (entered < 3) await new Promise((resolve) => setTimeout(resolve, 5));
    for (const id of ids.slice(0, 2)) await db.changeDoc(await db.getDocument(id), (d) => { d.getData().single = true; });
    await (db as any).cacheManager.flush();
    (db as any).docCache.delete(ids[1]);
    await db.deleteDocument(ids[2]);
    release();
    expect(await running).toEqual({ changed: ids.slice(0, 2), skipped: [ids[2]] });
    for (const id of ids.slice(0, 2)) expect((await db.getDocument(id)).getData()).toMatchObject({ bulk: true, single: true });
    for (const data of await stored(ids.slice(0, 2))) expect(data).toMatchObject({ bulk: true, single: true });
    await expect(db.getDocument(ids[2])).rejects.toThrow();
  }, 30000);

  it("sends one change event per part and reaches the changefeed", async () => {
    const ids = await create(20);
    await new Promise((resolve) => setTimeout(resolve, 20));
    let cursor: any = null;
    for await (const { cursor: at } of db.iterateChangesSince(cursor)) cursor = at;
    const events: any[] = [];
    const stop = db.addChangeListener!((event) => events.push(event));
    await db.changeDocs(ids, (d) => { d.getData().x = 1; });
    await new Promise((resolve) => setTimeout(resolve, 50));
    stop();
    expect(events).toHaveLength(1);
    expect(events[0].origin).toBe("local");
    const seen: string[] = [];
    for await (const { doc } of db.iterateChangesSince(cursor)) seen.push(doc.getId());
    expect(seen.sort()).toEqual([...ids].sort());
  }, 30000);

  it("changes sealed documents", async () => {
    const docs = await db.createDocuments(Array.from({ length: 12 }, (_, n) => ({ recipients: [], initialValues: { n } })) as any);
    const ids = docs.map((d) => d.getId());
    await db.changeDocs(ids, (d) => { d.getData().private = true; });
    for (const id of ids) {
      const doc = await db.getDocument(id);
      expect(doc.isSealed()).toBe(true);
      expect(doc.getData().private).toBe(true);
      const metas = await (db as any).scanAllMetadata((db as any).store, { docId: id });
      expect(new Set(metas.map((meta: any) => meta.decryptionKeyId)).size).toBe(1);
    }
  }, 30000);

  it("removes attachments uploaded by a part that fails", async () => {
    const ids = await create(2);
    const uploaded: string[] = [];
    await expect(db.changeDocs(ids, async (d, index) => {
      if (index === 0) {
        uploaded.push((await d.addAttachment(new Uint8Array(100), "a.bin", "application/octet-stream")).attachmentId);
      } else {
        while (uploaded.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
        await new Promise((resolve) => setTimeout(resolve, 30));
        throw new Error("no");
      }
    })).rejects.toThrow("no");
    const doc = await db.getDocument(ids[0]);
    expect(doc.getAttachments()).toEqual([]);
    await db.changeDocs([ids[0]], async (d) => { await d.addAttachment(new Uint8Array([1, 2, 3]), "b.bin", "application/octet-stream"); });
    const [ref] = (await db.getDocument(ids[0])).getAttachments();
    expect([...(await (await db.getDocument(ids[0])).getAttachment(ref.attachmentId))]).toEqual([1, 2, 3]);
  }, 30000);

  it("writes a snapshot when the history has grown", async () => {
    const small = await tenant.openDB("bulksnap", { snapshotConfig: { minChanges: 3, cooldownMs: 0 } } as any);
    const ids = (await small.createDocuments([{ initialValues: { n: 0 } }, { initialValues: { n: 1 } }])).map((d) => d.getId());
    for (let i = 0; i < 6; i++) await small.changeDocs(ids, (d) => { d.getData().i = i; });
    for (const id of ids) {
      const metas = await (small as any).scanAllMetadata((small as any).store, { docId: id });
      expect(metas.some((meta: any) => meta.entryType === "doc_snapshot")).toBe(true);
    }
  }, 30000);

  it("applies document updates like applyDocumentUpdate", async () => {
    const [a, b, gone] = await create(3);
    await db.deleteDocument(gone);
    const heads = (await db.getDocument(b)).getHeads();
    await db.changeDoc(await db.getDocument(b), (d) => { d.getData().title = "later"; });
    const sizes = await writes(async () => {
      const result = await db.applyDocumentUpdates([
        { docId: a, update: { set: { title: "A" }, unset: ["n"] } },
        { docId: gone, update: { set: { title: "x" } } },
        { docId: b, update: { json: { baseHeads: heads, set: [{ path: ["m"], value: { deep: 1 } }] } as any } },
      ]);
      expect(result).toEqual({ changed: [a, b], skipped: [gone] });
    });
    expect(sizes).toEqual([2]);
    const [dataA, dataB] = await stored([a, b]);
    expect(dataA.title).toBe("A");
    expect(dataA.n).toBeUndefined();
    expect(dataB).toMatchObject({ title: "later", m: { deep: 1 } });
  }, 30000);

  it("undeletes many documents, one write and one event per part", async () => {
    const ids = await create(300);
    const [alive, purged] = [ids[0], ids[1]];
    await db.deleteDocuments(ids.slice(1));
    await db.purgeDocumentHistory(purged);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const events: any[] = [];
    const stop = db.addChangeListener!((event) => events.push(event));
    let result: any;
    const sizes = await writes(async () => {
      result = await db.undeleteDocuments([...ids, ids[5], "missing"], { batchSize: 200, attribution: { kind: "agent", via: "test" } as any });
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    stop();
    expect(events.length).toBeLessThanOrEqual(2);
    expect(result.changed).toEqual(ids.slice(2));
    expect(result.skipped).toEqual([alive, purged, "missing"]);
    expect(sizes).toEqual([198, 100]);
    const back = await stored(ids.slice(2));
    expect(back.map((d) => d.n)).toEqual(ids.slice(2).map((_, k) => k + 2));
    expect((await db.getAllDocumentIds()).length).toBe(299);
    // They can be deleted and changed again.
    expect((await db.changeDocs(ids.slice(2, 5), (d) => { d.getData().n = -1; })).changed).toHaveLength(3);
    await db.deleteDocuments(ids.slice(2, 5));
    expect((await db.undeleteDocuments(ids.slice(2, 5))).changed).toEqual(ids.slice(2, 5));
    expect((await stored(ids.slice(2, 5))).map((d) => d.n)).toEqual([-1, -1, -1]);
  }, 60000);

  it("undelete leaves everything deleted when its write fails", async () => {
    const ids = await create(6);
    await db.deleteDocuments(ids);
    const internal = db as any;
    const put = internal.putLocalEntries;
    internal.putLocalEntries = () => Promise.reject(new Error("disk full"));
    await expect(db.undeleteDocuments(ids)).rejects.toThrow("disk full");
    internal.putLocalEntries = put;
    expect(await db.getAllDocumentIds()).toEqual([]);
    expect((await db.undeleteDocuments(ids)).changed).toEqual(ids);
    expect(await db.getAllDocumentIds()).toHaveLength(6);
  }, 30000);
});
