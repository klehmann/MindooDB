/**
 * The navigator contract over SQL RPC, where pages are read next to SQLite:
 * views with documents next to sub-categories, and older clients and servers.
 */
import { DatabaseSync } from "node:sqlite";

import { RpcSqliteExecutor } from "../core/appendonlystores/rpc/SqlRpc";
import { SQL_VIEW_READ_ENTRIES, SQL_VIEW_READ_ENTRIES_V1 } from "../core/indexing/virtualviews/sql/SqlViewNavigator";
import {
  buildNavigator,
  contractDocs,
  describeAsyncNavigatorConformance,
  PLAIN_VARIANT,
  snapshotViewEntry,
  type ConformanceVariant,
} from "./_helpers/asyncNavigatorConformance";
import { bridge, MIXED_VARIANTS, storedBackend } from "./_helpers/sqlViewBackend";

for (const { label, variant } of [MIXED_VARIANTS[1], MIXED_VARIANTS[2]]) {
  describe(`SqlViewNavigator over SQL RPC with documents next to sub-categories (${label})`, () => {
    describeAsyncNavigatorConformance((docs) => storedBackend(bridge(new DatabaseSync(":memory:")).executor, docs, variant), variant);
  });
}

describe("SqlViewNavigator over SQL RPC: starting categories and versions", () => {
  async function pages(executor: RpcSqliteExecutor, variant: ConformanceVariant, rootCategoryParts?: unknown[]) {
    const { view } = await storedBackend(executor, contractDocs().map(variant.mapDoc), variant);
    const nav = buildNavigator(view, { withCategories: true, withDocuments: true, rootCategoryParts });
    nav.expandAll();
    const out = [];
    expect(await nav.gotoFirst()).toBe(true);
    let page = await nav.readEntries({ count: 40, includeCurrent: true });
    while (page.length > 0) {
      out.push(...page.map(snapshotViewEntry));
      page = page.length < 40 ? [] : await nav.readEntries({ count: 40 });
    }
    return out;
  }
  const calledProcedures = (calls: ReturnType<typeof bridge>["calls"]) => calls.flatMap((call) => call.ops.filter((op) => op.op === "call").map((op) => op.sql));

  it("reads below a category like a server without procedures, which reads here", async () => {
    for (const path of [["Inbox"], ["Projekte", "Beta"], ["nope"]]) {
      const expected = await pages(bridge(new DatabaseSync(":memory:"), "none").executor, PLAIN_VARIANT, path);
      expect(expected.length).toBeGreaterThan(5);
      expect(await pages(bridge(new DatabaseSync(":memory:")).executor, PLAIN_VARIANT, path)).toEqual(expected);
    }
  });

  it("does not take pages from a server that skips documents next to sub-categories", async () => {
    const { variant } = MIXED_VARIANTS[2];
    const expected = await pages(bridge(new DatabaseSync(":memory:")).executor, variant);
    const old = bridge(new DatabaseSync(":memory:"), "v1");
    expect(await pages(old.executor, variant)).toEqual(expected);
    // Asked once, then read here.
    expect(calledProcedures(old.calls)).toEqual([SQL_VIEW_READ_ENTRIES]);
  });

  it("still answers older clients", async () => {
    const { executor, calls } = bridge(new DatabaseSync(":memory:"));
    const expected = await pages(executor, PLAIN_VARIANT);
    const old = bridge(new DatabaseSync(":memory:"));
    const callProcedure = old.executor.callProcedure.bind(old.executor);
    // What an older client sends: the first name, and no count per kind.
    old.executor.callProcedure = (_name, args) =>
      callProcedure(SQL_VIEW_READ_ENTRIES_V1, JSON.stringify(JSON.parse(args), (key, value) => (key === "categoryCount" ? undefined : value)));
    expect(await pages(old.executor, PLAIN_VARIANT)).toEqual(expected);
    expect(new Set(calledProcedures(calls))).toEqual(new Set([SQL_VIEW_READ_ENTRIES]));
    expect(new Set(calledProcedures(old.calls))).toEqual(new Set([SQL_VIEW_READ_ENTRIES_V1]));
  });
});
