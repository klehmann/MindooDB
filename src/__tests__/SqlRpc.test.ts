/**
 * SQL over RPC: MindooDB's SQLite tables run unchanged through
 * RpcSqliteExecutor against a SqlRpcServer, with few round trips per
 * transaction and blobs over the binary channel.
 */

import { encodeVector } from "../core/indexing/fulltext/VectorIndex";
import { DatabaseSync } from "node:sqlite";

import {
  RpcSqliteExecutor,
  SqlRpcServer,
  isSqlRpcRequest,
  type SqlRpcClientTransport,
  type SqlRpcRequest,
} from "../core/appendonlystores/rpc/SqlRpc";
import { createNodeSqliteExecutor } from "../node/appendonlystores/sqlite/NodeSqliteStore";
import { SqliteDocStateTable, type DocStateRow } from "../core/cache/DocStateTable";
import { SqliteSummaryTable } from "../core/cache/SummaryTable";
import { SqliteFulltextTable } from "../core/cache/FulltextTable";
import { SqliteLocalCacheStore } from "../core/cache/SqliteLocalCacheStore";
import type { SqliteExecutor } from "../core/appendonlystores/sqlite/SqliteDriver";
import { createSqliteCacheStore } from "../core/cache/createSqliteCacheStore";
import { BaseMindooTenantFactory } from "../core/BaseMindooTenantFactory";
import { BaseMindooDB } from "../core/BaseMindooDB";
import { InMemoryContentAddressedStore } from "../core/appendonlystores/InMemoryContentAddressedStore";
import { CacheManager } from "../core/cache/CacheManager";
import { StoreKind, type ContentAddressedStoreFactory, type CreateStoreResult, type OpenStoreOptions } from "../core/types";
import { NodeCryptoAdapter } from "../node/crypto/NodeCryptoAdapter";
import { createViewLanguage } from "../core/expressions";
import { setSummarySqlMinEntries } from "../core/query/executeQuery";
import { ColumnSorting, VirtualViewColumn, VirtualViewFactory, type ViewNavigator } from "../core/indexing/virtualviews";

/** Client and server in one process, like the native bridge: JSON requests, a blob map. */
function inProcess(): {
  transport: SqlRpcClientTransport;
  calls: SqlRpcRequest[];
  openedWith: Array<{ scope: string; connection: string; key?: string }>;
} {
  const databases = new Map<string, DatabaseSync>();
  const blobs = new Map<string, Uint8Array>();
  const calls: SqlRpcRequest[] = [];
  const openedWith: Array<{ scope: string; connection: string; key?: string }> = [];
  const server = new SqlRpcServer({
    openDatabase: async (scope, connection, key) => {
      openedWith.push({ scope, connection, key });
      // Connections of a scope share one database (one file on the device).
      let db = databases.get(scope);
      if (!db) {
        db = new DatabaseSync(":memory:");
        databases.set(scope, db);
      }
      return createNodeSqliteExecutor(db);
    },
    bytes: {
      take: async (id) => {
        const bytes = blobs.get(id) ?? null;
        blobs.delete(id);
        return bytes;
      },
      offer: async (id, bytes) => {
        blobs.set(id, bytes);
      },
    },
  });
  const transport: SqlRpcClientTransport = {
    call: async (request) => {
      // Through JSON, as over the bridge.
      const sent = JSON.parse(JSON.stringify(request)) as SqlRpcRequest;
      expect(isSqlRpcRequest(sent)).toBe(true);
      calls.push(sent);
      return JSON.parse(JSON.stringify(await server.handle(sent)));
    },
    sendBytes: async (id, bytes) => {
      blobs.set(id, new Uint8Array(bytes));
    },
    receiveBytes: async (id) => {
      const bytes = blobs.get(id);
      blobs.delete(id);
      if (!bytes) throw new Error("no such blob");
      return bytes;
    },
  };
  return { transport, calls, openedWith };
}

function row(docId: string, changeSeq: number): DocStateRow {
  return {
    docId,
    changeSeq,
    lastModified: changeSeq,
    isDeleted: false,
    decryptionKeyId: "default",
    accessState: "visible",
    awaitingWitness: false,
    witnessed: false,
    l2ChangeSeq: changeSeq % 2 === 0 ? changeSeq : null,
    l2DeltaCount: 0,
  };
}

describe("SQL over RPC", () => {
  it("runs statements, reads rows and moves blobs as bytes", async () => {
    const { transport, calls, openedWith } = inProcess();
    const sql: SqliteExecutor = new RpcSqliteExecutor(transport, { scope: "tenant-a", key: "00ff" });
    await sql.exec("CREATE TABLE t (id TEXT PRIMARY KEY, n INTEGER, data BLOB, changes TEXT)");
    const blob = new Uint8Array([0, 1, 2, 255]);
    expect(await sql.run("INSERT INTO t VALUES (?, ?, ?, ?)", ["a", 1, blob, "x"])).toEqual({ changes: 1 });
    expect(await sql.get("SELECT * FROM t WHERE id = ?", ["a"])).toEqual({ id: "a", n: 1, data: blob, changes: "x" });
    expect(await sql.get("SELECT * FROM t WHERE id = ?", ["missing"])).toBeUndefined();
    expect(await sql.all("SELECT id FROM t")).toEqual([{ id: "a" }]);
    // The blob went as bytes, not as JSON.
    expect(JSON.stringify(calls)).not.toContain("255");
    expect(openedWith).toEqual([{ scope: "tenant-a", connection: "main", key: "00ff" }]);
  });

  it("lets executors of one connection take turns with their transactions", async () => {
    const { transport } = inProcess();
    const first = new RpcSqliteExecutor(transport, { scope: "s", connection: "cache" });
    const second = new RpcSqliteExecutor(transport, { scope: "s", connection: "cache" });
    await first.exec("CREATE TABLE t (who TEXT, n INTEGER)");
    // Two cache stores of one scope writing at the same time, each in its own
    // transaction with a read in the middle (one round trip per step).
    const writer = async (sql: RpcSqliteExecutor, who: string) => {
      for (let round = 0; round < 5; round++) {
        await sql.exec("BEGIN IMMEDIATE");
        try {
          await sql.run("INSERT INTO t VALUES (?, ?)", [who, round]);
          await sql.get("SELECT count(*) AS n FROM t");
          await sql.run("INSERT INTO t VALUES (?, ?)", [who, round + 100]);
          await sql.exec("COMMIT");
        } catch (error) {
          await sql.exec("ROLLBACK");
          throw error;
        }
      }
    };
    await Promise.all([writer(first, "a"), writer(second, "b"), first.get("SELECT 1 AS one")]);
    expect((await second.get("SELECT count(*) AS n FROM t"))!.n).toBe(20);
  });

  it("sends a transaction's statements together and reports a failing one at COMMIT", async () => {
    const { transport, calls } = inProcess();
    const sql = new RpcSqliteExecutor(transport, { scope: "s" });
    await sql.exec("CREATE TABLE t (id INTEGER PRIMARY KEY)");
    calls.length = 0;
    await sql.exec("BEGIN IMMEDIATE");
    for (let i = 0; i < 100; i++) await sql.run("INSERT INTO t VALUES (?)", [i]);
    await sql.exec("COMMIT");
    expect(calls).toHaveLength(1);
    expect((await sql.get("SELECT count(*) AS n FROM t"))!.n).toBe(100);

    // A duplicate key inside a transaction: COMMIT throws, ROLLBACK undoes it.
    await sql.exec("BEGIN IMMEDIATE");
    await sql.run("INSERT INTO t VALUES (?)", [1000]);
    await sql.run("INSERT INTO t VALUES (?)", [5]);
    await expect(sql.exec("COMMIT")).rejects.toThrow(/UNIQUE/);
    await sql.exec("ROLLBACK");
    expect((await sql.get("SELECT count(*) AS n FROM t"))!.n).toBe(100);
    // The connection is usable afterwards.
    await sql.exec("BEGIN IMMEDIATE");
    await sql.run("INSERT INTO t VALUES (?)", [2000]);
    await sql.exec("COMMIT");
    expect((await sql.get("SELECT count(*) AS n FROM t"))!.n).toBe(101);
  });

  it("runs the doc-state, summary, full-text and cache tables", async () => {
    const { transport, calls } = inProcess();
    const executor = (connection: string) => new RpcSqliteExecutor(transport, { scope: "tenant", connection });

    const docState = new SqliteDocStateTable(executor("doc_state"), { snapshotMinRows: 2 });
    const rows = [row("a", 1), row("b", 2), row("c", 3)];
    // Schema setup first (its round trips happen once per connection).
    await docState.readMeta("db");
    calls.length = 0;
    await docState.write("db", { metaJson: "{\"m\":1}", upserts: rows, deletes: [], replaceAll: true, snapshot: rows });
    // One write is a handful of round trips.
    expect(calls.length).toBeLessThanOrEqual(5);
    expect(await docState.readMeta("db")).toBe("{\"m\":1}");
    expect(await docState.readSnapshot("db")).toEqual(rows);

    const summary = new SqliteSummaryTable(executor("summary"), { collation: "root" });
    await summary.write("sum", {
      metaJson: "{}",
      upserts: [
        { docId: "a", fields: { folder: "Inbox", title: "Zebra" }, lastModified: 1, changeSeq: 1, decryptionKeyId: null },
        { docId: "b", fields: { folder: "Inbox", title: "apple" }, lastModified: 2, changeSeq: 2, decryptionKeyId: null },
      ],
      deletes: [],
      replaceAll: true,
      sortFields: ["folder", "title"],
      indexes: [["folder", "title"]],
    });
    expect(
      await summary.selectDocIds("sum", {
        where: "json_extract(fields, '$.\"folder\"') = ?",
        params: ["Inbox"],
        orderBy: "json_extract(sort_keys, '$.\"title\"') ASC, doc_key ASC, doc_id ASC",
      }),
    ).toEqual(["b", "a"]);
    expect(await summary.count("sum", { where: null, params: [], orderBy: null })).toBe(2);

    const fulltext = new SqliteFulltextTable(executor("fulltext"));
    await fulltext.write("ft", { metaJson: "{}", fields: ["body"], upserts: [["a", "hello 0hello"], ["b", "world"]], deletes: [], clearAll: false });
    expect((await fulltext.search("ft", '"hel"*')).map((hit) => hit.docId)).toEqual(["a"]);

    const cache = new SqliteLocalCacheStore(executor("cache"));
    const value = new Uint8Array(100_000).map((_, i) => i % 251);
    await cache.put("doc", "t/db/a", value);
    expect(await cache.get("doc", "t/db/a")).toEqual(value);
    expect(await cache.listPrefix("doc", "t/db/")).toEqual(["t/db/a"]);
  });
});

class PersistentInMemoryStoreFactory implements ContentAddressedStoreFactory {
  private stores = new Map<string, CreateStoreResult>();
  createStore(dbId: string, options?: OpenStoreOptions): CreateStoreResult {
    let pair = this.stores.get(dbId);
    if (!pair) {
      pair = {
        docStore: new InMemoryContentAddressedStore(dbId, StoreKind.docs, undefined, options),
        attachmentStore: new InMemoryContentAddressedStore(dbId, StoreKind.attachments, undefined, options),
      };
      this.stores.set(dbId, pair);
    }
    return pair;
  }
}

describe("a tenant's cache in SQLite over RPC", () => {
  afterEach(() => setSummarySqlMinEntries(2000));

  it("rebuilds a summary whose table holds only an empty start", async () => {
    // An early flush wrote the summary's meta (no cursor, no rows); the
    // tab closed before the flush after the build. The next start finds a
    // table with nothing in it and builds the summary again. (Seen in Haven
    // in the browser with 20,000 documents: the size stayed 0.)
    const { transport } = inProcess();
    const cacheStore = createSqliteCacheStore(
      (connection) => new RpcSqliteExecutor(transport, { scope: "tenant-y", connection, key: "abcd" }),
      { encryptedAtRest: true },
    );
    const factory = new BaseMindooTenantFactory(new PersistentInMemoryStoreFactory(), new NodeCryptoAdapter(), undefined, cacheStore);
    const tenant = (
      await factory.createTenant({
        tenantId: "rpc-tenant-y",
        adminName: "CN=admin/O=test",
        adminPassword: "adminpw",
        userName: "CN=user/O=test",
        userPassword: "userpw",
      })
    ).tenant as any;
    const replaceCacheManager = () => {
      const old = tenant.cacheManager;
      if (old.timer) clearTimeout(old.timer);
      old.disposed = true;
      tenant.cacheManager = new CacheManager(old.getStore(), { flushIntervalMs: 60000 });
    };
    replaceCacheManager();
    const db = await tenant.openDB("mail", { autoIndexing: false });
    const summary = db.getSummaryStore({ include: ["folder"] });
    await (summary as any).ensureRestored();
    await (summary as any).writeTable((summary as any).getTable(), false);
    await db.createDocuments(Array.from({ length: 30 }, (_, i) => ({ id: `n_${i}`, initialValues: { folder: "Inbox" } })));
    await summary.update();
    const built = summary.getSize();
    expect(built).toBeGreaterThanOrEqual(30);

    // Closed without the flush after the build.
    replaceCacheManager();
    tenant.databaseCache.clear();
    const reopened = await tenant.openDB("mail", { autoIndexing: false });
    const again = reopened.getSummaryStore({ include: ["folder"] });
    await again.update();
    expect(again.getSize()).toBe(built);
    // And it is kept this time.
    await tenant.cacheManager.flush();
    replaceCacheManager();
    tenant.databaseCache.clear();
    const third = (await tenant.openDB("mail", { autoIndexing: false })).getSummaryStore({ include: ["folder"] });
    await third.update();
    expect(third.getSize()).toBe(built);
    await tenant.disposeCacheManager?.();
  }, 60000);

  it("keeps only a bounded automerge-hash lookup and loads evicted documents from the store", async () => {
    const { transport } = inProcess();
    const cacheStore = createSqliteCacheStore(
      (connection) => new RpcSqliteExecutor(transport, { scope: "tenant-z", connection, key: "abcd" }),
      { encryptedAtRest: true },
    );
    const factory = new BaseMindooTenantFactory(new PersistentInMemoryStoreFactory(), new NodeCryptoAdapter(), undefined, cacheStore);
    const tenant = (
      await factory.createTenant({
        tenantId: "rpc-tenant-z",
        adminName: "CN=admin/O=test",
        adminPassword: "adminpw",
        userName: "CN=user/O=test",
        userPassword: "userpw",
      })
    ).tenant as any;
    const DB = BaseMindooDB as any;
    const limit = DB.HASH_LOOKUP_DOC_LIMIT;
    DB.HASH_LOOKUP_DOC_LIMIT = 8;
    try {
      const db = await tenant.openDB("bounded", { autoIndexing: false });
      const docs = await db.createDocuments(Array.from({ length: 40 }, (_, i) => ({ initialValues: { n: i } })));
      // Trimmed on flush, after the cursor moved past the local writes.
      await tenant.cacheManager.flush();
      expect((db as any).locallyIndexedEntryIds.size).toBe(0);
      expect((db as any).automergeHashToEntryId.size).toBeLessThanOrEqual(8);
      // Changing documents whose lookup was dropped: their parents come from the store.
      for (const doc of docs.slice(0, 20)) {
        await db.changeDoc(await db.getDocument(doc.getId()), (d: any) => {
          d.getData().n = d.getData().n + 1000;
        });
      }
      await tenant.cacheManager.flush();
      expect((db as any).locallyIndexedEntryIds.size).toBe(0);
      expect((db as any).automergeHashToEntryId.size).toBeLessThanOrEqual(8);
      for (const [i, doc] of docs.entries()) {
        const loaded = await db.getDocument(doc.getId());
        expect(loaded.getData().n).toBe(i < 20 ? i + 1000 : i);
      }
      // The store cursor moved past all local writes, so a reopen reads nothing again.
      const cursor = (db as any).processedEntryCursor;
      const lastEntry = (await db.getStore().scanEntriesSince(null, 100000)).entries.at(-1);
      expect(cursor?.id).toBe(lastEntry.id);
      // Each changed document has its create entry as the parent of the change.
      const entries = await db.getStore().findNewEntriesForDoc([], docs[0].getId());
      const change = entries.find((entry: any) => entry.entryType === "doc_change");
      const create = entries.find((entry: any) => entry.entryType === "doc_create");
      expect(change.dependencyIds).toEqual([create.id]);
    } finally {
      DB.HASH_LOOKUP_DOC_LIMIT = limit;
      await tenant.disposeCacheManager?.();
    }
  }, 60000);

  it("flushes the dirty state of its start while documents keep changing, and keeps the rest for the next flush", async () => {
    const { transport } = inProcess();
    const cacheStore = createSqliteCacheStore(
      (connection) => new RpcSqliteExecutor(transport, { scope: "tenant-f", connection, key: "abcd" }),
      { encryptedAtRest: true },
    );
    const factory = new BaseMindooTenantFactory(new PersistentInMemoryStoreFactory(), new NodeCryptoAdapter(), undefined, cacheStore);
    const tenant = (
      await factory.createTenant({
        tenantId: "rpc-tenant-f",
        adminName: "CN=admin/O=test",
        adminPassword: "adminpw",
        userName: "CN=user/O=test",
        userPassword: "userpw",
      })
    ).tenant as any;
    try {
      const db = (await tenant.openDB("busy", { autoIndexing: false })) as any;
      const docs = await db.createDocuments(Array.from({ length: 5 }, (_, i) => ({ initialValues: { n: i } })));
      await tenant.cacheManager.flush();
      expect(db.hasDirtyState()).toBe(false);
      const change = async (doc: any, n: number) =>
        db.changeDoc(await db.getDocument(doc.getId()), (d: any) => {
          d.getData().n = n;
        });
      await change(docs[0], 100);
      await change(docs[1], 101);
      expect(db.dirtyDocIds.size).toBe(2);
      // Writes go on while the flush runs, as during a bulk import: a change
      // while the documents are written, a new document while the metadata is.
      const flushDoc = db.flushDirtyDocToCache.bind(db);
      let changedDuring = false;
      db.flushDirtyDocToCache = async (...args: unknown[]) => {
        if (!changedDuring) {
          changedDuring = true;
          await change(docs[2], 102);
        }
        return flushDoc(...args);
      };
      // And a new document while the cursor walks over the local writes.
      const store = db.store;
      const scan = store.scanEntriesSince.bind(store);
      let walkedDuring: string | null = null;
      let walking = false;
      const advance = db.advanceCursorPastLocalWrites.bind(db);
      db.advanceCursorPastLocalWrites = () => {
        walking = true;
        return advance().finally(() => {
          walking = false;
        });
      };
      store.scanEntriesSince = async (...args: unknown[]) => {
        if (walking && !walkedDuring) {
          const [doc] = await db.createDocuments([{ initialValues: { n: -2 } }]);
          walkedDuring = doc.getId();
        }
        return scan(...args);
      };
      const flushDocState = db.flushDocState.bind(db);
      let createdDuring: string | null = null;
      db.flushDocState = async (...args: unknown[]) => {
        await flushDocState(...args);
        if (!createdDuring) {
          const [doc] = await db.createDocuments([{ initialValues: { n: -1 } }]);
          createdDuring = doc.getId();
        }
      };
      await tenant.cacheManager.flush();
      // What changed meanwhile waits for the next flush.
      expect([...db.dirtyDocIds]).toEqual([docs[2].getId()]);
      expect(db.docStateDirty.has(createdDuring)).toBe(true);
      expect(walkedDuring).not.toBeNull();
      // Both new documents wait for the next walk.
      expect(db.locallyIndexedEntryIds.size).toBe(2);
      expect(db.hasDirtyState()).toBe(true);
      store.scanEntriesSince = scan;
      await tenant.cacheManager.flush();
      expect(db.hasDirtyState()).toBe(false);
      expect(db.docStateDirty.size).toBe(0);
      const lastEntry = (await db.getStore().scanEntriesSince(null, 100000)).entries.at(-1);
      expect(db.processedEntryCursor?.id).toBe(lastEntry.id);
    } finally {
      await tenant.disposeCacheManager?.();
    }
  }, 60000);

  it("finds the nearest vectors with the index behind the bridge", async () => {
    const { transport, calls } = inProcess();
    const executor = (connection: string) => new RpcSqliteExecutor(transport, { scope: "tenant-v", connection, key: "abcd" });
    const cacheStore = createSqliteCacheStore(executor, { encryptedAtRest: true });
    const factory = new BaseMindooTenantFactory(new PersistentInMemoryStoreFactory(), new NodeCryptoAdapter(), undefined, cacheStore);
    const tenant = (
      await factory.createTenant({
        tenantId: "rpc-tenant-v",
        adminName: "CN=admin/O=test",
        adminPassword: "adminpw",
        userName: "CN=user/O=test",
        userPassword: "userpw",
      })
    ).tenant as any;
    try {
      const db = (await tenant.openDB("vectors", { autoIndexing: false })) as any;
      await db.setFulltextSetup({ vectors: ["meaning"] });
      const vector = (i: number) => Array.from({ length: 40 }, (_, k) => Math.sin((i + 1) * (k + 1.7) * 12.9898));
      const dot = (a: number[], b: number[]) => a.reduce((sum, x, k) => sum + x * b[k], 0);
      const nearness = (i: number) => dot(vector(i), vector(70)) / Math.sqrt(dot(vector(i), vector(i)) * dot(vector(70), vector(70)));
      const nearest = Array.from({ length: 150 }, (_, i) => i).sort((a, b) => nearness(b) - nearness(a));
      await db.createDocuments(Array.from({ length: 150 }, (_, i) => ({ initialValues: { n: i, meaning: encodeVector(vector(i)) } })));
      const before = calls.length;
      const { rows } = await db.query({ near: { field: "meaning", vector: vector(70), limit: 5 } });
      expect(nearest[0]).toBe(70);
      expect(rows.map((row: any) => row.fields.n)).toEqual(nearest.slice(0, 5));
      expect(calls.length).toBeGreaterThan(before);
      const table = await executor("cache").get("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '%\\_vec' ESCAPE '\\'");
      expect(await executor("cache").get(`SELECT count(*) AS n FROM ${table!.name}`)).toEqual({ n: 150 });
    } finally {
      await tenant.disposeCacheManager?.();
    }
  }, 60000);

  it("keeps index, summary, full text and documents across a restart", async () => {
    const { transport, calls } = inProcess();
    const cacheStore = createSqliteCacheStore(
      (connection) => new RpcSqliteExecutor(transport, { scope: "tenant-x", connection, key: "abcd" }),
      { collation: "root", encryptedAtRest: true },
    );
    const factory = new BaseMindooTenantFactory(new PersistentInMemoryStoreFactory(), new NodeCryptoAdapter(), undefined, cacheStore);
    const tenant = (
      await factory.createTenant({
        tenantId: "rpc-tenant",
        adminName: "CN=admin/O=test",
        adminPassword: "adminpw",
        userName: "CN=user/O=test",
        userPassword: "userpw",
      })
    ).tenant as any;
    const replaceCacheManager = () => {
      const old = tenant.cacheManager;
      if (old.timer) clearTimeout(old.timer);
      old.disposed = true;
      tenant.cacheManager = new CacheManager(old.getStore(), { flushIntervalMs: 60000 });
    };
    // SQLCipher encrypts: the tenant adds no AES-GCM layer of its own.
    expect(tenant.cacheManager.getStore()).toBe(cacheStore);
    replaceCacheManager();
    const v = createViewLanguage<Record<string, unknown>>();
    setSummarySqlMinEntries(0);

    const db = await tenant.openDB("mail");
    db.getSummaryStore({ indexes: ["folder"] });
    db.getFullTextIndex({ enabled: true });
    await db.createDocuments(
      Array.from({ length: 30 }, (_, i) => ({ id: `m_${i}`, initialValues: { folder: i % 3 === 0 ? "Inbox" : "Sent", subject: `Mail number ${i} about ${i % 2 ? "cats" : "dogs"}` } })),
    );
    const before = await db.query({ filter: v.eq(v.field("folder"), "Inbox"), sortBy: [{ field: "folder" }], limit: 5 });
    expect(before.total).toBe(10);
    expect((await db.getFullTextIndex().search("cats")).hits).toHaveLength(15);
    await tenant.cacheManager.flush();
    expect(calls.some((call) => call.connection === "doc_state")).toBe(true);
    expect(calls.every((call) => call.key === "abcd")).toBe(true);

    replaceCacheManager();
    tenant.databaseCache.clear();
    const reopened = await tenant.openDB("mail");
    reopened.getSummaryStore({ indexes: ["folder"] });
    reopened.getFullTextIndex({ enabled: true });
    expect((await reopened.getAllDocumentIds()).filter((id: string) => id.startsWith("m_"))).toHaveLength(30);
    expect(await reopened.query({ filter: v.eq(v.field("folder"), "Inbox"), sortBy: [{ field: "folder" }], limit: 5 })).toEqual(before);
    expect((await reopened.getFullTextIndex().search("dogs")).hits).toHaveLength(15);
    expect((await reopened.getDocument("m_7")).getData().subject).toBe("Mail number 7 about cats");
    await tenant.disposeCacheManager?.();
  }, 60000);

  it("keeps a restored summary in its table while views over it update and build", async () => {
    const { transport } = inProcess();
    const cacheStore = createSqliteCacheStore(
      (connection) => new RpcSqliteExecutor(transport, { scope: "tenant-v", connection, key: "abcd" }),
      { collation: "root", encryptedAtRest: true },
    );
    const factory = new BaseMindooTenantFactory(new PersistentInMemoryStoreFactory(), new NodeCryptoAdapter(), undefined, cacheStore);
    const tenant = (
      await factory.createTenant({
        tenantId: "rpc-tenant-v",
        adminName: "CN=admin/O=test",
        adminPassword: "adminpw",
        userName: "CN=user/O=test",
        userPassword: "userpw",
      })
    ).tenant as any;
    const replaceCacheManager = () => {
      const old = tenant.cacheManager;
      if (old.timer) clearTimeout(old.timer);
      old.disposed = true;
      tenant.cacheManager = new CacheManager(old.getStore(), { flushIntervalMs: 60000 });
    };
    replaceCacheManager();
    const viewSql = createNodeSqliteExecutor(new DatabaseSync(":memory:"));
    const openView = async (db: any, id: string) => {
      const builder = VirtualViewFactory.createView();
      builder.addColumn(VirtualViewColumn.category("folder", { sorting: ColumnSorting.ASCENDING }));
      builder.addColumn(VirtualViewColumn.sorted("subject", ColumnSorting.ASCENDING));
      const view = await builder.withDB("main", db).build();
      await view.useSqlStorage(viewSql, id, "v1");
      let added = 0;
      view.onDidUpdate((stats: { addedCount: number }) => {
        added += stats.addedCount;
      });
      await view.update({ applyBatchSize: 7 });
      await view.sqlSettled();
      return { view, added: () => added };
    };
    const listing = async (nav: ViewNavigator) => {
      nav.expandAll();
      const out: string[] = [];
      if (await nav.gotoFirst()) {
        for (const entry of await nav.readEntries({ count: 1000, includeCurrent: true })) {
          out.push(entry.isCategory() ? `[${String(entry.getCategoryValue())}] ${entry.getDescendantDocumentCount()}` : String(entry.getColumnValue("subject")));
        }
      }
      return out;
    };
    const expected = (subjects: Map<string, { folder: string; subject: string }>) => {
      const byFolder = new Map<string, string[]>();
      for (const { folder, subject } of subjects.values()) byFolder.set(folder, [...(byFolder.get(folder) ?? []), subject]);
      return [...byFolder.keys()].sort().flatMap((folder) => [`[${folder}] ${byFolder.get(folder)!.length}`, ...byFolder.get(folder)!.sort()]);
    };

    const db = await tenant.openDB("mail");
    db.getSummaryStore({ include: ["folder", "subject"] });
    const docs = new Map<string, { folder: string; subject: string }>();
    await db.createDocuments(
      Array.from({ length: 30 }, (_, i) => {
        const values = { folder: i % 3 === 0 ? "Inbox" : "Sent", subject: `Mail ${String(i).padStart(2, "0")}` };
        docs.set(`m_${i}`, values);
        return { id: `m_${i}`, initialValues: values };
      }),
    );
    const first = await openView(db, "folders");
    expect(first.added()).toBe(30);
    await tenant.cacheManager.flush();

    // Restart: the summary comes back from its table without reading the rows.
    replaceCacheManager();
    tenant.databaseCache.clear();
    const reopened = await tenant.openDB("mail");
    const summary = reopened.getSummaryStore({ include: ["folder", "subject"] });
    await reopened.changeDoc(await reopened.getDocument("m_1"), (d: any) => {
      d.getData().subject = "Mail 01 (edited)";
    });
    docs.set("m_1", { folder: "Sent", subject: "Mail 01 (edited)" });
    await reopened.changeDoc(await reopened.getDocument("m_2"), (d: any) => {
      d.getData().folder = "Archive";
    });
    docs.set("m_2", { folder: "Archive", subject: "Mail 02" });
    await reopened.deleteDocument("m_3");
    docs.delete("m_3");
    await reopened.createDocuments([{ id: "m_new", initialValues: { folder: "Inbox", subject: "Mail new" } }]);
    docs.set("m_new", { folder: "Inbox", subject: "Mail new" });

    // The stored view reads only what changed, from the table.
    const resumed = await openView(reopened, "folders");
    expect(summary.hasAllEntries()).toBe(false);
    expect(resumed.added()).toBe(3);
    expect(await listing(VirtualViewFactory.createNavigator(resumed.view).buildNavigator())).toEqual(expected(docs));

    // A new view reads every row once, page by page, without loading them all.
    const built = await openView(reopened, "folders-2");
    expect(summary.hasAllEntries()).toBe(false);
    expect(built.added()).toBe(30);
    expect(await listing(VirtualViewFactory.createNavigator(built.view).buildNavigator())).toEqual(expected(docs));
    await tenant.disposeCacheManager?.();
  }, 60000);

  it("keeps the summary of a persisted time-travel snapshot in the table, lists and purges it", async () => {
    const { transport } = inProcess();
    const cacheStore = createSqliteCacheStore(
      (connection) => new RpcSqliteExecutor(transport, { scope: "tenant-tt", connection, key: "abcd" }),
      { collation: "root", encryptedAtRest: true },
    );
    const factory = new BaseMindooTenantFactory(new PersistentInMemoryStoreFactory(), new NodeCryptoAdapter(), undefined, cacheStore);
    const tenant = (
      await factory.createTenant({
        tenantId: "rpc-tenant-tt",
        adminName: "CN=admin/O=test",
        adminPassword: "adminpw",
        userName: "CN=user/O=test",
        userPassword: "userpw",
      })
    ).tenant as any;
    const replaceCacheManager = () => {
      const old = tenant.cacheManager;
      if (old.timer) clearTimeout(old.timer);
      old.disposed = true;
      tenant.cacheManager = new CacheManager(old.getStore(), { flushIntervalMs: 60000 });
    };
    replaceCacheManager();
    const summaryTable = cacheStore.getSummaryTable()!;
    const v = createViewLanguage<Record<string, unknown>>();
    // Queries go to SQL from the first row (not only for large summaries).
    setSummarySqlMinEntries(0);

    const db = await tenant.openDB("mail");
    await db.createDocuments(Array.from({ length: 12 }, (_, i) => ({ id: `m_${i}`, initialValues: { folder: i % 3 === 0 ? "Inbox" : "Sent" } })));
    await new Promise((resolve) => setTimeout(resolve, 5));
    const cutoff = Date.now();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await db.createDocuments([{ id: "m_late", initialValues: { folder: "Inbox" } }]);

    const snapshot = await tenant.openDB("mail", { timeTravelDate: cutoff, persistTimeTravelCache: true });
    const prefix = snapshot.getCachePrefix();
    await snapshot.getSummaryStore({ indexes: ["folder"] }).update();
    expect(snapshot.getSummaryStore().getSize()).toBe(12);
    await tenant.cacheManager.flush();
    expect(await summaryTable.listKeys!(`${prefix}/`)).toEqual([`${prefix}/summary`]);
    expect(await summaryTable.count(`${prefix}/summary`, { where: null, params: [], orderBy: null })).toBe(12);
    expect(await tenant.listTimeTravelCacheDates("mail")).toEqual([cutoff]);

    // After a restart the snapshot's summary comes back from the table, rows left there.
    replaceCacheManager();
    tenant.databaseCache.clear();
    const reopened = await tenant.openDB("mail", { timeTravelDate: cutoff, persistTimeTravelCache: true });
    const summary = reopened.getSummaryStore({ indexes: ["folder"] });
    const inbox = await reopened.query({ filter: v.eq(v.field("folder"), "Inbox") });
    expect(inbox.total).toBe(4);
    const view = await reopened.queryView({ columns: [{ name: "folder", isCategory: true, sorting: "ascending" }] });
    expect(summary.hasAllEntries()).toBe(false);
    view.dispose();

    // Purging the cutoff removes its rows.
    await tenant.purgeTimeTravelCache("mail", cutoff);
    expect(await summaryTable.listKeys!(`${prefix}/`)).toEqual([]);
    expect(await tenant.listTimeTravelCacheDates("mail")).toEqual([]);
    await tenant.disposeCacheManager?.();
  }, 60000);

  it("keeps the history index in its SQLite table (connection \"history\")", async () => {
    const { transport } = inProcess();
    const connections = new Set<string>();
    const cacheStore = createSqliteCacheStore(
      (connection) => {
        connections.add(connection);
        return new RpcSqliteExecutor(transport, { scope: "tenant-h", connection, key: "abcd" });
      },
      { encryptedAtRest: true },
    );
    expect(connections.has("history")).toBe(true);
    const factory = new BaseMindooTenantFactory(new PersistentInMemoryStoreFactory(), new NodeCryptoAdapter(), undefined, cacheStore);
    const tenant = (
      await factory.createTenant({
        tenantId: "rpc-tenant-h",
        adminName: "CN=admin/O=test",
        adminPassword: "adminpw",
        userName: "CN=user/O=test",
        userPassword: "userpw",
      })
    ).tenant as any;
    const old = tenant.cacheManager;
    if (old.timer) clearTimeout(old.timer);
    old.disposed = true;
    tenant.cacheManager = new CacheManager(old.getStore(), { flushIntervalMs: 60000 });
    const db = await tenant.openDB("deals", { autoIndexing: false });
    await db.createDocuments(Array.from({ length: 5 }, (_, i) => ({ id: `deal_${i}`, initialValues: { stage: "lead" } })));
    await db.setHistorySetup({ enabled: true, fields: ["stage"], timeBasis: "author" });
    const status = await db.updateHistoryIndex();
    expect(status.state).toBe("ready");
    expect(status.storage).toBe("sqlite");
    expect(status.docs).toBe(5);
    await tenant.disposeCacheManager?.();
  });
});
