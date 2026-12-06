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
  type DocStateRow,
  encodeDocStatePack,
  decodeDocStatePack,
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
  snapshotReads = 0;
  async readSnapshot(dbKey: string) {
    const rows = (await this.inner.readSnapshot?.(dbKey)) ?? null;
    if (rows) this.snapshotReads++;
    return rows;
  }
  wantsSnapshot(dbKey: string, rowCount: number) {
    return this.inner.wantsSnapshot?.(dbKey, rowCount) ?? false;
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
        snapshotMinRows: 6,
        snapshotMinChanged: 2,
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

  it("opens from a packed snapshot plus the rows written after it", async () => {
    const db = await tenant.openDB("packed", { documentCacheConfig: { maxEntries: 3 } });
    const ids = await createDocs(db, 8);
    await flush();
    // 8 rows ≥ snapshotMinRows: the first write carries a snapshot.
    expect(table.writes[table.writes.length - 1].snapshot).toHaveLength(8);

    // A change after the snapshot: written as a row only.
    await db.changeDoc(await db.getDocument(ids[1]), (d: MindooDoc) => {
      d.getData().idx = 10;
    });
    await flush();
    expect(table.writes[table.writes.length - 1].snapshot).toBeUndefined();
    const before = indexState(db);
    const l2Before = new Map((db as any).l2RecordChangeSeqs);

    restart();
    const reopened = await tenant.openDB("packed", { documentCacheConfig: { maxEntries: 3 } });
    expect(table.snapshotReads).toBe(1);
    expect(indexState(reopened)).toEqual(before);
    expect(new Map((reopened as any).l2RecordChangeSeqs)).toEqual(l2Before);
    expect((await reopened.getDocument(ids[1])).getData().idx).toBe(10);

    // More changes than snapshotMinChanged: the next write takes a new snapshot.
    for (const i of [2, 3, 4]) {
      await reopened.changeDoc(await reopened.getDocument(ids[i]), (d: MindooDoc) => {
        d.getData().idx = 100 + i;
      });
      await flush();
    }
    expect(table.writes.some((w) => w.snapshot?.length === 8)).toBe(true);

    restart();
    table.snapshotReads = 0;
    const third = await tenant.openDB("packed", { documentCacheConfig: { maxEntries: 3 } });
    expect(table.snapshotReads).toBe(1);
    expect((await third.getDocument(ids[3])).getData().idx).toBe(103);
  }, 60000);

  it("packs again soon after an open that found many rows newer than the snapshot", async () => {
    const db = await tenant.openDB("stale", { documentCacheConfig: { maxEntries: 3 } });
    await createDocs(db, 8);
    await flush();
    expect(table.writes[table.writes.length - 1].snapshot).toHaveLength(8);
    // Rows written after the snapshot (e.g. by an instance that closed before
    // its next snapshot): more than snapshotMinChanged.
    const prefix = (db as any).getCachePrefix();
    const rows = (await table.readSnapshot(prefix))!;
    await table.write(prefix, { metaJson: JSON.stringify((db as any).buildMetadataCheckpoint(true)), upserts: rows.slice(0, 3), deletes: [], replaceAll: false });

    restart();
    const writesBefore = table.writes.length;
    const reopened = await tenant.openDB("stale", { documentCacheConfig: { maxEntries: 3 } });
    expect((reopened as any).hasDirtyState()).toBe(true);
    // Without any change, a flush is scheduled, and it packs the rows again.
    expect(((tenant as any).cacheManager as any).timer).not.toBeNull();
    await flush();
    expect(table.writes.slice(writesBefore).some((w) => w.snapshot?.length === 8)).toBe(true);
  }, 60000);

  it("drops the snapshot when rows are removed", async () => {
    const sqlTable = new SqliteDocStateTable(createNodeSqliteExecutor(new DatabaseSync(":memory:")), { snapshotMinRows: 2 });
    const row = (docId: string, changeSeq: number): DocStateRow => ({
      docId, changeSeq, lastModified: changeSeq, isDeleted: false, decryptionKeyId: "default",
      accessState: "visible", awaitingWitness: false, witnessed: false, l2ChangeSeq: null, l2DeltaCount: 0,
    });
    const all = [row("a", 1), row("b", 2), row("c", 3)];
    await sqlTable.write("db", { metaJson: "{}", upserts: all, deletes: [], replaceAll: true, snapshot: all });
    await sqlTable.write("db", { metaJson: "{}", upserts: [row("b", 4)], deletes: [], replaceAll: false });
    expect(await sqlTable.readSnapshot("db")).toEqual([row("a", 1), row("b", 4), row("c", 3)]);
    await sqlTable.write("db", { metaJson: "{}", upserts: [], deletes: ["c"], replaceAll: false });
    expect(await sqlTable.readSnapshot("db")).toBeNull();
    expect(sqlTable.wantsSnapshot("db", 2)).toBe(true);
  });

  it("takes a new snapshot after at most snapshotMaxChanged rows, also in a large database", async () => {
    const sqlTable = new SqliteDocStateTable(createNodeSqliteExecutor(new DatabaseSync(":memory:")), {
      snapshotMinRows: 2,
      snapshotMinChanged: 2,
      snapshotMaxChanged: 5,
    });
    const row = (docId: string, changeSeq: number): DocStateRow => ({
      docId, changeSeq, lastModified: changeSeq, isDeleted: false, decryptionKeyId: "default",
      accessState: "visible", awaitingWitness: false, witnessed: false, l2ChangeSeq: null, l2DeltaCount: 0,
    });
    const all = Array.from({ length: 1000 }, (_, i) => row(`d${i}`, i + 1));
    await sqlTable.write("db", { metaJson: "{}", upserts: all, deletes: [], replaceAll: true, snapshot: all });
    // 10 % of 1000 would be 100 rows; the cap asks for a snapshot after 5.
    await sqlTable.write("db", { metaJson: "{}", upserts: all.slice(0, 5).map((r) => ({ ...r, changeSeq: r.changeSeq + 5000 })), deletes: [], replaceAll: false });
    expect(sqlTable.wantsSnapshot("db", 1000)).toBe(false);
    await sqlTable.write("db", { metaJson: "{}", upserts: [row("d7", 9000)], deletes: [], replaceAll: false });
    expect(sqlTable.wantsSnapshot("db", 1000)).toBe(true);
  });

  it("packs and unpacks doc-state rows", () => {
    const rows: DocStateRow[] = [
      { docId: "a", changeSeq: 1, lastModified: 1700000000123, isDeleted: false, decryptionKeyId: "default", accessState: "visible", awaitingWitness: false, witnessed: true, l2ChangeSeq: null, l2DeltaCount: 0 },
      { docId: "ünï_😀", changeSeq: 2, lastModified: 0, isDeleted: true, decryptionKeyId: "k2", accessState: "inaccessible", awaitingWitness: true, witnessed: false, l2ChangeSeq: 2, l2DeltaCount: 7 },
      { docId: "c", changeSeq: 2 ** 40, lastModified: 5, isDeleted: false, decryptionKeyId: "default", accessState: "visible", awaitingWitness: false, witnessed: false, l2ChangeSeq: 2 ** 40, l2DeltaCount: 1 },
    ];
    expect(decodeDocStatePack(encodeDocStatePack(rows)!)).toEqual(rows);
    expect(decodeDocStatePack(encodeDocStatePack([])!)).toEqual([]);
    expect(encodeDocStatePack([{ ...rows[0], docId: "a\nb" }])).toBeNull();
    // A view into a larger buffer at an odd offset (as drivers may return).
    const packed = encodeDocStatePack(rows)!;
    const shifted = new Uint8Array(packed.length + 3);
    shifted.set(packed, 3);
    expect(decodeDocStatePack(shifted.subarray(3))).toEqual(rows);
  });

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
