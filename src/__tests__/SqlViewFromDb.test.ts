/**
 * A view of a database kept in SQLite: built from the summary buffer and
 * from documents, kept up to date on changes and deletions, and resumed
 * after a restart from the cursors stored with it (only changes are read).
 */
import { DatabaseSync } from "node:sqlite";

import type { MindooDB, MindooDoc } from "../core/types";
import {
  ColumnSorting,
  TotalMode,
  VirtualViewColumn,
  VirtualViewFactory,
  type ViewNavigator,
} from "../core/indexing/virtualviews";
import { viewRowLayout } from "../core/indexing/virtualviews/viewRows";
import { SqlViewIndex } from "../core/indexing/virtualviews/sql/SqlViewIndex";
import { createNodeSqliteExecutor } from "../node/appendonlystores/sqlite/NodeSqliteStore";
import { createWitnessingTenant } from "./_helpers/witnessingTenant";

const columns = () => [
  VirtualViewColumn.category("dept", { sorting: ColumnSorting.ASCENDING }),
  VirtualViewColumn.sorted("name", ColumnSorting.ASCENDING),
  VirtualViewColumn.total("salary", TotalMode.SUM),
];

async function listing(nav: ViewNavigator): Promise<string[]> {
  nav.expandAll();
  const out: string[] = [];
  if (await nav.gotoFirst()) {
    out.push(...(await nav.readEntries({ count: 100000, includeCurrent: true })).map((e) =>
      e.isCategory() ? `[${String(e.getCategoryValue())}] ${e.getDescendantDocumentCount()} ${e.getTotalValue("salary")}` : `${e.getColumnValue("name")}`,
    ));
  }
  return out;
}

async function buildView(db: MindooDB, useFullDocuments: boolean) {
  const builder = VirtualViewFactory.createView();
  for (const column of columns()) builder.addColumn(column);
  return builder.withDB("main", db, undefined, { useFullDocuments }).build();
}

describe("views of a database kept in SQLite", () => {
  for (const useFullDocuments of [false, true]) {
    it(`match the in-memory view and resume after a restart (${useFullDocuments ? "documents" : "summary"})`, async () => {
      const ctx = await createWitnessingTenant(`tenant-sqlview-${useFullDocuments}`);
      const db = await ctx.tenant.openDB("people");
      const names = ["Ärger", "Bob", "Alice", "Zoë", "Müller", "Mueller", "Dora", "Emil"];
      const docs: MindooDoc[] = [];
      for (let i = 0; i < 40; i++) {
        const doc = await db.createDocument();
        await db.changeDoc(doc, (d) => {
          Object.assign(d.getData(), { name: `${names[i % names.length]} ${i}`, dept: ["Sales", "Engineering", "Support"][i % 3], salary: 10 + i });
        });
        docs.push(doc);
      }
      const sql = createNodeSqliteExecutor(new DatabaseSync(":memory:"));
      const memory = await buildView(db, useFullDocuments);
      const stored = await buildView(db, useFullDocuments);
      await stored.useSqlIndex(new SqlViewIndex(sql, "people-view", viewRowLayout(columns(), "root")));
      await memory.update();
      await stored.update();
      const memNav = () => VirtualViewFactory.createNavigator(memory).buildNavigator();
      const sqlNav = () => VirtualViewFactory.createNavigator(stored).buildNavigator();
      expect(await listing(sqlNav())).toEqual(await listing(memNav()));
      expect((await listing(sqlNav())).length).toBe(43);

      // Change, move to another category, delete.
      await db.changeDoc(await db.getDocument(docs[0].getId()), (d) => {
        d.getData().name = "Aaron";
      });
      await db.changeDoc(await db.getDocument(docs[1].getId()), (d) => {
        d.getData().dept = "Board";
      });
      await db.deleteDocument(docs[2].getId());
      await memory.update();
      await stored.update();
      expect(await listing(sqlNav())).toEqual(await listing(memNav()));

      // Restart: a new view on the same SQLite data reads only what changed since.
      await db.changeDoc(await db.getDocument(docs[3].getId()), (d) => {
        d.getData().salary = 1000;
      });
      const restarted = await buildView(db, useFullDocuments);
      await restarted.useSqlIndex(new SqlViewIndex(sql, "people-view", viewRowLayout(columns(), "root")));
      let added = 0;
      restarted.onDidUpdate((stats) => {
        added += stats.addedCount;
      });
      await restarted.update();
      await memory.update();
      // Only the changed document is read again.
      expect(added).toBe(1);
      expect(await listing(VirtualViewFactory.createNavigator(restarted).buildNavigator())).toEqual(await listing(memNav()));
    }, 120000);
  }

  it("are stored under an id and version, rebuilt when the version changes, and dropped", async () => {
    const ctx = await createWitnessingTenant("tenant-sqlview-storage");
    const db = await ctx.tenant.openDB("people");
    for (let i = 0; i < 12; i++) {
      const doc = await db.createDocument();
      await db.changeDoc(doc, (d) => {
        Object.assign(d.getData(), { name: `Person ${i}`, dept: ["Sales", "Support"][i % 2], salary: i });
      });
    }
    const sql = createNodeSqliteExecutor(new DatabaseSync(":memory:"));
    const open = async (version: string) => {
      const view = await buildView(db, false);
      await view.useSqlStorage(sql, "people", version);
      let added = 0;
      view.onDidUpdate((stats) => {
        added += stats.addedCount;
      });
      await view.update();
      await view.sqlSettled();
      return { view, added };
    };
    const first = await open("v1");
    expect(first.view.isSqlBacked()).toBe(true);
    expect(first.added).toBe(12);
    const listed = await listing(VirtualViewFactory.createNavigator(first.view).buildNavigator());
    expect(listed).toHaveLength(14);

    // Same version: resumes, nothing re-read.
    expect((await open("v1")).added).toBe(0);
    // New version: the stored view is dropped and built again.
    const rebuilt = await open("v2");
    expect(rebuilt.added).toBe(12);
    expect(await listing(VirtualViewFactory.createNavigator(rebuilt.view).buildNavigator())).toEqual(listed);

    expect(await SqlViewIndex.listViewIds(sql)).toEqual(["people"]);
    await rebuilt.view.getSqlIndex()!.drop();
    expect(await SqlViewIndex.listViewIds(sql)).toEqual([]);
  }, 120000);

  for (const kept of ["memory", "sqlite"] as const) {
    it(`build in batches, stop, and resume where they stopped (${kept})`, async () => {
      const ctx = await createWitnessingTenant(`tenant-sqlview-resume-${kept}`);
      const db = await ctx.tenant.openDB("people");
      for (let i = 0; i < 300; i++) {
        const doc = await db.createDocument();
        await db.changeDoc(doc, (d) => {
          Object.assign(d.getData(), { name: `Person ${i}`, dept: ["Sales", "Support", "Board"][i % 3], salary: i });
        });
      }
      const sql = createNodeSqliteExecutor(new DatabaseSync(":memory:"));
      const open = async () => {
        const view = await buildView(db, false);
        if (kept === "sqlite") await view.useSqlStorage(sql, "people", "v1");
        let added = 0;
        view.onDidUpdate((stats) => {
          added += stats.addedCount;
        });
        return { view, added: () => added };
      };
      const rowProgress = (origin: string) => origin !== "summary";

      // First run: stop after two batches of 50.
      const first = await open();
      const seen: Array<{ processed: number; total: number }> = [];
      await first.view.update({
        applyBatchSize: 50,
        onProgress: ({ processed, total, origin }) => {
          if (!rowProgress(origin)) return;
          seen.push({ processed, total });
          return seen.length < 2;
        },
      });
      expect(seen).toEqual([
        { processed: 50, total: 300 },
        { processed: 100, total: 300 },
      ]);
      expect(first.added()).toBe(100);

      // Resume: in the same view, or (SQLite) in a new one after a restart.
      const resumed = kept === "sqlite" ? await open() : first;
      const before = resumed.added();
      const totals: number[] = [];
      await resumed.view.update({
        applyBatchSize: 50,
        onProgress: ({ total, origin }) => {
          if (rowProgress(origin)) totals.push(total);
        },
      });
      expect(resumed.added() - before).toBe(200);
      expect(totals[totals.length - 1]).toBe(200);

      const fresh = await buildView(db, false);
      await fresh.update();
      const nav = (view: typeof fresh) => VirtualViewFactory.createNavigator(view).buildNavigator();
      expect(await listing(nav(resumed.view))).toEqual(await listing(nav(fresh)));
      expect((await listing(nav(fresh))).length).toBe(303);
    }, 300000);
  }
});
