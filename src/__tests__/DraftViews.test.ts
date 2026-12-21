/**
 * Views kept in SQLite in a draft (docs/drafts.md): the draft's view starts
 * as an SQL copy of the live view (`useSqlStorage(..., { copyFrom })`) and
 * then follows the draft incrementally. It must always equal a view built
 * from scratch over the draft: after draft edits, after live changes
 * arriving meanwhile, and with two drafts side by side.
 */
import { DatabaseSync } from "node:sqlite";

import { BaseMindooTenantFactory } from "../core/BaseMindooTenantFactory";
import { InMemoryContentAddressedStore } from "../core/appendonlystores/InMemoryContentAddressedStore";
import { InMemoryLocalCacheStore, type LocalCacheStore } from "../core/cache/LocalCacheStore";
import { CacheManager } from "../core/cache/CacheManager";
import { SqliteSummaryTable, type SummaryTable } from "../core/cache/SummaryTable";
import {
  StoreKind,
  type ContentAddressedStoreFactory,
  type CreateStoreResult,
  type MindooDB,
  type MindooTenant,
  type OpenStoreOptions,
} from "../core/types";
import { NodeCryptoAdapter } from "../node/crypto/NodeCryptoAdapter";
import { createNodeSqliteExecutor } from "../node/appendonlystores/sqlite/NodeSqliteStore";
import {
  ColumnSorting,
  TotalMode,
  VirtualViewColumn,
  VirtualViewFactory,
  type ViewNavigator,
} from "../core/indexing/virtualviews";
import { SqlViewIndex } from "../core/indexing/virtualviews/sql/SqlViewIndex";

class PersistentInMemoryStoreFactory implements ContentAddressedStoreFactory {
  readonly stores = new Map<string, CreateStoreResult>();
  createStore(dbId: string, options?: OpenStoreOptions): CreateStoreResult {
    let created = this.stores.get(dbId);
    if (!created) {
      created = {
        docStore: new InMemoryContentAddressedStore(dbId, StoreKind.docs, undefined, options),
        attachmentStore: new InMemoryContentAddressedStore(dbId, StoreKind.attachments, undefined, options),
      };
      this.stores.set(dbId, created);
    }
    return created;
  }
}

const columns = () => [
  VirtualViewColumn.category("stage", { sorting: ColumnSorting.ASCENDING }),
  VirtualViewColumn.sorted("title", ColumnSorting.ASCENDING),
  VirtualViewColumn.total("amount", TotalMode.SUM),
];

async function buildView(db: MindooDB) {
  const builder = VirtualViewFactory.createView();
  for (const column of columns()) builder.addColumn(column);
  return builder.withDB("crm", db).build();
}

async function listing(nav: ViewNavigator): Promise<string[]> {
  nav.expandAll();
  const out: string[] = [];
  if (await nav.gotoFirst()) {
    out.push(
      ...(await nav.readEntries({ count: 100000, includeCurrent: true })).map((e) =>
        e.isCategory()
          ? `[${String(e.getCategoryValue())}] ${e.getDescendantDocumentCount()} ${e.getTotalValue("amount")}`
          : `${e.getColumnValue("title")} ${e.getPositionStr()}`,
      ),
    );
  }
  return out;
}

describe("views kept in SQLite in a draft", () => {
  const crypto = new NodeCryptoAdapter();
  let tenant: MindooTenant;
  let viewSql: ReturnType<typeof createNodeSqliteExecutor>;

  beforeEach(async () => {
    const plain = new InMemoryLocalCacheStore();
    const sqlite = new DatabaseSync(":memory:");
    const table = new SqliteSummaryTable(createNodeSqliteExecutor(sqlite), { collation: "root" });
    viewSql = createNodeSqliteExecutor(new DatabaseSync(":memory:"));
    const cacheStore: LocalCacheStore & { getSummaryTable(): SummaryTable | null } = {
      get: (type, id) => plain.get(type, id),
      getMany: (type, ids) => plain.getMany(type, ids),
      put: (type, id, value) => plain.put(type, id, value),
      delete: (type, id) => plain.delete(type, id),
      list: (type) => plain.list(type),
      clear: () => plain.clear(),
      getSummaryTable: () => table,
    };
    const factory = new BaseMindooTenantFactory(new PersistentInMemoryStoreFactory(), crypto, undefined, cacheStore);
    tenant = (
      await factory.createTenant({
        tenantId: "draft-views",
        adminName: "CN=admin/O=views",
        adminPassword: "adminpw",
        userName: "CN=anna/O=views",
        userPassword: "userpw",
      })
    ).tenant;
    const t = tenant as any;
    if (t.cacheManager?.timer) clearTimeout(t.cacheManager.timer);
    t.cacheManager.disposed = true;
    t.cacheManager = new CacheManager(t.cacheManager.getStore(), { flushIntervalMs: 3_600_000 });
  }, 30000);

  afterEach(async () => {
    await (tenant as any).disposeCacheManager?.();
  });

  /** A SQL view of `db` under `viewId`, copied from `copyFrom` when given; with the number of rows it added. */
  async function sqlView(db: MindooDB, viewId: string, copyFrom?: string) {
    const view = await buildView(db);
    await view.useSqlStorage(viewSql, viewId, "v1", copyFrom ? { copyFrom } : {});
    let added = 0;
    view.onDidUpdate((stats) => {
      added += stats.addedCount;
    });
    return {
      view,
      update: async () => {
        await view.update();
        await view.sqlSettled();
      },
      added: () => added,
      list: () => listing(VirtualViewFactory.createNavigator(view).buildNavigator()),
    };
  }

  /** The same view built from scratch in memory. */
  async function rebuilt(db: MindooDB): Promise<string[]> {
    const view = await buildView(db);
    await view.update();
    return listing(VirtualViewFactory.createNavigator(view).buildNavigator());
  }

  it("copies the live view and keeps the copy exact through draft and live changes", async () => {
    const live = await tenant.openDB("crm");
    live.getSummaryStore!({ include: ["stage", "title", "amount"], indexes: [["stage"]] });
    const docs = await live.createDocuments(
      Array.from({ length: 60 }, (_, i) => ({
        initialValues: { title: `Deal ${String(i).padStart(2, "0")}`, stage: ["lead", "proposal", "won"][i % 3], amount: 100 + i },
      })),
    );
    const ids = docs.map((doc) => doc.getId());
    const liveView = await sqlView(live, "deals");
    await liveView.update();
    expect(liveView.added()).toBe(60);

    const a = await tenant.createDraft!({ label: "A" });
    const inA = await a.openDB("crm");
    await inA.changeDoc(await inA.getDocument(ids[0]), (d) => {
      d.getData().stage = "won";
    });
    await inA.changeDoc(await inA.getDocument(ids[1]), (d) => {
      d.getData().stage = "negotiation"; // a category only the draft has
    });
    await inA.deleteDocument(ids[2]); // "won" loses one
    for (const id of ids.filter((_, i) => i % 3 === 1 && i > 6).slice(0, 12)) await inA.deleteDocument(id).catch(() => undefined);
    await inA.createDocument({ initialValues: { title: "Deal new", stage: "lead", amount: 7 } });

    const draftViewId = SqlViewIndex.draftViewId("deals", a.id);
    const viewA = await sqlView(inA, draftViewId, "deals");
    await viewA.update();
    // Only what the draft changed was applied on top of the copy.
    expect(viewA.added()).toBeLessThan(10);
    expect(await viewA.list()).toEqual(await rebuilt(inA));
    // The live view is untouched.
    expect(await liveView.list()).toEqual(await rebuilt(live));
    expect(await liveView.list()).not.toEqual(await viewA.list());

    // Live changes arrive (one to a document the draft changed, one to another).
    await live.changeDoc(await live.getDocument(ids[0]), (d) => {
      d.getData().title = "Deal 00 renamed live";
    });
    await live.changeDoc(await live.getDocument(ids[5]), (d) => {
      d.getData().stage = "lead";
    });
    await inA.syncStoreChanges();
    await liveView.update();
    await viewA.update();
    expect(await viewA.list()).toEqual(await rebuilt(inA));
    expect(await liveView.list()).toEqual(await rebuilt(live));

    // A second draft has its own copy; neither sees the other.
    const b = await tenant.createDraft!({ label: "B" });
    const inB = await b.openDB("crm");
    await inB.changeDoc(await inB.getDocument(ids[3]), (d) => {
      d.getData().stage = "lost";
    });
    const viewB = await sqlView(inB, SqlViewIndex.draftViewId("deals", b.id), "deals");
    await viewB.update();
    expect(await viewB.list()).toEqual(await rebuilt(inB));
    await inA.changeDoc(await inA.getDocument(ids[4]), (d) => {
      d.getData().amount = 99999;
    });
    await viewA.update();
    await viewB.update();
    expect(await viewA.list()).toEqual(await rebuilt(inA));
    expect(await viewB.list()).toEqual(await rebuilt(inB));

    // Partial discard in A shows the live document again.
    await a.discard({ dbId: "crm", docIds: [ids[1]] });
    await viewA.update();
    expect(await viewA.list()).toEqual(await rebuilt(inA));

    // A restart of the draft's view resumes from its stored state (no new copy, only changes).
    const reopened = await sqlView(inA, draftViewId, "deals");
    await reopened.update();
    expect(reopened.added()).toBe(0);
    expect(await reopened.list()).toEqual(await rebuilt(inA));

    // After commit/discard the host drops the draft's view copies.
    await a.commit();
    await b.discard();
    expect((await SqlViewIndex.listViewIds(viewSql)).sort()).toEqual(["deals", draftViewId, SqlViewIndex.draftViewId("deals", b.id)].sort());
    expect(await SqlViewIndex.dropDraftViews(viewSql, a.id)).toBe(1);
    expect(await SqlViewIndex.dropDraftViews(viewSql, b.id)).toBe(1);
    expect(await SqlViewIndex.listViewIds(viewSql)).toEqual(["deals"]);
    await liveView.update();
    expect(await liveView.list()).toEqual(await rebuilt(live));
  }, 60000);

  it("builds from scratch when the live view has another version or none", async () => {
    const live = await tenant.openDB("crm");
    await live.createDocuments(Array.from({ length: 5 }, (_, i) => ({ initialValues: { title: `T${i}`, stage: "lead", amount: i } })));
    const draft = await tenant.createDraft!();
    const inDraft = await draft.openDB("crm");
    const fromNothing = await sqlView(inDraft, SqlViewIndex.draftViewId("missing", draft.id), "missing");
    await fromNothing.update();
    expect(fromNothing.added()).toBe(5);
    expect(await fromNothing.list()).toEqual(await rebuilt(inDraft));
  }, 30000);
});
