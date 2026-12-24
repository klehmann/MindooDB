/**
 * A reader's position in the summary (or the filing index) across restarts:
 * a restart without changes must not make it rebuild, a run whose sequence
 * numbers were lost must.
 */
import { DatabaseSync } from "node:sqlite";

import type { MindooDB } from "../core/types";
import { FilingIndex } from "../core/filing";
import type { CacheManager } from "../core/cache/CacheManager";
import { InMemoryLocalCacheStore, type LocalCacheStore } from "../core/cache/LocalCacheStore";
import { DocumentSummaryStore } from "../core/indexing/summary/DocumentSummaryStore";
import { SummaryVirtualViewDataProvider } from "../core/indexing/summary/SummaryVirtualViewDataProvider";
import { ColumnSorting, VirtualViewFactory } from "../core/indexing/virtualviews";
import { createNodeSqliteExecutor } from "../node/appendonlystores/sqlite/NodeSqliteStore";
import { createWitnessingTenant } from "./_helpers/witnessingTenant";

/** Saves nothing by itself: the tests decide which run gets that far. */
function passiveManager(cache: LocalCacheStore): CacheManager {
  return { getStore: () => cache, register: () => {}, deregister: async () => {}, markDirty: () => {} } as unknown as CacheManager;
}

async function createDoc(db: MindooDB, name: string): Promise<string> {
  const doc = await db.createDocument();
  await db.changeDoc(doc, (d) => {
    Object.assign(d.getData(), { name });
  });
  return doc.getId();
}

async function rename(db: MindooDB, docId: string, name: string): Promise<void> {
  await db.changeDoc(await db.getDocument(docId), (d) => {
    d.getData().name = name;
  });
}

describe("a stored view across restarts", () => {
  let db: MindooDB;
  let cache: InMemoryLocalCacheStore;
  let sql: ReturnType<typeof createNodeSqliteExecutor>;

  beforeEach(async () => {
    db = await (await createWitnessingTenant("tenant-summary-restart")).tenant.openDB("people");
    cache = new InMemoryLocalCacheStore();
    sql = createNodeSqliteExecutor(new DatabaseSync(":memory:"));
  }, 30000);

  /** One run of an app: open the view, bring it up to date, and end (or crash before the summary is saved). */
  async function run(options: { crash?: boolean; during?: Array<() => Promise<void>> } = {}): Promise<{ written: number; names: unknown[] }> {
    const summary = new DocumentSummaryStore(db);
    summary.attachCache(passiveManager(cache), "people");
    const view = await VirtualViewFactory.createView()
      .addSortedColumn("name", ColumnSorting.ASCENDING)
      .withDataProvider(new SummaryVirtualViewDataProvider({ origin: "main", summary }))
      .build();
    await view.useSqlStorage(sql, "people", "v1");
    let written = 0;
    view.onDidUpdate((stats) => {
      written += stats.addedCount + stats.removedCount;
    });
    await view.update();
    for (const change of options.during ?? []) {
      await change();
      await view.update();
    }
    if (!options.crash) await summary.flushToCache(cache, { force: true });
    const nav = VirtualViewFactory.createNavigator(view).buildNavigator();
    const entries = (await nav.gotoFirst()) ? await nav.readEntries({ count: 1000, includeCurrent: true }) : [];
    return { written, names: entries.map((entry) => entry.getColumnValue("name")) };
  }

  it("reads nothing again without changes, however often it restarts", async () => {
    const ids = [];
    for (const name of ["a", "b", "c", "d"]) ids.push(await createDoc(db, name));
    expect(await run()).toEqual({ written: 4, names: ["a", "b", "c", "d"] });
    // More restarts than the summary keeps lost ranges for.
    for (let i = 0; i < 25; i++) expect((await run()).written).toBe(0);
    await rename(db, ids[1], "b2");
    expect(await run()).toEqual({ written: 1, names: ["a", "b2", "c", "d"] });
    await db.deleteDocument(ids[0]);
    expect(await run()).toEqual({ written: 1, names: ["b2", "c", "d"] });
    expect((await run()).written).toBe(0);
  }, 120000);

  it("works for an empty database", async () => {
    for (let i = 0; i < 3; i++) expect(await run()).toEqual({ written: 0, names: [] });
    await createDoc(db, "a");
    expect(await run()).toEqual({ written: 1, names: ["a"] });
    expect((await run()).written).toBe(0);
  }, 60000);

  it("shows every document after runs that ended before the summary was saved", async () => {
    const ids: string[] = [];
    for (const name of ["a", "b", "c", "d"]) ids.push(await createDoc(db, name));
    await run();
    await run();
    // The view saw two writes under numbers that were never saved. The next
    // run counts the same document once, so its numbers mean something else.
    await run({
      crash: true,
      during: [() => rename(db, ids[0], "a2"), () => rename(db, ids[0], "a3")],
    });
    await createDoc(db, "e");
    const after = await run();
    expect(after.names).toEqual(["a3", "b", "c", "d", "e"]);
    expect(after.written).toBeGreaterThanOrEqual(5); // built again
    expect((await run()).written).toBe(0);
  }, 60000);
});

describe("the filing index across restarts", () => {
  it("reports nothing without changes, and what changed otherwise", async () => {
    const db = await (await createWitnessingTenant("tenant-filing-restart")).tenant.openDB("mail");
    const filing = db.filing!("mail");
    await filing.add("doc_1", "inbox");
    await filing.add("doc_2", "inbox");
    const idPrefix = (await filing.getIndex()).getCachePrefix().split("/").pop()!;
    const cache = new InMemoryLocalCacheStore();
    const start = async () => {
      const index = new FilingIndex(db, "mail", idPrefix);
      index.attachCache(passiveManager(cache), "filing-restart");
      await index.update();
      await index.flushToCache(cache);
      return index;
    };
    let position = (await start()).getPosition();
    for (let i = 0; i < 25; i++) {
      const index = await start();
      const changes = index.changesSince(position);
      expect(changes.refs).toEqual(new Set());
      position = index.getPosition();
    }
    await filing.add("doc_1", "done");
    const changes = (await start()).changesSince(position);
    expect([...(changes.refs as Set<string>)]).toEqual([`${db.getTenant().getId()}/mail/doc_1`]);
  }, 60000);
});
