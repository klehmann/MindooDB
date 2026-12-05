/**
 * A view kept in SQLite (SqlViewIndex) holds the same categories, counts,
 * totals and document order as the view tree, after building and after
 * changes and removals.
 */
import { DatabaseSync } from "node:sqlite";

import {
  ColumnSorting,
  TotalMode,
  VirtualView,
  VirtualViewColumn,
  VirtualViewDataChange,
  WithCategories,
  WithDocuments,
} from "../core/indexing/virtualviews";
import { VirtualViewTreeCursor } from "../core/indexing/virtualviews/VirtualViewTreeCursor";
import { viewRowLayout } from "../core/indexing/virtualviews/viewRows";
import { SqlViewIndex } from "../core/indexing/virtualviews/sql/SqlViewIndex";
import { createNodeSqliteExecutor } from "../node/appendonlystores/sqlite/NodeSqliteStore";
import { conformanceDocs, type ConformanceDoc } from "./_helpers/asyncNavigatorConformance";

const columns = () => [
  VirtualViewColumn.category("folder", { sorting: ColumnSorting.ASCENDING }),
  VirtualViewColumn.category("year", { sorting: ColumnSorting.DESCENDING }),
  VirtualViewColumn.sorted("subject", ColumnSorting.ASCENDING),
  VirtualViewColumn.total("amount", TotalMode.SUM),
];

function treeSummary(view: VirtualView) {
  const cursor = new VirtualViewTreeCursor(view, view.getRoot(), WithCategories.YES, WithDocuments.YES);
  cursor.expandAll();
  const categories: unknown[] = [];
  const documents: string[] = [];
  if (cursor.gotoFirst()) {
    do {
      const entry = cursor.getCurrentEntry()!;
      if (entry.isCategory()) {
        categories.push({
          path: entry.getCategoryPath().map((v) => (v === null ? "∅" : String(v))).join("/"),
          childCategoryCount: entry.getChildCategoryCount(),
          childDocumentCount: entry.getChildDocumentCount(),
          descendantCategoryCount: entry.getDescendantCategoryCount(),
          descendantDocumentCount: entry.getDescendantDocumentCount(),
          amount: Math.round((entry.getTotalValue("amount") ?? 0) * 1000) / 1000,
        });
      } else {
        documents.push(`${entry.getCategoryPath().map(String).join("/")}|${entry.docId}`);
      }
    } while (cursor.gotoNext());
  }
  const root = view.getRoot();
  return {
    categories,
    documents,
    root: [root.getChildCategoryCount(), root.getChildDocumentCount(), root.getDescendantCategoryCount(), root.getDescendantDocumentCount()],
  };
}

async function sqlSummary(index: SqlViewIndex) {
  const byKey = new Map((await index.listCategories()).map((c) => [c.key, c]));
  const pathOf = (key: string): unknown[] => {
    const path: unknown[] = [];
    for (let category = byKey.get(key); category; category = byKey.get(category.parentKey)) path.unshift(category.value);
    return path;
  };
  const categories = (await index.listCategories()).map((c) => ({
    path: pathOf(c.key).map((v) => (v === null ? "∅" : String(v))).join("/"),
    childCategoryCount: c.childCategoryCount,
    childDocumentCount: c.childDocumentCount,
    descendantCategoryCount: c.descendantCategoryCount,
    descendantDocumentCount: c.descendantDocumentCount,
    amount: Math.round((c.totals.amount ?? 0) * 1000) / 1000,
  }));
  const documents = (await index.listRows()).map((r) => `${pathOf(r.categoryKey).map(String).join("/")}|${r.docId}`);
  const root = (await index.getCategory(""))!;
  return {
    categories,
    documents,
    root: [root.childCategoryCount, root.childDocumentCount, root.descendantCategoryCount, root.descendantDocumentCount],
  };
}

function apply(view: VirtualView, removals: string[], additions: ConformanceDoc[]) {
  const change = new VirtualViewDataChange("o");
  for (const id of removals) change.removeEntry(id);
  for (const doc of additions) change.addEntry(doc.docId, doc.values);
  view.applyChanges(change);
}

describe("SqlViewIndex", () => {
  it("builds and maintains the same categories, counts, totals and order as the tree", async () => {
    const view = new VirtualView(columns());
    const index = new SqlViewIndex(createNodeSqliteExecutor(new DatabaseSync(":memory:")), "v1", viewRowLayout(columns(), "root"));
    const docs = conformanceDocs(300, 5);

    apply(view, [], docs);
    await index.applyChanges({ origin: "o", removals: [], additions: docs });
    expect(await sqlSummary(index)).toEqual(treeSummary(view));

    // Change a third, remove a tenth, add new ones.
    const changed = conformanceDocs(100, 9).map((doc, i) => ({ ...doc, docId: docs[i * 3].docId }));
    const removed = docs.filter((_, i) => i % 10 === 1).map((doc) => doc.docId);
    const fresh = conformanceDocs(40, 11).map((doc, i) => ({ ...doc, docId: `n${i}` }));
    apply(view, removed, [...changed, ...fresh]);
    await index.applyChanges({ origin: "o", removals: removed, additions: [...changed, ...fresh] });
    expect(await sqlSummary(index)).toEqual(treeSummary(view));

    // Empty the view: no categories left, root counts at zero.
    const all = [...new Set([...docs.map((d) => d.docId), ...fresh.map((d) => d.docId)])];
    apply(view, all, []);
    await index.applyChanges({ origin: "o", removals: all, additions: [] });
    expect(await sqlSummary(index)).toEqual(treeSummary(view));
    expect((await sqlSummary(index)).categories).toEqual([]);
  });

  it("keeps dates as dates in the column values", async () => {
    const index = new SqlViewIndex(createNodeSqliteExecutor(new DatabaseSync(":memory:")), "v2", viewRowLayout(columns(), "root"));
    const when = new Date(Date.UTC(2026, 11, 5));
    await index.applyChanges({ origin: "o", removals: [], additions: [{ docId: "a", values: { folder: "X", year: 2026, subject: "s", when } }] });
    const [row] = await index.listRows();
    expect(row.values.when).toEqual(when);
  });
});
