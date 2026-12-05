/**
 * The rows a document makes (viewRows.ts), ordered by their keys, are the
 * documents of the view tree in tree order: categories, multi-value and
 * backslash categories, directions and ties included.
 */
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
import { computeViewRows, viewRowLayout } from "../core/indexing/virtualviews/viewRows";
import { conformanceDocs } from "./_helpers/asyncNavigatorConformance";

function treeOrder(columns: VirtualViewColumn[], docs: ReturnType<typeof conformanceDocs>) {
  const view = new VirtualView(columns);
  const change = new VirtualViewDataChange("o");
  for (const doc of docs) change.addEntry(doc.docId, doc.values);
  view.applyChanges(change);
  const cursor = new VirtualViewTreeCursor(view, view.getRoot(), WithCategories.NO, WithDocuments.YES);
  cursor.expandAll();
  const order: string[] = [];
  if (cursor.gotoFirst()) {
    do {
      const entry = cursor.getCurrentEntry();
      if (entry) order.push(`${entry.getCategoryPath().map(String).join("/")}|${entry.docId}`);
    } while (cursor.gotoNext());
  }
  return order;
}

function rowOrder(columns: VirtualViewColumn[], docs: ReturnType<typeof conformanceDocs>) {
  const layout = viewRowLayout(columns, "root");
  const rows = docs.flatMap((doc) => computeViewRows(layout, "o", doc.docId, doc.values)!);
  rows.sort((a, b) => (a.categoryKey < b.categoryKey ? -1 : a.categoryKey > b.categoryKey ? 1 : a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0));
  return rows.map((row) => `${row.categories.map((c) => String(c.value)).join("/")}|${row.docId}`);
}

describe("view rows", () => {
  const docs = conformanceDocs(400, 3).map((doc, i) => ({
    ...doc,
    values: { ...doc.values, path: i % 9 === 0 ? `Projekt\\${["Alpha", "beta", ""][i % 3]}` : i % 4 === 0 ? ["X", "Y"] : "Z" },
  }));

  it("follow the tree order with categories in both directions", () => {
    for (const [firstDir, secondDir, sortDir] of [
      [ColumnSorting.ASCENDING, ColumnSorting.DESCENDING, ColumnSorting.ASCENDING],
      [ColumnSorting.DESCENDING, ColumnSorting.ASCENDING, ColumnSorting.DESCENDING],
    ]) {
      const columns = [
        VirtualViewColumn.category("folder", { sorting: firstDir }),
        VirtualViewColumn.category("year", { sorting: secondDir }),
        VirtualViewColumn.sorted("subject", sortDir),
        VirtualViewColumn.sorted("amount", ColumnSorting.DESCENDING),
      ];
      expect(rowOrder(columns, docs)).toEqual(treeOrder(columns, docs));
    }
  });

  it("follow backslash categories and views without categories", () => {
    const nested = [
      VirtualViewColumn.category("path", { sorting: ColumnSorting.ASCENDING }),
      VirtualViewColumn.sorted("subject", ColumnSorting.ASCENDING),
    ];
    expect(rowOrder(nested, docs)).toEqual(treeOrder(nested, docs));
    const flat = [VirtualViewColumn.sorted("subject", ColumnSorting.DESCENDING), VirtualViewColumn.total("amount", TotalMode.SUM)];
    expect(rowOrder(flat, docs)).toEqual(treeOrder(flat, docs));
  });
});
