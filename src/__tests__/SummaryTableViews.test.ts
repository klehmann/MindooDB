/**
 * Views over a summary whose rows are still in its SQLite table (after a
 * restart): the first build streams the rows in write order (a view that
 * does not track its documents reads only the rows its filter can match),
 * and later updates read only the changed rows, without loading every
 * entry into memory. The views show the same as views over the summary
 * in memory.
 */
import { DatabaseSync } from "node:sqlite";

import { BaseMindooTenantFactory } from "../core/BaseMindooTenantFactory";
import { InMemoryContentAddressedStore } from "../core/appendonlystores/InMemoryContentAddressedStore";
import { InMemoryLocalCacheStore, type LocalCacheStore } from "../core/cache/LocalCacheStore";
import { CacheManager } from "../core/cache/CacheManager";
import { SqliteSummaryTable, type SummaryTable } from "../core/cache/SummaryTable";
import type { SqliteValue } from "../core/appendonlystores/sqlite/SqliteDriver";
import {
  MindooTenant,
  MindooDB,
  ContentAddressedStoreFactory,
  CreateStoreResult,
  OpenStoreOptions,
  StoreKind,
} from "../core/types";
import { NodeCryptoAdapter } from "../node/crypto/NodeCryptoAdapter";
import { createNodeSqliteExecutor } from "../node/appendonlystores/sqlite/NodeSqliteStore";
import { createViewLanguage } from "../core/expressions";
import type { MindooDBAppBooleanExpression } from "../core/expressions/types";
import { ColumnSorting, TotalMode, VirtualViewColumn, VirtualViewFactory, type ViewNavigator } from "../core/indexing/virtualviews";
import { viewRowLayout } from "../core/indexing/virtualviews/viewRows";
import { SqlViewIndex } from "../core/indexing/virtualviews/sql/SqlViewIndex";
import { VirtualView } from "../core/indexing/virtualviews/VirtualView";
import { SummaryVirtualViewDataProvider } from "../core/indexing/summary/SummaryVirtualViewDataProvider";
import { SqliteFulltextTable, type FulltextTable } from "../core/cache/FulltextTable";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";

const v = createViewLanguage<Record<string, unknown>>();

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

/** Counts full reads of the rows, reads in write order and narrowed reads. */
class CountingSummaryTable extends SqliteSummaryTable {
  fullReads = 0;
  seqReads = 0;
  narrowed = 0;
  override async readEntries(key: string, after: string | null, limit: number) {
    this.fullReads++;
    return super.readEntries(key, after, limit);
  }
  override async readEntriesBySeq(key: string, after: { seq: number; docId: string } | null, limit: number, where?: { sql: string; params: SqliteValue[] } | null) {
    this.seqReads++;
    if (where) this.narrowed++;
    return super.readEntriesBySeq(key, after, limit, where);
  }
}

const columns = () => [
  VirtualViewColumn.category("dept", { sorting: ColumnSorting.ASCENDING }),
  VirtualViewColumn.sorted("name", ColumnSorting.ASCENDING),
  VirtualViewColumn.total("salary", TotalMode.SUM),
];

async function listing(nav: ViewNavigator): Promise<string[]> {
  nav.expandAll();
  if (!(await nav.gotoFirst())) return [];
  return (await nav.readEntries({ count: 1_000_000, includeCurrent: true })).map((e) =>
    e.isCategory()
      ? `[${String(e.getCategoryValue())}] ${e.getDescendantDocumentCount()} ${e.getTotalValue("salary")}`
      : `${e.docId} ${String(e.getColumnValue("name"))}`,
  );
}

const DEPTS = ["Sales", "Engineering", "Support", "Board", ""];
const FILTER: MindooDBAppBooleanExpression = v.and(v.neq(v.field("dept"), "Board"), v.gte(v.field("salary"), 20));

describe("views over a summary still in its SQLite table", () => {
  const crypto = new NodeCryptoAdapter();
  let table: CountingSummaryTable;
  let tenant: MindooTenant;
  let viewDb: DatabaseSync;

  let dir: string;

  beforeEach(async () => {
    viewDb = new DatabaseSync(":memory:");
    dir = mkdtempSync(path.join(tmpdir(), "summary-views-"));
    const file = path.join(dir, "cache.db");
    // Summary and full-text index in one database, a connection each.
    table = new CountingSummaryTable(createNodeSqliteExecutor(new DatabaseSync(file)), { collation: "root" });
    const fulltext = new SqliteFulltextTable(createNodeSqliteExecutor(new DatabaseSync(file)));
    const plainStore = new InMemoryLocalCacheStore();
    const cacheStore: LocalCacheStore & { getSummaryTable(): SummaryTable | null; getFulltextTable(): FulltextTable | null } = {
      get: (type, id) => plainStore.get(type, id),
      getMany: (type, ids) => plainStore.getMany(type, ids),
      put: (type, id, value) => plainStore.put(type, id, value),
      delete: (type, id) => plainStore.delete(type, id),
      list: (type) => plainStore.list(type),
      clear: () => plainStore.clear(),
      getSummaryTable: () => table,
      getFulltextTable: () => fulltext,
    };
    const factory = new BaseMindooTenantFactory(new PersistentInMemoryStoreFactory(), crypto, undefined, cacheStore);
    tenant = (
      await factory.createTenant({
        tenantId: "view-table-tenant",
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
    rmSync(dir, { recursive: true, force: true });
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

  async function openPeople(): Promise<MindooDB> {
    const db = await tenant.openDB("people");
    (db as any).getSummaryStore({ indexes: ["dept"] });
    (db as any).getFullTextIndex({ enabled: true, include: ["name"] });
    return db;
  }

  /** A view kept in SQLite (or in memory) over the summary, with a full-text clause. */
  async function textView(db: MindooDB, query: string, sqlId?: string) {
    const built = new VirtualView(columns());
    const provider = new SummaryVirtualViewDataProvider({
      origin: "main",
      summary: (db as any).getSummaryStore(),
      filter: v.neq(v.field("dept"), "Board"),
      text: { index: (db as any).getFullTextIndex(), clause: { query } },
    });
    provider.init(built);
    built.addDataProvider(provider);
    if (sqlId) await built.useSqlIndex(new SqlViewIndex(createNodeSqliteExecutor(viewDb), sqlId, viewRowLayout(columns(), "root")));
    return built;
  }

  /** Throw the open databases away after a flush, as after an app restart. */
  async function restart(): Promise<MindooDB> {
    await ((tenant as any).cacheManager as CacheManager).flush();
    replaceCacheManager();
    (tenant as any).databaseCache.clear();
    return openPeople();
  }

  async function view(db: MindooDB, filter: MindooDBAppBooleanExpression | undefined, sqlId?: string) {
    const builder = VirtualViewFactory.createView();
    for (const column of columns()) builder.addColumn(column);
    const built = await builder.withDB("main", db, filter, { useFullDocuments: false }).build();
    if (sqlId) await built.useSqlIndex(new SqlViewIndex(createNodeSqliteExecutor(viewDb), sqlId, viewRowLayout(columns(), "root")));
    return built;
  }
  const nav = (built: Awaited<ReturnType<typeof view>>) => VirtualViewFactory.createNavigator(built).buildNavigator();

  it("builds and updates without reading every row, and shows what a view in memory shows", async () => {
    const db = await openPeople();
    await db.createDocuments(
      Array.from({ length: 3000 }, (_, i) => ({
        id: `p_${String(i).padStart(5, "0")}`,
        initialValues: { name: `Name ${(i * 7919) % 3000}`, dept: DEPTS[i % DEPTS.length], salary: (i * 37) % 100 },
      })),
    );
    // Views kept in SQLite, built while the entries are in memory.
    for (const filter of [undefined, FILTER]) {
      const built = await view(db, filter, filter ? "filtered" : "all");
      await built.update();
    }

    // After a restart the rows stay in the summary table.
    let reopened = await restart();
    await reopened.changeDoc(await reopened.getDocument("p_00001"), (d) => {
      d.getData().dept = "Board";
    });
    await reopened.changeDoc(await reopened.getDocument("p_00002"), (d) => {
      d.getData().salary = 99;
    });
    await reopened.deleteDocument("p_00003");
    await reopened.createDocuments([{ id: "p_new", initialValues: { name: "Aaron", dept: "Sales", salary: 50 } }]);

    for (const filter of [undefined, FILTER]) {
      const reads = table.fullReads;
      // The stored view: reads the changes only.
      const restored = await view(reopened, filter, filter ? "filtered" : "all");
      await restored.update();
      // A new view: built from the rows in write order.
      const fresh = await view(reopened, filter, filter ? "filtered-new" : "all-new");
      await fresh.update();
      expect(table.fullReads).toBe(reads);
      // A view in memory loads every entry, as before.
      const memory = await view(reopened, filter);
      await memory.update();
      const expected = await listing(nav(memory));
      expect(expected.length).toBeGreaterThan(1000);
      expect(await listing(nav(restored))).toEqual(expected);
      expect(await listing(nav(fresh))).toEqual(expected);
      reopened = await restart();
    }
    // The filtered new view read only the rows its filter can match.
    expect(table.narrowed).toBeGreaterThan(0);

    // A full-text clause narrows to the matches, joined in SQL.
    const narrowed = table.narrowed;
    const reads = table.fullReads;
    const stored = await textView(reopened, "name 1", "text");
    await stored.update();
    expect(table.fullReads).toBe(reads);
    expect(table.narrowed).toBeGreaterThan(narrowed);
    const memory = await textView(reopened, "name 1");
    await memory.update();
    const expected = await listing(nav(memory));
    expect(expected.length).toBeGreaterThan(50);
    expect(await listing(nav(stored))).toEqual(expected);
  }, 180000);
});
