/**
 * The navigator over a view kept in SQLite moves exactly like the tree
 * cursor (the conformance checks of the in-memory navigator).
 */
import { DatabaseSync } from "node:sqlite";

import { viewRowLayout } from "../core/indexing/virtualviews/viewRows";
import { SqlViewIndex } from "../core/indexing/virtualviews/sql/SqlViewIndex";
import { SqlViewNavigator } from "../core/indexing/virtualviews/sql/SqlViewNavigator";
import { createNodeSqliteExecutor } from "../node/appendonlystores/sqlite/NodeSqliteStore";
import { CONFORMANCE_ORIGIN, conformanceColumns, describeAsyncNavigatorConformance } from "./_helpers/asyncNavigatorConformance";

describe("SqlViewNavigator conformance", () => {
  let n = 0;
  describeAsyncNavigatorConformance(async (docs, options) => {
    const sql = createNodeSqliteExecutor(new DatabaseSync(":memory:"));
    const index = new SqlViewIndex(sql, `view${++n}`, viewRowLayout(conformanceColumns(), "root"));
    await index.applyChanges({ origin: CONFORMANCE_ORIGIN, removals: [], additions: docs });
    return new SqlViewNavigator(index, sql, options);
  });
});
