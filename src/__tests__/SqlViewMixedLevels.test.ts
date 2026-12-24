/**
 * Categories with documents next to sub-categories (values "A" and "A\\B"
 * in the last category column) in a view kept in SQLite: the navigator moves,
 * pages, selects and counts positions exactly like the tree cursor.
 */
import { DatabaseSync } from "node:sqlite";

import { VirtualViewFactory, type ViewEntry } from "../core/indexing/virtualviews";
import { createNodeSqliteExecutor } from "../node/appendonlystores/sqlite/NodeSqliteStore";
import { buildConformanceView, contractDocs, describeAsyncNavigatorConformance, snapshotViewEntry } from "./_helpers/asyncNavigatorConformance";
import { MIXED_VARIANTS, storedBackend } from "./_helpers/sqlViewBackend";

const localExecutor = () => createNodeSqliteExecutor(new DatabaseSync(":memory:"));

for (const { label, variant } of MIXED_VARIANTS) {
  describe(`SqlViewNavigator with documents next to sub-categories (${label})`, () => {
    describeAsyncNavigatorConformance((docs) => storedBackend(localExecutor(), docs, variant), variant);
  });

  describe(`SqlViewMergedNavigator with documents next to sub-categories (${label})`, () => {
    // Documents in one category only: which copy of a document in several is returned is not part of the contract.
    const docs = contractDocs()
      .map(variant.mapDoc)
      .filter((doc) => !Array.isArray(doc.values.folder) && !Array.isArray(doc.values.year));
    const snap = (entry: ViewEntry | null) => (entry ? snapshotViewEntry(entry) : null);

    it("merges the documents of the categories and of their sub-categories like the tree", async () => {
      const { view } = await storedBackend(localExecutor(), docs, variant);
      const paths = [["Inbox", "2022"], ["Archiv"], ["Projekte", "Alpha"]];
      const own = VirtualViewFactory.createMergedViewNavigator(view, paths);
      const tree = VirtualViewFactory.createMergedNavigator(buildConformanceView(docs, variant), paths);
      const read = async (entries: AsyncGenerator<ViewEntry>) => {
        const out = [];
        for await (const entry of entries) out.push(snapshotViewEntry(entry));
        return out;
      };
      const forward = await read(tree.entriesForward());
      expect(forward.length).toBeGreaterThan(40);
      expect(await read(own.entriesForward())).toEqual(forward);
      expect(await read(own.entriesBackward())).toEqual([...forward].reverse());
      expect(await own.countDocuments()).toBe(forward.length);
      expect(await own.getDocumentCountUpperBound()).toBe(await tree.getDocumentCountUpperBound());
      // Positions as paging tokens.
      for (const { position } of forward.filter((_, i) => i % 9 === 4)) {
        for (const step of ["gotoNext", "gotoPrev"] as const) {
          expect(await own.gotoPos(position)).toBe(await tree.gotoPos(position));
          expect(await own[step]()).toBe(await tree[step]());
          expect(snap(await own.getCurrentEntry())).toEqual(snap(await tree.getCurrentEntry()));
        }
      }
    });
  });
}
