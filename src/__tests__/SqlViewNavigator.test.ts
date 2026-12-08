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
import { VirtualViewFactory } from "../core/indexing/virtualviews/VirtualViewFactory";
import { SqlViewMergedNavigator } from "../core/indexing/virtualviews/sql/SqlViewMergedNavigator";
import type { ViewEntry } from "../core/indexing/virtualviews/ViewEntry";
import { VirtualView } from "../core/indexing/virtualviews";
import {
  additionsByOrigin,
  buildConformanceView,
  CONFORMANCE_ORIGIN,
  conformanceColumns,
  conformanceDocs,
  describeAsyncNavigatorConformance,
  snapshotViewEntry,
} from "./_helpers/asyncNavigatorConformance";

describe("SqlViewNavigator conformance", () => {
  let n = 0;
  describeAsyncNavigatorConformance(async (docs) => {
    const sql = createNodeSqliteExecutor(new DatabaseSync(":memory:"));
    const index = new SqlViewIndex(sql, `view${++n}`, viewRowLayout(conformanceColumns(), "root"));
    for (const change of additionsByOrigin(docs)) await index.applyChanges(change);
    const view = await new VirtualView(conformanceColumns()).useSqlIndex(index);
    return { view, apply: async (change) => void (await index.applyChanges(change)) };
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

  /** The stored categories with their counts, root first. */
  async function categoryCounts(executor: SqliteExecutor, viewId: string) {
    return executor.all(
      `SELECT cat_key, parent_key, child_cat_count, child_doc_count, descendant_cat_count, descendant_doc_count FROM mdb_view_cat WHERE view_id = ? ORDER BY cat_key`,
      [viewId],
    );
  }

  it("reports no change counts inside a transaction (the index must not rely on them)", async () => {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE t (k TEXT PRIMARY KEY)");
    const { executor } = bridge(db);
    await executor.exec("BEGIN IMMEDIATE");
    const inside = await executor.run("INSERT OR IGNORE INTO t (k) VALUES (?)", ["a"]);
    await executor.exec("COMMIT");
    expect(inside.changes).toBe(-1);
    expect(await executor.get("SELECT COUNT(*) AS n FROM t")).toEqual({ n: 1 });
  });

  it("writes a categorized view over SQL RPC with the same counts and entries as locally", async () => {
    const { db, local, layout } = await setup();
    const expectedCounts = await categoryCounts(local, "rpc");
    const expected = await walk(await prepare(local, layout));
    const { executor } = bridge(db);
    const writer = new SqlViewIndex(executor, "rpc-written", layout);
    for (const change of additionsByOrigin(conformanceDocs(500, 5))) await writer.applyChanges(change);
    // Removing and re-adding documents moves categories in and out over RPC as well.
    await writer.applyChanges({ origin: CONFORMANCE_ORIGIN, removals: ["d0003", "d0040"], additions: [] });
    const readded = conformanceDocs(500, 5).filter((d) => d.docId === "d0003" || d.docId === "d0040");
    await writer.applyChanges({ origin: CONFORMANCE_ORIGIN, removals: [], additions: readded });
    const counts = await categoryCounts(executor, "rpc-written");
    expect(counts.map((row) => ({ ...row }))).toEqual(expectedCounts.map((row) => ({ ...row })));
    const root = counts.find((row) => row.cat_key === "")!;
    expect(Number(root.child_cat_count)).toBeGreaterThan(0);
    const nav = new SqlViewNavigator(new SqlViewIndex(executor, "rpc-written", layout), executor);
    expect(await nav.gotoFirst()).toBe(true);
    nav.expandToLevel(1);
    for (const folder of ["Archiv", "Zebra"]) {
      const category = await nav.findCategoryEntryByParts([folder]);
      if (category) nav.collapse(category.origin, category.docId);
    }
    for (const i of [3, 40, 77, 120, 300]) nav.select(CONFORMANCE_ORIGIN, `d${String(i).padStart(4, "0")}`, true);
    expect(await walk(nav)).toEqual(expected);
  });

  it("repairs the category counts of a view stored before the fix, once", async () => {
    const { db, local, layout } = await setup();
    const expectedCounts = await categoryCounts(local, "rpc");
    const expected = await walk(await prepare(local, layout));
    // What an RPC-written index looked like: no category counted on its parent.
    db.exec(`UPDATE mdb_view_cat SET child_cat_count = 0, descendant_cat_count = 0 WHERE view_id = 'rpc'`);
    db.exec(`DELETE FROM mdb_view_meta WHERE view_id = 'rpc' || char(1) || 'catcounts'`);
    const { executor } = bridge(db);
    expect(db.prepare(`SELECT child_cat_count FROM mdb_view_cat WHERE view_id = 'rpc' AND cat_key = ''`).get()).toEqual({ child_cat_count: 0 });
    expect(await walk(await prepare(executor, layout))).toEqual(expected);
    expect(await categoryCounts(executor, "rpc")).toEqual(expectedCounts);
    // Marked: a later count change is not overwritten by another repair.
    db.exec(`UPDATE mdb_view_cat SET child_cat_count = 99 WHERE view_id = 'rpc' AND cat_key = ''`);
    await new SqlViewIndex(executor, "rpc", layout).init();
    expect((await executor.get(`SELECT child_cat_count FROM mdb_view_cat WHERE view_id = 'rpc' AND cat_key = ''`))!.child_cat_count).toBe(99);
  });

  it("reads locally when the server has no procedures", async () => {
    const { db, local, layout } = await setup();
    const expected = await walk(await prepare(local, layout));
    const { executor, calls } = bridge(db, true);
    expect(await walk(await prepare(executor, layout))).toEqual(expected);
    expect(calls.filter((call) => call.ops.some((op) => op.op === "call"))).toHaveLength(1);
  });
});

describe("SqlViewNavigator from a category, and key ranges", () => {
  const docs = conformanceDocs(400, 9);
  async function both() {
    const view = buildConformanceView(docs);
    const sql = createNodeSqliteExecutor(new DatabaseSync(":memory:"));
    const index = new SqlViewIndex(sql, "scoped", viewRowLayout(conformanceColumns(), "root"));
    await index.applyChanges({ origin: CONFORMANCE_ORIGIN, removals: [], additions: docs });
    return { view, index, sql };
  }
  const snap = (entries: ViewEntry[]) => entries.map((e) => JSON.stringify(snapshotViewEntry(e)));
  async function walkAll(nav: { expandAll(): unknown; gotoFirst(): Promise<boolean>; readEntries(o: { count: number; includeCurrent?: boolean }): Promise<ViewEntry[]> }) {
    nav.expandAll();
    return (await nav.gotoFirst()) ? snap(await nav.readEntries({ count: 100000, includeCurrent: true })) : [];
  }

  it("walks below a category like fromCategory / fromEntry in the tree", async () => {
    const { view, index, sql } = await both();
    for (const path of ["Inbox", "Ärger\\2022", "Zebra\\2099", "nope"]) {
      const tree = VirtualViewFactory.createNavigator(view).fromCategory(path).build();
      const own = new SqlViewNavigator(index, sql, { rootCategoryParts: path.split("\\") });
      const expected = await walkAll(tree);
      expect(expected.length).toBeGreaterThan(0);
      expect(await walkAll(own)).toEqual(expected);
    }
    // fromEntry with an entry of the SQL navigator, and with a position-equal entry of another navigator.
    const top = new SqlViewNavigator(index, sql);
    const archiv = (await top.findCategoryEntryByParts(["Archiv"]))!;
    const treeArchiv = VirtualViewFactory.createSimpleNavigator(view);
    const treeEntry = (await treeArchiv.findCategoryEntryByParts(["Archiv"]))!;
    const expected = await walkAll(VirtualViewFactory.createNavigator(view).fromEntry(treeEntry).build());
    expect(await walkAll(new SqlViewNavigator(index, sql, { rootEntry: archiv }))).toEqual(expected);
    expect(await walkAll(new SqlViewNavigator(index, sql, { rootEntry: treeEntry }))).toEqual(expected);
  });

  it("filters children by key like the tree", async () => {
    const { view, index, sql } = await both();
    const tree = VirtualViewFactory.createSimpleNavigator(view);
    const own = new SqlViewNavigator(index, sql);
    const treeTop = null;
    for (const [start, end] of [["A", "M"], ["Archiv", "Archiv"], ["", "z"]] as const) {
      expect(snap(await own.childCategoriesBetween(treeTop, start, end))).toEqual(snap(await tree.childCategoriesBetween(treeTop, start, end)));
    }
    for (const [key, exact] of [["Ar", false], ["Archiv", true], ["Zebra", false]] as const) {
      expect(snap(await own.childCategoriesByKey(null, key, exact, true))).toEqual(snap(await tree.childCategoriesByKey(null, key, exact, true)));
    }
    // Documents below a year category: by the first sort column (subject).
    const treeYear = (await tree.childCategories((await tree.findCategoryEntryByParts(["Inbox"]))!))[0];
    const ownYear = (await own.childCategories((await own.findCategoryEntryByParts(["Inbox"]))!))[0];
    expect(ownYear.getChildDocumentCount()).toBeGreaterThan(5);
    let matched = 0;
    for (const [start, end] of [["A", "M"], ["Arzt", "Masse 9"], ["zeta", "zeta 9"], ["A", "\uffff"]] as const) {
      const expected = snap(await tree.childDocumentsBetween(treeYear, start, end));
      matched += expected.length;
      expect(snap(await own.childDocumentsBetween(ownYear, start, end))).toEqual(expected);
    }
    expect(matched).toBeGreaterThan(5);
    for (const [key, exact] of [["Ar", false], ["Müller 1", true], ["Ä", false]] as const) {
      expect(snap(await own.childDocumentsByKey(ownYear, key, exact))).toEqual(snap(await tree.childDocumentsByKey(treeYear, key, exact)));
    }
  });
});

describe("SqlViewMergedNavigator", () => {
  const docs = conformanceDocs(500, 13);
  async function both(paths: unknown[][]) {
    const view = buildConformanceView(docs);
    const sql = createNodeSqliteExecutor(new DatabaseSync(":memory:"));
    const index = new SqlViewIndex(sql, "merged", viewRowLayout(conformanceColumns(), "root"));
    await index.applyChanges({ origin: CONFORMANCE_ORIGIN, removals: [], additions: docs });
    return { tree: VirtualViewFactory.createMergedNavigator(view, paths), own: new SqlViewMergedNavigator(index, sql, paths) };
  }
  type Merged = Awaited<ReturnType<typeof both>>["tree"] | Awaited<ReturnType<typeof both>>["own"];
  const one = (entry: ViewEntry | null) => (entry ? JSON.stringify(snapshotViewEntry(entry)) : "null");
  async function walk(nav: Merged, forward: boolean): Promise<string[]> {
    const out: string[] = [];
    if (await (forward ? nav.gotoFirst() : nav.gotoLast())) {
      do out.push(one(await nav.getCurrentEntry()));
      while (await (forward ? nav.gotoNext() : nav.gotoPrev()));
    }
    return out;
  }

  for (const paths of [[["Inbox"], ["Archiv"]], [["Zebra"]], [["Ärger"], ["nope"], ["Inbox"], ["alpha"]]]) {
    it(`merges like the in-memory merged navigator (${paths.map((p) => p.join("/")).join(", ")})`, async () => {
      const { tree, own } = await both(paths);
      const forward = await walk(tree, true);
      expect(forward.length).toBeGreaterThan(40);
      expect(await walk(own, true)).toEqual(forward);
      expect(await walk(own, false)).toEqual(await walk(tree, false));
      expect(await own.countDocuments()).toBe(await tree.countDocuments());
      expect(await own.getDocumentCountUpperBound()).toBe(await tree.getDocumentCountUpperBound());

      // Positions as paging tokens: jump into the middle, then both ways.
      const middle = JSON.parse(forward[Math.floor(forward.length / 2)]).position as string;
      for (const nav of [tree, own]) expect(await nav.gotoPos(middle)).toBe(true);
      const moves: string[][] = [[], []];
      for (const [i, nav] of [tree, own].entries()) {
        for (const step of ["next", "next", "prev", "prev", "prev", "next"]) {
          await (step === "next" ? nav.gotoNext() : nav.gotoPrev());
          moves[i].push(one(await nav.getCurrentEntry()));
        }
      }
      expect(moves[1]).toEqual(moves[0]);
      expect(one(await own.getPos("1"))).toBe(one(await tree.getPos("1")));
    });
  }
});
