/**
 * Bench (opt-in: SQL_VIEW_BENCH=250000): a large view in SQLite against the
 * same view in memory. Build time, heap, first page, a page deep inside,
 * a jump to a position, and a change batch.
 */
import { DatabaseSync } from "node:sqlite";

import {
  VirtualView,
  VirtualViewDataChange,
  VirtualViewNavigator,
  WithCategories,
  WithDocuments,
} from "../core/indexing/virtualviews";
import { viewRowLayout } from "../core/indexing/virtualviews/viewRows";
import { SqlViewIndex } from "../core/indexing/virtualviews/sql/SqlViewIndex";
import { SqlViewNavigator } from "../core/indexing/virtualviews/sql/SqlViewNavigator";
import { createNodeSqliteExecutor } from "../node/appendonlystores/sqlite/NodeSqliteStore";
import { conformanceColumns, conformanceDocs } from "./_helpers/asyncNavigatorConformance";

const N = Number(process.env.SQL_VIEW_BENCH ?? 0);
const maybe = N > 0 ? it : it.skip;

const heapMB = () => {
  (globalThis as { gc?: () => void }).gc?.();
  return Math.round(process.memoryUsage().heapUsed / 1048576);
};

async function time<T>(work: () => Promise<T> | T): Promise<[T, number]> {
  const t = performance.now();
  const result = await work();
  return [result, Math.round(performance.now() - t)];
}

describe("SQL view bench", () => {
  maybe(`${N} documents`, async () => {
    const docs = conformanceDocs(N, 1);
    const results: Record<string, unknown> = { documents: N };

    const heap0 = heapMB();
    const view = new VirtualView(conformanceColumns());
    const [, treeBuild] = await time(() => {
      for (let i = 0; i < docs.length; i += 5000) {
        const change = new VirtualViewDataChange("o");
        for (const doc of docs.slice(i, i + 5000)) change.addEntry(doc.docId, doc.values);
        view.applyChanges(change);
      }
    });
    results.tree = { buildMs: treeBuild, heapMB: heapMB() - heap0 };

    const dir = require("fs").mkdtempSync(require("path").join(require("os").tmpdir(), "sqlview-"));
    const db = new DatabaseSync(require("path").join(dir, "view.db"));
    db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
    const sql = createNodeSqliteExecutor(db);
    const index = new SqlViewIndex(sql, "bench", viewRowLayout(conformanceColumns(), "root"));
    const heap1 = heapMB();
    const [, sqlBuild] = await time(async () => {
      for (let i = 0; i < docs.length; i += 5000) {
        await index.applyChanges({ origin: "o", removals: [], additions: docs.slice(i, i + 5000) });
      }
    });
    results.sql = { buildMs: sqlBuild, heapMB: heapMB() - heap1, fileMB: Math.round(require("fs").statSync(require("path").join(dir, "view.db")).size / 1048576) };

    const treeNav = new VirtualViewNavigator(view, view.getRoot(), WithCategories.YES, WithDocuments.YES);
    const sqlNav = new SqlViewNavigator(index, sql);
    for (const nav of [treeNav, sqlNav]) nav.expandAll();
    const page = async (nav: VirtualViewNavigator | SqlViewNavigator) => {
      const [, first] = await time(async () => {
        await nav.gotoFirst();
        return nav.readEntries({ count: 200 });
      });
      const [, deepJump] = await time(() => nav.gotoPos("3.2"));
      const [, deepPage] = await time(() => nav.readEntries({ count: 200 }));
      const [, lastPage] = await time(async () => {
        await nav.gotoLast();
        return nav.readEntries({ count: 200, backwards: true });
      });
      return { firstPageMs: first, gotoPosMs: deepJump, pageAfterJumpMs: deepPage, lastPageBackwardsMs: lastPage };
    };
    results.treeNav = await page(treeNav);
    results.sqlNav = await page(sqlNav);

    const changed = conformanceDocs(500, 77).map((doc, i) => ({ ...doc, docId: docs[i * 13].docId }));
    const [, sqlChange] = await time(() => index.applyChanges({ origin: "o", removals: [], additions: changed }));
    const [, treeChange] = await time(() => {
      const change = new VirtualViewDataChange("o");
      for (const doc of changed) change.addEntry(doc.docId, doc.values);
      view.applyChanges(change);
    });
    results.change500 = { treeMs: treeChange, sqlMs: sqlChange };

    console.log("SQL_VIEW_BENCH", JSON.stringify(results));
    db.close();
  }, 3_600_000);
});
