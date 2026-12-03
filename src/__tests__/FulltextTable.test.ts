/**
 * Full-text index in SQLite FTS5 (FulltextTable + TableSearchEngine): the
 * same documents match as with the in-memory MiniSearch engine, and the
 * index survives a restart without indexing the documents again.
 */

import { DatabaseSync } from "node:sqlite";

import { BaseMindooTenantFactory } from "../core/BaseMindooTenantFactory";
import { InMemoryContentAddressedStore } from "../core/appendonlystores/InMemoryContentAddressedStore";
import { InMemoryLocalCacheStore, type LocalCacheStore } from "../core/cache/LocalCacheStore";
import { CacheManager } from "../core/cache/CacheManager";
import { SqliteFulltextTable, type FulltextTable, type FulltextTableWrite } from "../core/cache/FulltextTable";
import {
  MindooTenant,
  ContentAddressedStoreFactory,
  CreateStoreResult,
  OpenStoreOptions,
  StoreKind,
} from "../core/types";
import { NodeCryptoAdapter } from "../node/crypto/NodeCryptoAdapter";
import { createNodeSqliteExecutor } from "../node/appendonlystores/sqlite/NodeSqliteStore";
import { MiniSearchAdapter } from "../core/indexing/fulltext/SearchEngineAdapter";
import { TableSearchEngine } from "../core/indexing/fulltext/TableSearchEngine";
import type { FulltextSearchOptions } from "../core/indexing/fulltext/types";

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
      attachmentStore = new InMemoryContentAddressedStore(dbId, StoreKind.attachments, undefined, options);
      this.attachmentStores.set(dbId, attachmentStore);
    }
    return { docStore, attachmentStore };
  }
}

const DOCS: Array<[string, Record<string, string>]> = [
  ["d1", { subject: "Quarterly report draft", body: "Revenue grew in the north region. Müller signs off." }],
  ["d2", { subject: "Lunch on Friday", body: "Pizza or sushi? The report can wait." }],
  ["d3", { subject: "Straße und Brücke", body: "Die Brücke über die Straße wird gesperrt." }],
  ["d4", { subject: "東京の会議", body: "会議は明日です。Report attached." }],
  ["d5", { subject: "C++ build fails", body: "The build of c++ module fails on ARM." }],
  ["d6", { subject: "RE: Quarterly report", body: "Approved. MÜLLER" }],
  ["d7", { title: "Only a title field", body: "nothing about reports here" }],
];

const QUERIES: Array<[string, FulltextSearchOptions | undefined]> = [
  ["report", undefined],
  ["report", { prefix: false }],
  ["quarterly report", undefined],
  ["quarterly report", { combineWith: "OR" }],
  ["rep", undefined],
  ["müller", undefined],
  ["MÜLLER", undefined],
  ["mueller", undefined],
  ["brücke straße", undefined],
  ["会議", undefined],
  ["report", { fields: ["subject"] }],
  ["report", { fields: ["body"] }],
  ["report", { fields: ["title", "unknown"] }],
  ["report", { fields: ["unknown"] }],
  ["build arm", undefined],
  ["pizza report", { fields: ["body"] }],
  ["   ", undefined],
  ["title", undefined],
];

describe("full-text engine on SQLite FTS5", () => {
  it("matches the same documents as the in-memory engine", async () => {
    const memory = new MiniSearchAdapter("und");
    const engine = new TableSearchEngine("und");
    const table = new SqliteFulltextTable(createNodeSqliteExecutor(new DatabaseSync(":memory:")));
    for (const [docId, fields] of DOCS) {
      memory.add(docId, fields);
      engine.add(docId, fields);
    }
    // Replace and remove, as the changefeed does.
    memory.add("d2", { subject: "Lunch on Saturday", body: "Pizza. The report can wait." });
    engine.add("d2", { subject: "Lunch on Saturday", body: "Pizza. The report can wait." });
    memory.remove("d7");
    engine.remove("d7");
    const taken = engine.takePending();
    await table.write("idx", { metaJson: "{}", ...taken });
    expect(await table.count("idx")).toBe(6);

    for (const [query, options] of QUERIES) {
      const expected = memory.search(query, options).map((hit) => hit.docId).sort();
      const actual = (await engine.searchAsync(table, "idx", query, options)).map((hit) => hit.docId).sort();
      expect({ query, options, hits: actual }).toEqual({ query, options, hits: expected });
    }
    // Best match first, limit applied.
    const limited = await engine.searchAsync(table, "idx", "report", { limit: 2 });
    expect(limited).toHaveLength(2);
    expect(limited[0].score).toBeGreaterThanOrEqual(limited[1].score);
  });

  it("restores the field ids and keeps searching by field after a restart", async () => {
    const db = new DatabaseSync(":memory:");
    const table = new SqliteFulltextTable(createNodeSqliteExecutor(db));
    const engine = new TableSearchEngine("und");
    for (const [docId, fields] of DOCS) engine.add(docId, fields);
    await table.write("idx", { metaJson: "{\"x\":1}", ...engine.takePending() });

    const reopened = new SqliteFulltextTable(createNodeSqliteExecutor(db));
    const stored = await reopened.readMeta("idx");
    expect(stored?.metaJson).toBe("{\"x\":1}");
    const restored = new TableSearchEngine("und");
    restored.restore(stored!.fields, await reopened.count("idx"));
    expect(restored.getDocumentCount()).toBe(7);
    expect((await restored.searchAsync(reopened, "idx", "report", { fields: ["title"] })).map((h) => h.docId)).toEqual([]);
    expect((await restored.searchAsync(reopened, "idx", "title", { fields: ["body"] })).map((h) => h.docId)).toEqual([]);
    expect((await restored.searchAsync(reopened, "idx", "field", { fields: ["title"] })).map((h) => h.docId)).toEqual(["d7"]);
    // A new field after the restart gets the next id.
    restored.add("d8", { summary: "fresh field" });
    await reopened.write("idx", { metaJson: "{}", ...restored.takePending() });
    expect((await reopened.readMeta("idx"))!.fields).toEqual([...stored!.fields, "summary"]);
    expect((await restored.searchAsync(reopened, "idx", "fresh", { fields: ["summary"] })).map((h) => h.docId)).toEqual(["d8"]);
    expect((await restored.searchAsync(reopened, "idx", "fresh", { fields: ["body"] }))).toEqual([]);
  });
});

/** Counts writes, so a test can tell whether documents were indexed again. */
class CountingFulltextTable implements FulltextTable {
  writes: FulltextTableWrite[] = [];
  constructor(private readonly inner: FulltextTable) {}
  readMeta(key: string) {
    return this.inner.readMeta(key);
  }
  async write(key: string, change: FulltextTableWrite) {
    this.writes.push(change);
    await this.inner.write(key, change);
  }
  search(key: string, match: string, limit?: number) {
    return this.inner.search(key, match, limit);
  }
  count(key: string) {
    return this.inner.count(key);
  }
  clear(key: string) {
    return this.inner.clear(key);
  }
  clearAll() {
    return this.inner.clearAll();
  }
}

describe("full-text index of a database in SQLite FTS5", () => {
  const crypto = new NodeCryptoAdapter();
  let plainStore: InMemoryLocalCacheStore;
  let table: CountingFulltextTable;
  let tenant: MindooTenant;

  beforeEach(async () => {
    plainStore = new InMemoryLocalCacheStore();
    table = new CountingFulltextTable(new SqliteFulltextTable(createNodeSqliteExecutor(new DatabaseSync(":memory:"))));
    const cacheStore: LocalCacheStore & { getFulltextTable(): FulltextTable | null } = {
      get: (type, id) => plainStore.get(type, id),
      getMany: (type, ids) => plainStore.getMany(type, ids),
      put: (type, id, value) => plainStore.put(type, id, value),
      delete: (type, id) => plainStore.delete(type, id),
      list: (type) => plainStore.list(type),
      clear: () => plainStore.clear(),
      getFulltextTable: () => table,
    };
    const factory = new BaseMindooTenantFactory(new PersistentInMemoryStoreFactory(), crypto, undefined, cacheStore);
    tenant = (
      await factory.createTenant({
        tenantId: "fts-tenant",
        adminName: "CN=admin/O=test",
        adminPassword: "adminpw",
        userName: "CN=user/O=test",
        userPassword: "userpw",
      })
    ).tenant;
    replaceCacheManager();
  }, 30000);

  afterEach(async () => {
    await (tenant as any).disposeCacheManager?.();
  });

  function replaceCacheManager(): void {
    const t = tenant as any;
    const old = t.cacheManager as any;
    if (old.timer) {
      clearTimeout(old.timer);
      old.timer = null;
    }
    old.disposed = true;
    t.cacheManager = new CacheManager(old.getStore(), { flushIntervalMs: 60000 });
  }

  async function flush(): Promise<void> {
    await ((tenant as any).cacheManager as CacheManager).flush();
  }

  it("indexes, searches, follows changes and restores without indexing again", async () => {
    const db = await tenant.openDB("mail");
    const index = (db as any).getFullTextIndex({ enabled: true });
    await db.createDocuments(DOCS.map(([id, fields]) => ({ id, initialValues: fields })));
    expect((await index.search("report")).hits.map((h: { docId: string }) => h.docId).sort()).toEqual(["d1", "d2", "d4", "d6", "d7"]);
    // No serialized engine in the cache store.
    await flush();
    expect(await plainStore.list("fulltext")).toEqual([]);

    await db.changeDoc(await db.getDocument("d2"), (d) => {
      d.getData().body = "Pizza only.";
    });
    await db.deleteDocument("d6");
    expect((await index.search("report")).hits.map((h: { docId: string }) => h.docId).sort()).toEqual(["d1", "d4", "d7"]);
    // A text clause in db.query() searches the table too.
    const queried = await db.query!({ text: { query: "brücke" } });
    expect(queried.rows.map((row) => row.docId)).toEqual(["d3"]);
    await flush();

    replaceCacheManager();
    (tenant as any).databaseCache.clear();
    const writesBefore = table.writes.length;
    const reopened = await tenant.openDB("mail");
    const index2 = (reopened as any).getFullTextIndex({ enabled: true });
    expect((await index2.search("report")).hits.map((h: { docId: string }) => h.docId).sort()).toEqual(["d1", "d4", "d7"]);
    expect(index2.getSize()).toBe(6);
    // Restored from the table: no document was indexed again.
    const upserted = table.writes.slice(writesBefore).reduce((n, w) => n + w.upserts.length, 0);
    expect(upserted).toBe(0);
  }, 60000);

  it("indexes everything again after a configuration change", async () => {
    const db = await tenant.openDB("mail");
    const index = (db as any).getFullTextIndex({ enabled: true });
    await db.createDocuments(DOCS.map(([id, fields]) => ({ id, initialValues: fields })));
    expect((await index.search("pizza")).hits.map((h: { docId: string }) => h.docId)).toEqual(["d2"]);
    index.setConfig({ enabled: true, include: ["subject"] });
    expect((await index.search("pizza")).hits).toEqual([]);
    expect((await index.search("lunch")).hits.map((h: { docId: string }) => h.docId)).toEqual(["d2"]);
    expect(table.writes.some((w) => w.clearAll)).toBe(true);
  }, 60000);
});
