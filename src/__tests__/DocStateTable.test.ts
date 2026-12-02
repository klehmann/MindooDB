/**
 * Index backend "sqlite": a database keeps its per-document state (index
 * entries, L2 bookkeeping) as rows of a DocStateTable instead of inside the
 * `db-meta` checkpoint.
 */

import { DatabaseSync } from "node:sqlite";

import { BaseMindooTenantFactory } from "../core/BaseMindooTenantFactory";
import { InMemoryContentAddressedStore } from "../core/appendonlystores/InMemoryContentAddressedStore";
import { InMemoryLocalCacheStore, type LocalCacheStore } from "../core/cache/LocalCacheStore";
import { CacheManager } from "../core/cache/CacheManager";
import {
  SqliteDocStateTable,
  type DocStateTable,
  type DocStateWrite,
} from "../core/cache/DocStateTable";
import {
  MindooTenant,
  MindooDoc,
  ContentAddressedStoreFactory,
  CreateStoreResult,
  OpenStoreOptions,
  StoreKind,
} from "../core/types";
import { NodeCryptoAdapter } from "../node/crypto/NodeCryptoAdapter";
import { createNodeSqliteExecutor } from "../node/appendonlystores/sqlite/NodeSqliteStore";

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

/** Records every write, so tests can see how many rows a flush wrote. */
class RecordingTable implements DocStateTable {
  writes: DocStateWrite[] = [];
  constructor(private readonly inner: DocStateTable) {}
  readMeta(dbKey: string) {
    return this.inner.readMeta(dbKey);
  }
  readRows(dbKey: string, after: { changeSeq: number; docId: string } | null, limit: number) {
    return this.inner.readRows(dbKey, after, limit);
  }
  async write(dbKey: string, change: DocStateWrite) {
    this.writes.push(change);
    await this.inner.write(dbKey, change);
  }
  clear(dbKey: string) {
    return this.inner.clear(dbKey);
  }
  clearAll() {
    return this.inner.clearAll();
  }
}

describe("index backend sqlite (DocStateTable)", () => {
  const crypto = new NodeCryptoAdapter();
  let plainStore: InMemoryLocalCacheStore;
  let table: RecordingTable;
  /** Whether the cache store offers the table (switch between the backends). */
  let tableEnabled: boolean;
  let tenant: MindooTenant;

  beforeEach(async () => {
    plainStore = new InMemoryLocalCacheStore();
    table = new RecordingTable(
      new SqliteDocStateTable(createNodeSqliteExecutor(new DatabaseSync(":memory:")), {
        insertBatchRows: 3,
      }),
    );
    tableEnabled = true;
    const cacheStore: LocalCacheStore & { getDocStateTable(): DocStateTable | null } = {
      get: (type, id) => plainStore.get(type, id),
      getMany: (type, ids) => plainStore.getMany(type, ids),
      put: (type, id, value) => plainStore.put(type, id, value),
      delete: (type, id) => plainStore.delete(type, id),
      list: (type) => plainStore.list(type),
      clear: () => plainStore.clear(),
      getDocStateTable: () => (tableEnabled ? table : null),
    };
    const factory = new BaseMindooTenantFactory(
      new PersistentInMemoryStoreFactory(),
      crypto,
      undefined,
      cacheStore,
    );
    const result = await factory.createTenant({
      tenantId: "docstate-tenant",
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

  /** Throw away the open databases without flushing, as after an app restart. */
  function restart(): void {
    replaceCacheManager();
    (tenant as any).databaseCache.clear();
  }

  async function flush(): Promise<void> {
    await ((tenant as any).cacheManager as CacheManager).flush();
  }

  function indexState(db: any): Array<[string, number, boolean]> {
    return db.index.toArray().map((e: any) => [e.docId, e.changeSeq, e.isDeleted]);
  }

  async function createDocs(db: any, count: number): Promise<string[]> {
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      const d = await db.createDocument();
      ids.push(d.getId());
      await db.changeDoc(d, (doc: MindooDoc) => {
        doc.getData().idx = i;
      });
    }
    return ids;
  }

  it("keeps the index across a restart and writes only changed rows", async () => {
    const db = await tenant.openDB("rows", { documentCacheConfig: { maxEntries: 3 } });
    const ids = await createDocs(db, 7);
    await db.deleteDocument(ids[6]);
    await flush();

    expect(await plainStore.list("db-meta")).toEqual([]);
    const firstWrite = table.writes[table.writes.length - 1];
    expect(firstWrite.replaceAll).toBe(true);
    expect(firstWrite.upserts).toHaveLength(7);
    const before = indexState(db);
    const l2Before = new Map((db as any).l2RecordChangeSeqs);

    restart();
    const reopened = await tenant.openDB("rows", { documentCacheConfig: { maxEntries: 3 } });
    expect(indexState(reopened)).toEqual(before);
    expect(new Map((reopened as any).l2RecordChangeSeqs)).toEqual(l2Before);
    expect((await reopened.getAllDocumentIds()).sort()).toEqual(ids.slice(0, 6).sort());
    expect((await reopened.getDocument(ids[2])).getData().idx).toBe(2);

    // A change after the restart: the automerge-hash lookup is not persisted
    // with rows and is read from the store for this document.
    table.writes = [];
    const doc = await reopened.getDocument(ids[4]);
    await reopened.changeDoc(doc, (d: MindooDoc) => {
      d.getData().idx = 40;
    });
    await flush();
    const deltaWrite = table.writes[table.writes.length - 1];
    expect(deltaWrite.replaceAll).toBe(false);
    expect(deltaWrite.upserts.map((r) => r.docId)).toEqual([ids[4]]);

    restart();
    const third = await tenant.openDB("rows", { documentCacheConfig: { maxEntries: 3 } });
    expect((await third.getDocument(ids[4])).getData().idx).toBe(40);
    const seen: string[] = [];
    for await (const { doc: changed } of third.iterateChangesSince(null)) {
      seen.push(changed.getId());
    }
    expect(seen[seen.length - 1]).toBe(ids[4]);
    expect(seen.sort()).toEqual([...ids].sort());
  }, 60000);

  it("migrates a db-meta checkpoint into rows and back", async () => {
    tableEnabled = false;
    const db = await tenant.openDB("migrate", { documentCacheConfig: { maxEntries: 3 } });
    const ids = await createDocs(db, 5);
    await flush();
    expect(await plainStore.list("db-meta")).toHaveLength(1);
    expect(table.writes).toHaveLength(0);
    const before = indexState(db);

    // Switch to rows: the checkpoint is restored, then written as rows.
    tableEnabled = true;
    restart();
    const migrated = await tenant.openDB("migrate", { documentCacheConfig: { maxEntries: 3 } });
    expect(indexState(migrated)).toEqual(before);
    await flush();
    expect(await plainStore.list("db-meta")).toEqual([]);
    expect(table.writes[table.writes.length - 1].replaceAll).toBe(true);

    restart();
    const fromRows = await tenant.openDB("migrate", { documentCacheConfig: { maxEntries: 3 } });
    expect(indexState(fromRows)).toEqual(before);
    const extra = await createDocs(fromRows, 1);
    await flush();

    // And back to the checkpoint: no db-meta exists, the index is rebuilt
    // from the store with every document.
    tableEnabled = false;
    restart();
    const back = await tenant.openDB("migrate", { documentCacheConfig: { maxEntries: 3 } });
    expect((await back.getAllDocumentIds()).sort()).toEqual([...ids, ...extra].sort());
  }, 60000);
});
