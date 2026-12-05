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
      // A few re-evaluated documents, not a rescan of all 40.
      expect(added).toBeLessThan(10);
      expect(await listing(VirtualViewFactory.createNavigator(restarted).buildNavigator())).toEqual(await listing(memNav()));
    }, 120000);
  }
});
