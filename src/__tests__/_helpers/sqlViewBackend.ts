/** Views kept in SQLite for the navigator contract: stored as applications do it, locally or over SQL RPC. */
import { DatabaseSync } from "node:sqlite";

import { RpcSqliteExecutor, SqlRpcServer, type SqlRpcClientTransport, type SqlRpcRequest } from "../../core/appendonlystores/rpc/SqlRpc";
import type { SqliteExecutor } from "../../core/appendonlystores/sqlite/SqliteDriver";
import { CategorizationStyle, ColumnSorting, VirtualView, VirtualViewDataChange } from "../../core/indexing/virtualviews";
import { SQL_VIEW_READ_ENTRIES_V1 } from "../../core/indexing/virtualviews/sql/SqlViewNavigator";
import { createNodeSqliteExecutor } from "../../node/appendonlystores/sqlite/NodeSqliteStore";
import { additionsByOrigin, mixedLevelsVariant, type ConformanceDoc, type ConformanceVariant, type NavigatorBackend } from "./asyncNavigatorConformance";

/**
 * A bridge in one process: JSON both ways. `oldServer`: "none" answers like
 * a server without procedures, "v1" like one that only knows the first
 * version of the page procedure.
 */
export function bridge(db: DatabaseSync, oldServer?: "none" | "v1") {
  const server = new SqlRpcServer({
    openDatabase: async () => createNodeSqliteExecutor(db),
    bytes: { take: async () => null, offer: async () => undefined },
  });
  const calls: SqlRpcRequest[] = [];
  const transport: SqlRpcClientTransport = {
    call: async (request) => {
      const sent = JSON.parse(JSON.stringify(request)) as SqlRpcRequest;
      calls.push(sent);
      const call = sent.ops.find((op) => op.op === "call");
      if (call && oldServer === "none") return { results: [], error: { index: 0, message: "SQL RPC: unknown op call" } };
      if (call && oldServer === "v1" && call.sql !== SQL_VIEW_READ_ENTRIES_V1) {
        return { results: [], error: { index: 0, message: `SQL RPC: unknown procedure ${call.sql}` } };
      }
      return JSON.parse(JSON.stringify(await server.handle(sent)));
    },
    sendBytes: async () => undefined,
    receiveBytes: async () => new Uint8Array(),
  };
  return { executor: new RpcSqliteExecutor(transport, { scope: "s", connection: "views" }), calls };
}

/** A stored view of `variant` as applications make it: `useSqlStorage`, then changes through the view. */
export async function storedBackend(executor: SqliteExecutor, docs: ConformanceDoc[], variant: ConformanceVariant): Promise<NavigatorBackend> {
  const view = await new VirtualView(variant.columns).setCategorizationStyle(variant.style).useSqlStorage(executor, "stored", "1");
  const apply: NavigatorBackend["apply"] = async (change) => {
    const data = new VirtualViewDataChange(change.origin);
    for (const docId of change.removals) data.removeEntry(docId);
    for (const doc of change.additions) data.addEntry(doc.docId, doc.values);
    view.applyChanges(data);
    await view.sqlSettled();
  };
  for (const change of additionsByOrigin(docs)) await apply(change);
  return { view, apply };
}

/** Both orders of documents and sub-categories, with opposite category and document sorting. */
export const MIXED_VARIANTS = [CategorizationStyle.DOCUMENT_THEN_CATEGORY, CategorizationStyle.CATEGORY_THEN_DOCUMENT].flatMap((style) =>
  [
    [ColumnSorting.ASCENDING, ColumnSorting.DESCENDING],
    [ColumnSorting.DESCENDING, ColumnSorting.ASCENDING],
  ].map(([year, subject]) => ({ label: `${style}, year ${year}, subject ${subject}`, variant: mixedLevelsVariant(style, year, subject) })),
);
