/**
 * The navigator over a view kept in SQLite moves exactly like the tree
 * cursor (the conformance checks of the in-memory navigator).
 */
import { DatabaseSync } from "node:sqlite";

import { viewRowLayout } from "../core/indexing/virtualviews/viewRows";
import { SqlViewIndex } from "../core/indexing/virtualviews/sql/SqlViewIndex";
import { SqlViewNavigator } from "../core/indexing/virtualviews/sql/SqlViewNavigator";
import { createNodeSqliteExecutor } from "../node/appendonlystores/sqlite/NodeSqliteStore";
import type { SqliteExecutor } from "../core/appendonlystores/sqlite/SqliteDriver";
import { RpcSqliteExecutor, SqlRpcServer, type SqlRpcClientTransport, type SqlRpcRequest } from "../core/appendonlystores/rpc/SqlRpc";
import {
  CONFORMANCE_ORIGIN,
  conformanceColumns,
  conformanceDocs,
  describeAsyncNavigatorConformance,
  snapshotViewEntry,
} from "./_helpers/asyncNavigatorConformance";

describe("SqlViewNavigator conformance", () => {
  let n = 0;
  describeAsyncNavigatorConformance(async (docs, options) => {
    const sql = createNodeSqliteExecutor(new DatabaseSync(":memory:"));
    const index = new SqlViewIndex(sql, `view${++n}`, viewRowLayout(conformanceColumns(), "root"));
    await index.applyChanges({ origin: CONFORMANCE_ORIGIN, removals: [], additions: docs });
    return new SqlViewNavigator(index, sql, options);
  });
});

describe("SqlViewNavigator bulk reads", () => {
  /** The executor, counting the queries that read entries. */
  function counting(sql: SqliteExecutor) {
    const counter = { reads: 0 };
    const wrapped: SqliteExecutor = {
      exec: (q) => sql.exec(q),
      run: (q, p) => sql.run(q, p),
      get: (q, p) => {
        counter.reads++;
        return sql.get(q, p);
      },
      all: (q, p) => {
        counter.reads++;
        return sql.all(q, p);
      },
    };
    return { wrapped, counter };
  }

  async function setup(count: number) {
    const sql = createNodeSqliteExecutor(new DatabaseSync(":memory:"));
    const index = new SqlViewIndex(sql, "bulk", viewRowLayout(conformanceColumns(), "root"));
    await index.applyChanges({ origin: CONFORMANCE_ORIGIN, removals: [], additions: conformanceDocs(count, 3) });
    return { sql, index };
  }

  it("reads a page in a few queries instead of one per entry", async () => {
    const { sql, index } = await setup(3000);
    const { wrapped, counter } = counting(sql);
    const nav = new SqlViewNavigator(index, wrapped);
    nav.expandAll();
    await nav.gotoFirst();
    counter.reads = 0;
    const page = await nav.readEntries({ count: 200 });
    expect(page).toHaveLength(200);
    // One window per level (about 200 queries before).
    expect(counter.reads).toBeLessThanOrEqual(10);
  });

  it("pages forwards and backwards like single steps, with collapsed categories and hidden entries", async () => {
    const { sql, index } = await setup(600);
    const hidden = (docId: string) => docId.endsWith("3") || docId.endsWith("7");
    const options = { accessCheck: { isVisible: (entry: { isDocument(): boolean; docId: string }) => !entry.isDocument() || !hidden(entry.docId) } };
    const prepare = async () => {
      const nav = new SqlViewNavigator(index, sql, options as never);
      nav.expandToLevel(1);
      for (const folder of ["Archiv", "Zebra"]) {
        const category = await nav.findCategoryEntryByParts([folder]);
        if (category) nav.collapse(category.origin, category.docId);
      }
      return nav;
    };
    for (const backwards of [false, true]) {
      const single = await prepare();
      const expected: string[] = [];
      if (await (backwards ? single.gotoLast() : single.gotoFirst())) {
        do {
          const entry = await single.getCurrentEntry();
          if (entry) expected.push(JSON.stringify(snapshotViewEntry(entry)));
        } while (await (backwards ? single.gotoPrev() : single.gotoNext()));
      }
      const paged = await prepare();
      const actual: string[] = [];
      if (await (backwards ? paged.gotoLast() : paged.gotoFirst())) {
        actual.push(...(await paged.readEntries({ count: 1, backwards, includeCurrent: true })).map((e) => JSON.stringify(snapshotViewEntry(e))));
        for (;;) {
          const page = await paged.readEntries({ count: 7, backwards });
          actual.push(...page.map((e) => JSON.stringify(snapshotViewEntry(e))));
          // A short page is the end (moving on after the end starts over, as in the tree).
          if (page.length < 7) break;
        }
      }
      expect(actual.length).toBeGreaterThan(50);
      expect(actual).toEqual(expected);
    }
  });

  it("sees changes made between two pages", async () => {
    const { sql, index } = await setup(200);
    const nav = new SqlViewNavigator(index, sql, { withCategories: false });
    nav.expandAll();
    await nav.gotoFirst();
    const first = await nav.readEntries({ count: 5, includeCurrent: true });
    const last = first[first.length - 1];
    // A document sorting right after the last one read appears on the next page.
    const values = { ...(conformanceDocs(200, 3).find((doc) => doc.docId === last.docId)!.values) };
    await index.applyChanges({ origin: CONFORMANCE_ORIGIN, removals: [], additions: [{ docId: `${last.docId}~new`, values }] });
    const next = await nav.readEntries({ count: 1 });
    expect(next[0].docId).toBe(`${last.docId}~new`);
  });
});

describe("SqlViewNavigator over SQL RPC", () => {
  /** A bridge in one process: JSON both ways; `oldServer` answers like a server without procedures. */
  function bridge(db: DatabaseSync, oldServer = false) {
    const server = new SqlRpcServer({
      openDatabase: async () => createNodeSqliteExecutor(db),
      bytes: { take: async () => null, offer: async () => undefined },
    });
    const calls: SqlRpcRequest[] = [];
    const transport: SqlRpcClientTransport = {
      call: async (request) => {
        const sent = JSON.parse(JSON.stringify(request)) as SqlRpcRequest;
        calls.push(sent);
        if (oldServer && sent.ops.some((op) => op.op === "call")) {
          return { results: [], error: { index: 0, message: "SQL RPC: unknown op call" } };
        }
        return JSON.parse(JSON.stringify(await server.handle(sent)));
      },
      sendBytes: async () => undefined,
      receiveBytes: async () => new Uint8Array(),
    };
    return { executor: new RpcSqliteExecutor(transport, { scope: "s", connection: "views" }), calls };
  }

  async function setup() {
    const db = new DatabaseSync(":memory:");
    const local = createNodeSqliteExecutor(db);
    const layout = viewRowLayout(conformanceColumns(), "root");
    const index = new SqlViewIndex(local, "rpc", layout);
    await index.applyChanges({ origin: CONFORMANCE_ORIGIN, removals: [], additions: conformanceDocs(500, 5) });
    return { db, local, layout };
  }

  async function prepare(executor: SqliteExecutor, layout: ReturnType<typeof viewRowLayout>) {
    const nav = new SqlViewNavigator(new SqlViewIndex(executor, "rpc", layout), executor);
    nav.expandToLevel(1);
    for (const folder of ["Archiv", "Zebra"]) {
      const category = await nav.findCategoryEntryByParts([folder]);
      if (category) nav.collapse(category.origin, category.docId);
    }
    for (const i of [3, 40, 77, 120, 300]) nav.select(CONFORMANCE_ORIGIN, `d${String(i).padStart(4, "0")}`, true);
    return nav;
  }

  const snap = (entries: Array<Parameters<typeof snapshotViewEntry>[0]>) => entries.map((e) => JSON.stringify(snapshotViewEntry(e)));

  /** Pages forwards, a single step, backwards, and selected entries. */
  async function walk(nav: SqlViewNavigator): Promise<string[]> {
    const out: string[] = [];
    await nav.gotoFirst();
    out.push(...snap(await nav.readEntries({ count: 9, includeCurrent: true })));
    for (let i = 0; i < 6; i++) out.push(...snap(await nav.readEntries({ count: 9 })));
    await nav.gotoNext();
    out.push("step", ...snap([(await nav.getCurrentEntry())!]));
    for (let i = 0; i < 3; i++) out.push(...snap(await nav.readEntries({ count: 9, backwards: true })));
    await nav.gotoFirst();
    out.push("selected", ...snap(await nav.readEntries({ count: 20, selectedOnly: true })));
    await nav.gotoLast();
    out.push("last", ...snap(await nav.readEntries({ count: 15, backwards: true, includeCurrent: true })));
    return out;
  }

  it("reads each page in one round trip, like reading locally", async () => {
    const { db, local, layout } = await setup();
    const expected = await walk(await prepare(local, layout));
    const { executor, calls } = bridge(db);
    const remote = await prepare(executor, layout);
    await remote.gotoFirst();
    const before = calls.length;
    await remote.readEntries({ count: 200, includeCurrent: true });
    expect(calls.length - before).toBe(1);
    expect(await walk(remote)).toEqual(expected);
  });

  it("reads locally when the server has no procedures", async () => {
    const { db, local, layout } = await setup();
    const expected = await walk(await prepare(local, layout));
    const { executor, calls } = bridge(db, true);
    expect(await walk(await prepare(executor, layout))).toEqual(expected);
    expect(calls.filter((call) => call.ops.some((op) => op.op === "call"))).toHaveLength(1);
  });
});
