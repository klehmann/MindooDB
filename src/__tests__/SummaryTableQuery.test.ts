/**
 * Summary rows in SQLite (SummaryTable) and queries compiled to SQL
 * (summarySql.ts): the SQL path must return exactly what the in-memory scan
 * returns, for every filter, order and paging combination.
 */

import { DatabaseSync } from "node:sqlite";

import { BaseMindooTenantFactory } from "../core/BaseMindooTenantFactory";
import { InMemoryContentAddressedStore } from "../core/appendonlystores/InMemoryContentAddressedStore";
import { InMemoryLocalCacheStore, type LocalCacheStore } from "../core/cache/LocalCacheStore";
import { CacheManager } from "../core/cache/CacheManager";
import {
  SqliteSummaryTable,
  type SummaryTable,
  type SummaryTableSelect,
  type SummaryTableWrite,
} from "../core/cache/SummaryTable";
import {
  MindooTenant,
  MindooDB,
  ContentAddressedStoreFactory,
  CreateStoreResult,
  OpenStoreOptions,
  StoreKind,
} from "../core/types";
import { NodeCryptoAdapter } from "../node/crypto/NodeCryptoAdapter";
import { createNodeSqliteExecutor } from "../node/appendonlystores/sqlite/NodeSqliteStore";
import { createViewLanguage, evaluateExpression, expressionToBoolean } from "../core/expressions";
import type { MindooDBAppExpression } from "../core/expressions/types";
import type { MindooQuery, MindooQueryResult } from "../core/query/types";
import { setSummarySqlMinEntries } from "../core/query/executeQuery";
import { VirtualViewColumn } from "../core/indexing/virtualviews/VirtualViewColumn";
import { ColumnSorting } from "../core/indexing/virtualviews/types";
import { compileIdPrefixes, compileSummaryFilter } from "../core/indexing/summary/summarySql";
import { buildSummaryEvaluationDoc } from "../core/indexing/summary/extractSummaryFields";
import type { DocumentSummaryEntry } from "../core/indexing/summary/types";

const v = createViewLanguage<Record<string, unknown>>();

class PersistentInMemoryStoreFactory implements ContentAddressedStoreFactory {
  private stores = new Map<string, InMemoryContentAddressedStore>();
  private attachmentStores = new Map<string, InMemoryContentAddressedStore>();

  createStore(dbId: string, options?: OpenStoreOptions): CreateStoreResult {
    let docStore = this.stores.get(dbId);
    if (!docStore) {
      docStore = new InMemoryContentAddressedStore(dbId, StoreKind.docs, undefined, options);
      this.stores.set(dbId, docStore);
    }
    let attachmentStore = this.attachmentStores.get(dbId);
    if (!attachmentStore) {
      attachmentStore = new InMemoryContentAddressedStore(dbId, StoreKind.attachments, undefined, options);
      this.attachmentStores.set(dbId, attachmentStore);
    }
    return { docStore, attachmentStore };
  }
}

/** Counts calls, so tests can see which path answered. */
class CountingTable implements SummaryTable {
  writes: SummaryTableWrite[] = [];
  selects = 0;
  counts = 0;
  reads = 0;
  constructor(public inner: SummaryTable) {}
  get collation() {
    return this.inner.collation;
  }
  readMeta(key: string) {
    return this.inner.readMeta(key);
  }
  readEntries(key: string, after: string | null, limit: number) {
    this.reads++;
    return this.inner.readEntries(key, after, limit);
  }
  byIdReads = 0;
  readEntriesByIds(key: string, docIds: readonly string[]) {
    this.byIdReads++;
    return this.inner.readEntriesByIds(key, docIds);
  }
  async write(key: string, change: SummaryTableWrite) {
    this.writes.push(change);
    await this.inner.write(key, change);
  }
  selectDocIds(key: string, select: SummaryTableSelect) {
    this.selects++;
    return this.inner.selectDocIds(key, select);
  }
  count(key: string, select: SummaryTableSelect) {
    this.counts++;
    return this.inner.count(key, select);
  }
  clear(key: string) {
    return this.inner.clear(key);
  }
  clearAll() {
    return this.inner.clearAll();
  }
}

const FOLDERS = ["Inbox", "inbox", "Archiv", "Ärger", "ärger", "Zebra", "Äpfel", "Apfel", "", null, undefined, "Œuvre", "Müller", "Muller", "10", "9"];
const TITLES = ["résumé", "Resume", "resume", "Straße", "Strasse", "zebra", "Zürich", "Zug", "a b", "a-b", "ab", "AB", "", "ñandú", "nandu", "日本", "😀 smile"];
const AMOUNTS: unknown[] = [0, -0.5, 1, 2, 2, 10, 100, 1e6, -42, 3.25, "100", "abc", "", null, true, false, undefined, [1, 2], "12.5"];

function seedValues(i: number): Record<string, unknown> {
  const values: Record<string, unknown> = {
    type: ["note", "task", "mail"][i % 3],
    folder: FOLDERS[(i * 7) % FOLDERS.length],
    title: TITLES[(i * 5) % TITLES.length],
    amount: AMOUNTS[(i * 11) % AMOUNTS.length],
    flag: i % 4 === 0,
    tags: i % 9 === 0 ? ["x", "y"] : undefined,
    when: new Date(Date.UTC(2026, i % 12, 1 + (i % 28))),
    meta: { owner: ["ann", "bob", "Åke"][i % 3], size: i },
  };
  for (const key of Object.keys(values)) {
    if (values[key] === undefined) delete values[key];
  }
  return values;
}

function docId(i: number): string {
  return `${["a", "b", "ab"][i % 3]}_${String((i * 37) % 1000).padStart(3, "0")}`;
}

const SUMMARY_CONFIG = {
  include: ["meta.owner"],
  indexes: [["folder", "amount"], "title", "amount", "when", "tags", ["meta"]],
};

const QUERIES: MindooQuery[] = [
  { filter: v.eq(v.field("folder"), "Inbox"), sortBy: [{ field: "amount", direction: "descending" }] },
  { filter: v.eq(v.field("type"), "task"), sortBy: [{ field: "title" }] },
  { sortBy: [{ field: "folder" }, { field: "title", direction: "descending" }] },
  { sortBy: [{ field: "amount" }] },
  { sortBy: [{ field: "_lastModified", direction: "descending" }] },
  { sortBy: [{ field: "when" }] },
  { sortBy: [{ field: "tags" }] },
  { filter: v.and(v.eq(v.field("type"), "mail"), v.neq(v.field("flag"), true)), sortBy: [{ field: "folder", direction: "descending" }] },
  { filter: v.or(v.eq(v.field("folder"), "Ärger"), v.eq(v.field("amount"), 2)), sortBy: [{ field: "title" }] },
  { filter: v.not(v.eq(v.field("folder"), "Inbox")), sortBy: [{ field: "folder" }] },
  { filter: v.exists(v.field("folder")), sortBy: [{ field: "folder" }] },
  { filter: v.notExists(v.field("tags")), sortBy: [{ field: "amount" }] },
  { filter: v.eq(v.field("amount"), null) },
  { filter: v.gt(v.field("amount"), 2), sortBy: [{ field: "amount" }] },
  { filter: v.lte(v.field("amount"), 10) },
  { filter: v.gte(v.field("title"), "r"), sortBy: [{ field: "title" }] },
  { filter: v.lt("m", v.field("folder")), sortBy: [{ field: "folder" }] },
  { filter: v.gt(v.field("_lastModified"), 0), sortBy: [{ field: "type" }] },
  { filter: v.eq(v.docId(), docId(5)) },
  { filter: v.gte(v.docId(), "b") , sortBy: [{ field: "title" }] },
  { filter: v.eq(v.field("meta"), "x") },
  { filter: v.eq(v.field("meta.owner"), "bob"), sortBy: [{ field: "meta.owner" }] },
  { filter: v.contains(v.field("title"), "e"), sortBy: [{ field: "title" }] },
  { idPrefix: "ab", sortBy: [{ field: "title" }] },
  { idPrefix: ["a", "b"], filter: v.eq(v.field("type"), "note"), sortBy: [{ field: "amount", direction: "descending" }] },
  { filter: v.eq(v.field("toString"), "x") },
  { filter: v.and(), sortBy: [{ field: "title" }] },
  { filter: v.or(), sortBy: [{ field: "title" }] },
  { sortBy: [{ field: "title" }], fields: ["title", "amount"] },
];

describe("summary rows in SQLite", () => {
  const crypto = new NodeCryptoAdapter();
  let plainStore: InMemoryLocalCacheStore;
  let sqlite: DatabaseSync;
  let table: CountingTable;
  let tableEnabled: boolean;
  let tenant: MindooTenant;

  beforeEach(async () => {
    plainStore = new InMemoryLocalCacheStore();
    sqlite = new DatabaseSync(":memory:");
    table = new CountingTable(new SqliteSummaryTable(createNodeSqliteExecutor(sqlite), { insertBatchRows: 7, collation: "root" }));
    tableEnabled = true;
    const cacheStore: LocalCacheStore & { getSummaryTable(): SummaryTable | null } = {
      get: (type, id) => plainStore.get(type, id),
      getMany: (type, ids) => plainStore.getMany(type, ids),
      put: (type, id, value) => plainStore.put(type, id, value),
      delete: (type, id) => plainStore.delete(type, id),
      list: (type) => plainStore.list(type),
      clear: () => plainStore.clear(),
      getSummaryTable: () => (tableEnabled ? table : null),
    };
    const factory = new BaseMindooTenantFactory(new PersistentInMemoryStoreFactory(), crypto, undefined, cacheStore);
    const result = await factory.createTenant({
      tenantId: "summary-sql-tenant",
      adminName: "CN=admin/O=test",
      adminPassword: "adminpw",
      userName: "CN=user/O=test",
      userPassword: "userpw",
    });
    tenant = result.tenant;
    replaceCacheManager();
  }, 30000);

  afterEach(async () => {
    setSummarySqlMinEntries(2000);
    await (tenant as any).disposeCacheManager?.();
  });

  function replaceCacheManager(): void {
    const t = tenant as any;
    const old = t.cacheManager as any;
    if (old.timer) {
      clearTimeout(old.timer);
      old.timer = null;
    }
    old.disposed = true;
    t.cacheManager = new CacheManager(old.getStore(), { flushIntervalMs: 60000 });
  }

  /** Throw away the open databases without flushing, as after an app restart. */
  function restart(): void {
    replaceCacheManager();
    (tenant as any).databaseCache.clear();
  }

  async function flush(): Promise<void> {
    await ((tenant as any).cacheManager as CacheManager).flush();
  }

  async function openSeeded(count: number): Promise<MindooDB> {
    const db = await tenant.openDB("summary-sql");
    (db as any).getSummaryStore(SUMMARY_CONFIG);
    await db.createDocuments(Array.from({ length: count }, (_, i) => ({ id: docId(i), initialValues: seedValues(i) })));
    return db;
  }

  async function bothPaths(db: MindooDB, query: MindooQuery): Promise<[MindooQueryResult, MindooQueryResult]> {
    setSummarySqlMinEntries(Number.POSITIVE_INFINITY);
    const scan = await db.query!(query);
    setSummarySqlMinEntries(0);
    const sql = await db.query!(query);
    if (!query.sortBy && query.limit === undefined && query.after === undefined) {
      // Without sortBy and paging the order is not defined (it follows the
      // order the entries were loaded in): compare as sets.
      for (const result of [scan, sql]) result.rows.sort((a, b) => (a.docId < b.docId ? -1 : a.docId > b.docId ? 1 : 0));
    }
    return [scan, sql];
  }

  it("answers every query like the in-memory scan, paged and unpaged", async () => {
    const db = await openSeeded(240);
    for (const query of QUERIES) {
      const [scan, sql] = await bothPaths(db, query);
      expect({ query, result: sql }).toEqual({ query, result: scan });
      for (const [limit, offset] of [[1, 0], [7, 0], [5, 3], [50, 0], [0, 0]]) {
        const [scanPage, sqlPage] = await bothPaths(db, { ...query, limit, offset });
        expect({ query, limit, offset, result: sqlPage }).toEqual({ query, limit, offset, result: scanPage });
      }
      // Keyset paging continues the same way on both paths.
      let after: string | undefined;
      for (let page = 0; page < 6; page++) {
        const [scanPage, sqlPage] = await bothPaths(db, { ...query, limit: 13, after });
        expect({ query, page, result: sqlPage }).toEqual({ query, page, result: scanPage });
        if (!scanPage.nextCursor) break;
        after = scanPage.nextCursor;
      }
    }
    // The SQL path did count and select.
    expect(table.counts).toBeGreaterThan(0);
    expect(table.selects).toBeGreaterThan(0);
  }, 120000);

  it("sees changes that were not flushed yet", async () => {
    const db = await openSeeded(60);
    const query: MindooQuery = { filter: v.eq(v.field("folder"), "Inbox"), sortBy: [{ field: "title" }], limit: 20 };
    await bothPaths(db, query);
    const doc = await db.getDocument(docId(1));
    await db.changeDoc(doc, async (d) => {
      d.getData().folder = "Inbox";
      d.getData().title = "AAA moved";
    });
    await db.deleteDocument(docId(8));
    const [scan, sql] = await bothPaths(db, query);
    expect(sql).toEqual(scan);
    expect(sql.rows[0].docId).toBe(docId(1));
  }, 60000);

  it("keeps the rows in the table and restores from it", async () => {
    const db = await openSeeded(50);
    await db.query!({ sortBy: [{ field: "title" }] });
    await flush();
    expect(table.writes.length).toBeGreaterThan(0);
    expect(table.writes[0].replaceAll).toBe(true);
    // No bucket snapshot or journal is kept besides the table.
    expect((await plainStore.list("summary")).filter((id) => id.includes("/summary/"))).toEqual([]);
    expect(await plainStore.list("summaryj")).toEqual([]);

    // Only changed rows are written afterwards.
    const doc = await db.getDocument(docId(2));
    await db.changeDoc(doc, async (d) => {
      d.getData().title = "changed";
    });
    await db.query!({ sortBy: [{ field: "title" }] });
    await flush();
    const last = table.writes[table.writes.length - 1];
    expect(last.replaceAll).toBe(false);
    expect(last.upserts.map((e) => e.docId)).toEqual([docId(2)]);

    const before = await db.query!({ sortBy: [{ field: "title" }] });
    restart();
    table.reads = 0;
    const reopened = await tenant.openDB("summary-sql");
    (reopened as any).getSummaryStore(SUMMARY_CONFIG);
    setSummarySqlMinEntries(0);
    const writesBefore = table.writes.length;
    const after = await reopened.query!({ sortBy: [{ field: "title" }] });
    expect(after.rows).toEqual(before.rows);
    // The indexed query read only its rows: the summary did not load every row.
    expect(table.reads).toBe(0);
    expect(table.byIdReads).toBeGreaterThan(0);
    const summary = (reopened as any).getSummaryStore();
    expect(summary.hasAllEntries()).toBe(false);
    expect(summary.getSize()).toBe(50);
    // A query no index answers loads every row once.
    const scanned = await reopened.query!({ sortBy: [{ field: "flag" }, { field: "title" }] });
    expect(scanned.total).toBe(50);
    expect(table.reads).toBeGreaterThan(0);
    expect(summary.hasAllEntries()).toBe(true);
    // Restored rows are in sync: the queries did not rewrite the table.
    expect(table.writes.slice(writesBefore).every((w) => !w.replaceAll)).toBe(true);
  }, 60000);

  it("answers like the scan while the rows are still only in the table", async () => {
    const db = await openSeeded(120);
    await db.query!({ sortBy: [{ field: "title" }] });
    await flush();
    restart();
    const reopened = await tenant.openDB("summary-sql");
    (reopened as any).getSummaryStore(SUMMARY_CONFIG);
    setSummarySqlMinEntries(0);
    // Changes and deletions after the restore, partly not yet in the table.
    for (const i of [3, 4, 5]) {
      await reopened.changeDoc(await reopened.getDocument(docId(i)), async (d) => {
        d.getData().folder = "Inbox";
        d.getData().title = `new ${i}`;
      });
    }
    await reopened.deleteDocument(docId(6));
    await reopened.createDocuments([{ id: "a_new", initialValues: { type: "task", folder: "Inbox", title: "fresh", amount: 5 } }]);
    const indexed: MindooQuery[] = [
      { filter: v.eq(v.field("folder"), "Inbox"), sortBy: [{ field: "amount", direction: "descending" }], limit: 7 },
      { filter: v.eq(v.field("type"), "task"), sortBy: [{ field: "title" }], limit: 10, offset: 4 },
      { sortBy: [{ field: "title" }] },
      { filter: v.eq(v.field("type"), "note"), sortBy: [{ field: "folder" }] },
    ];
    const summary = (reopened as any).getSummaryStore();
    const sqlResults: MindooQueryResult[] = [];
    for (const query of indexed) sqlResults.push(await reopened.query!(query));
    expect(summary.hasAllEntries()).toBe(false);
    // The table's row counter followed the upserts and the deletion.
    expect(summary.getSize()).toBe(120);
    expect(sqlResults[2].total).toBe(120);
    expect(sqlResults[2].rows.map((r) => r.docId)).toContain("a_new");
    expect(sqlResults[2].rows.map((r) => r.docId)).not.toContain(docId(6));
    // The same queries on the scan path, after every row is in memory.
    setSummarySqlMinEntries(Number.POSITIVE_INFINITY);
    for (let i = 0; i < indexed.length; i++) {
      expect(await reopened.query!(indexed[i])).toEqual(sqlResults[i]);
    }
    expect(summary.hasAllEntries()).toBe(true);
    expect(summary.getSize()).toBe(120);
  }, 60000);

  it("loads every row for a view after a restore", async () => {
    const db = await openSeeded(40);
    await db.query!({ sortBy: [{ field: "title" }] });
    await flush();
    restart();
    const reopened = await tenant.openDB("summary-sql");
    (reopened as any).getSummaryStore(SUMMARY_CONFIG);
    const view = await reopened.queryView!({
      filter: v.eq(v.field("type"), "mail"),
      columns: [VirtualViewColumn.sorted("title", ColumnSorting.ASCENDING)],
    });
    expect(view.getView().getRoot().getDescendantDocumentCount()).toBe(13);
    view.dispose();
  }, 60000);

  it("moves a bucket snapshot into the table", async () => {
    tableEnabled = false;
    const db = await openSeeded(40);
    const before = await db.query!({ sortBy: [{ field: "folder" }, { field: "title" }] });
    await flush();
    expect((await plainStore.list("summary")).length).toBeGreaterThan(0);

    tableEnabled = true;
    restart();
    const reopened = await tenant.openDB("summary-sql");
    (reopened as any).getSummaryStore(SUMMARY_CONFIG);
    setSummarySqlMinEntries(0);
    const after = await reopened.query!({ sortBy: [{ field: "folder" }, { field: "title" }] });
    expect(after.rows).toEqual(before.rows);
    expect(table.writes[0].replaceAll).toBe(true);
    expect(table.writes[0].upserts.length).toBe(40);
    await flush();
    expect((await plainStore.list("summary")).filter((id) => id.includes("/summary/"))).toEqual([]);
  }, 60000);

  it("creates and drops the declared indexes, and rewrites the sort keys when they change", async () => {
    const db = await openSeeded(30);
    setSummarySqlMinEntries(0);
    await db.query!({ filter: v.eq(v.field("folder"), "Inbox"), sortBy: [{ field: "amount" }], limit: 5 });
    const indexNames = () =>
      (sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'summary_ix_%'").all() as Array<{ name: string }>)
        .map((row) => row.name)
        .sort();
    // Per declaration one index on the sort keys and one value lookup
    // (_lastModified: one column, one index): 8 + 7.
    expect(indexNames().length).toBe(15);
    const plan = await (table.inner as SqliteSummaryTable).explain(
      (db as any).getSummaryStore().getCachePrefix(),
      {
        where: "json_extract(fields, '$.\"folder\"') = ?",
        params: ["Inbox"],
        orderBy: "json_extract(sort_keys, '$.\"amount\"') DESC, doc_key ASC, doc_id ASC",
        limit: 10,
      },
    );
    expect(plan.join(" | ")).toMatch(/USING INDEX summary_ix_/);
    expect(plan.join(" | ")).not.toMatch(/SCAN summary_row/);
    // Counting the matches reads only the index.
    const countPlan = sqlite
      .prepare("EXPLAIN QUERY PLAN SELECT count(*) FROM summary_row WHERE summary_key = ? AND json_extract(fields, '$.\"folder\"') = ?")
      .all("k", "Inbox") as Array<{ detail: string }>;
    expect(countPlan.map((row) => row.detail).join(" | ")).toMatch(/COVERING INDEX/);

    const writesBefore = table.writes.length;
    (db as any).getSummaryStore({ include: ["meta.owner"], indexes: ["title"] });
    await db.query!({ sortBy: [{ field: "title" }], limit: 5 });
    const rewrite = table.writes.slice(writesBefore).find((w) => w.replaceAll);
    expect(rewrite?.sortFields).toEqual(["title", "type"]);
    expect(indexNames().length).toBe(5);
  }, 60000);

  it("rewrites the sort keys when the collation changes", async () => {
    const db = await openSeeded(30);
    await db.query!({ sortBy: [{ field: "title" }] });
    await flush();

    table = new CountingTable(new SqliteSummaryTable(createNodeSqliteExecutor(sqlite), { collation: "sv" }));
    restart();
    const reopened = await tenant.openDB("summary-sql");
    (reopened as any).getSummaryStore(SUMMARY_CONFIG);
    setSummarySqlMinEntries(0);
    await reopened.query!({ sortBy: [{ field: "title" }], limit: 5 });
    expect(table.writes[0].replaceAll).toBe(true);
    expect(table.writes[0].upserts.length).toBe(30);
  }, 60000);
});

/**
 * The compiled condition must never be stricter than the evaluator, and an
 * exact condition must match exactly the accepted rows: random filters over
 * random rows.
 */
describe("summary filter compiler", () => {
  const VALUES: unknown[] = [
    0, 1, -1, 2.5, 100, 1e21, -0.001, "", " ", "a", "A", "b", "abc", "100", "12.5", " 7 ", "Ä", "z", "日本", "😀", "",
    true, false, null, [1, 2], ["a"], { x: 1 },
  ];
  const FIELDS = ["f", "g", "nested", "toString"];
  const LITERALS: unknown[] = [0, 1, 2.5, 100, -1, "", "a", "b", "100", "abc", "Ä", "z", "😀", "", true, false, null];

  function random(seed: number) {
    let state = seed;
    return () => {
      state = (Math.imul(state, 1103515245) + 12345) >>> 0;
      return state / 4294967296;
    };
  }

  function makeExpression(next: () => number, depth: number): MindooDBAppExpression {
    const pick = <T,>(list: readonly T[]) => list[Math.floor(next() * list.length)];
    const operandExpr = (): MindooDBAppExpression => {
      const r = next();
      if (r < 0.15) return v.docId() as MindooDBAppExpression;
      if (r < 0.25) return v.field("_lastModified") as MindooDBAppExpression;
      return v.field(pick(FIELDS)) as MindooDBAppExpression;
    };
    const literal = () => ({ kind: "literal", value: pick(LITERALS) }) as MindooDBAppExpression;
    const r = next();
    if (depth > 0 && r < 0.3) {
      const op = pick(["and", "or", "not"] as const);
      const args = op === "not" ? [makeExpression(next, depth - 1)] : [makeExpression(next, depth - 1), makeExpression(next, depth - 1)];
      return { kind: "operation", op, args } as MindooDBAppExpression;
    }
    const op = pick(["eq", "neq", "gt", "gte", "lt", "lte", "exists", "notExists", "contains"] as const);
    if (op === "exists" || op === "notExists") return { kind: "operation", op, args: [operandExpr()] } as MindooDBAppExpression;
    const args = next() < 0.8 ? [operandExpr(), literal()] : [literal(), operandExpr()];
    return { kind: "operation", op, args } as MindooDBAppExpression;
  }

  it("never drops a row the evaluator accepts", async () => {
    const next = random(4711);
    const entries: DocumentSummaryEntry[] = [];
    for (let i = 0; i < 160; i++) {
      const fields: Record<string, unknown> = {};
      for (const field of ["f", "g"]) {
        if (next() < 0.85) fields[field] = VALUES[Math.floor(next() * VALUES.length)];
      }
      if (i % 5 === 0) fields["nested.x"] = "n";
      entries.push({
        docId: `${["a", "b", "a_b", "😀", "Z"][i % 5]}_${i}`,
        fields,
        lastModified: Math.floor(next() * 200),
        changeSeq: i + 1,
        decryptionKeyId: null,
      });
    }
    const sqlTable = new SqliteSummaryTable(createNodeSqliteExecutor(new DatabaseSync(":memory:")), { collation: "root" });
    await sqlTable.write("s", { metaJson: "{}", upserts: entries, deletes: [], replaceAll: true, sortFields: ["f"], indexes: [["f"]] });
    const context = {
      isPlainField: (path: string) => path !== "nested",
      isSortField: (field: string) => field === "f",
      collation: "root" as const,
    };

    const failures: string[] = [];
    let exactCount = 0;
    for (let n = 0; n < 1500; n++) {
      const expression = makeExpression(next, 2);
      const compiled = compileSummaryFilter(expression, context);
      const selected = new Set(await sqlTable.selectDocIds("s", { where: compiled.sql, params: compiled.params, orderBy: null }));
      const accepted = entries.filter((entry) =>
        expressionToBoolean(
          evaluateExpression(expression, {
            doc: buildSummaryEvaluationDoc(entry.fields, entry.lastModified),
            values: {},
            origin: "o",
            docId: entry.docId,
            variables: {},
          }),
        ),
      );
      for (const entry of accepted) {
        if (!selected.has(entry.docId)) failures.push(`${JSON.stringify(expression)} dropped ${JSON.stringify(entry)}`);
      }
      if (compiled.exact) {
        exactCount++;
        if (selected.size !== accepted.length) {
          failures.push(`${JSON.stringify(expression)} exact but selected ${selected.size}, accepted ${accepted.length}`);
        }
      }
      if (failures.length > 10) break;
    }
    expect(failures).toEqual([]);
    expect(exactCount).toBeGreaterThan(200);

    const prefixes = compileIdPrefixes(["a", "😀"]);
    const byPrefix = await sqlTable.selectDocIds("s", { where: prefixes.sql, params: prefixes.params, orderBy: null });
    expect(byPrefix.sort()).toEqual(
      entries.map((e) => e.docId).filter((id) => id.startsWith("a_") || id.startsWith("😀_")).sort(),
    );
  }, 60000);
});
