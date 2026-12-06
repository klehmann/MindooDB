/**
 * db.aggregate(): facets and totals per group, answered by one GROUP BY
 * query on the summary table where possible, else grouped in JavaScript.
 * Both give the same groups.
 */
import { DatabaseSync } from "node:sqlite";

import { BaseMindooTenantFactory } from "../core/BaseMindooTenantFactory";
import { InMemoryContentAddressedStore } from "../core/appendonlystores/InMemoryContentAddressedStore";
import { InMemoryLocalCacheStore, type LocalCacheStore } from "../core/cache/LocalCacheStore";
import { CacheManager } from "../core/cache/CacheManager";
import { SqliteSummaryTable, type SummaryTable, type SummaryTableSelect } from "../core/cache/SummaryTable";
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
import { createViewLanguage } from "../core/expressions";
import type { MindooAggregateRequest, MindooAggregateResult } from "../core/query/types";
import { setSummarySqlMinEntries } from "../core/query/executeQuery";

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



class CountingSummaryTable extends SqliteSummaryTable {
  aggregates = 0;
  override async aggregate(key: string, select: Parameters<SqliteSummaryTable["aggregate"]>[1]) {
    this.aggregates++;
    return super.aggregate(key, select);
  }
}

const REGIONS: unknown[] = ["Nord", "Süd", "nord", "", null, undefined, 1, "1", true];
const TAGS: unknown[] = [["a", "b"], ["a", "a"], [], ["b", 2], undefined, "a", [true, "c"], [null, "a"]];
const AMOUNTS: unknown[] = [10, 2.5, -3, "7", undefined, null, 0, 100, true];

function values(i: number): Record<string, unknown> {
  const out: Record<string, unknown> = {
    type: ["deal", "lead"][i % 2],
    region: REGIONS[(i * 5) % REGIONS.length],
    tags: TAGS[(i * 3) % TAGS.length],
    amount: AMOUNTS[(i * 7) % AMOUNTS.length],
    year: 2023 + (i % 3),
  };
  for (const key of Object.keys(out)) if (out[key] === undefined) delete out[key];
  return out;
}

const TOTALS = {
  sum: { op: "sum", field: "amount" },
  avg: { op: "avg", field: "amount" },
  min: { op: "min", field: "amount" },
  max: { op: "max", field: "amount" },
  count: { op: "count", field: "amount" },
} as const;

const REQUESTS: MindooAggregateRequest[] = [
  { groupBy: ["region"], totals: TOTALS },
  { groupBy: ["tags"], totals: { sum: TOTALS.sum } },
  { groupBy: ["region", "year"], totals: TOTALS, orderBy: "count", direction: "descending" },
  { groupBy: ["tags", "type"], filter: v.eq(v.field("type"), "deal") },
  { groupBy: ["year"], totals: TOTALS, idPrefix: "a" },
  { groupBy: ["region"], orderBy: "count", direction: "descending", limit: 3 },
  { groupBy: ["nothere"], totals: { n: { op: "count", field: "nothere" } } },
  // Not exact in SQL: grouped in JavaScript.
  { groupBy: ["region"], totals: TOTALS, filter: v.gt(v.field("amount"), 1) },
];

describe("db.aggregate", () => {
  const crypto = new NodeCryptoAdapter();
  let table: CountingSummaryTable;
  let tenant: MindooTenant;

  beforeEach(async () => {
    table = new CountingSummaryTable(createNodeSqliteExecutor(new DatabaseSync(":memory:")), { collation: "root" });
    const plainStore = new InMemoryLocalCacheStore();
    const cacheStore: LocalCacheStore & { getSummaryTable(): SummaryTable | null } = {
      get: (type, id) => plainStore.get(type, id),
      getMany: (type, ids) => plainStore.getMany(type, ids),
      put: (type, id, value) => plainStore.put(type, id, value),
      delete: (type, id) => plainStore.delete(type, id),
      list: (type) => plainStore.list(type),
      clear: () => plainStore.clear(),
      getSummaryTable: () => table,
    };
    const factory = new BaseMindooTenantFactory(new PersistentInMemoryStoreFactory(), crypto, undefined, cacheStore);
    tenant = (
      await factory.createTenant({
        tenantId: "aggregate-tenant",
        adminName: "CN=admin/O=test",
        adminPassword: "adminpw",
        userName: "CN=user/O=test",
        userPassword: "userpw",
      })
    ).tenant;
    const t = tenant as any;
    const old = t.cacheManager as any;
    if (old.timer) {
      clearTimeout(old.timer);
      old.timer = null;
    }
    old.disposed = true;
    t.cacheManager = new CacheManager(old.getStore(), { flushIntervalMs: 60000 });
  }, 30000);

  afterEach(async () => {
    setSummarySqlMinEntries(2000);
    await (tenant as any).disposeCacheManager?.();
  });

  async function seed(count: number): Promise<MindooDB> {
    const db = await tenant.openDB("deals");
    (db as any).getSummaryStore({ indexes: ["region", "type"] });
    await db.createDocuments(
      Array.from({ length: count }, (_, i) => ({ id: `${i % 2 === 0 ? "a" : "b"}_${String(i).padStart(4, "0")}`, initialValues: values(i) })),
    );
    return db;
  }

  async function bothPaths(db: MindooDB, request: MindooAggregateRequest): Promise<[MindooAggregateResult, MindooAggregateResult, boolean]> {
    setSummarySqlMinEntries(Number.POSITIVE_INFINITY);
    const memory = await db.aggregate!(request);
    setSummarySqlMinEntries(0);
    const before = table.aggregates;
    const sql = await db.aggregate!(request);
    return [memory, sql, table.aggregates > before];
  }

  it("groups like JavaScript does, in one SQL query", async () => {
    const db = await seed(500);
    for (const [i, request] of REQUESTS.entries()) {
      const [memory, sql, usedSql] = await bothPaths(db, request);
      // Floating-point sums may differ in the last bits by the order of addition.
      const round = (r: MindooAggregateResult) => ({
        ...r,
        groups: r.groups.map((g) => ({ ...g, totals: Object.fromEntries(Object.entries(g.totals).map(([k, x]) => [k, x === null ? null : Math.round(x * 1e9) / 1e9])) })),
      });
      expect({ i, result: round(sql) }).toEqual({ i, result: round(memory) });
      expect(memory.groups.length).toBeGreaterThan(0);
      expect({ i, usedSql }).toEqual({ i, usedSql: i < 7 });
    }
  }, 120000);

  it("counts list elements once per document and keeps 1, \"1\" and true apart", async () => {
    const db = await tenant.openDB("small");
    (db as any).getSummaryStore({ indexes: ["k"] });
    await db.createDocuments([
      { id: "x1", initialValues: { k: ["a", "a", "b"], n: 1 } },
      { id: "x2", initialValues: { k: "a", n: 2 } },
      { id: "x3", initialValues: { k: 1, n: "3" } },
      { id: "x4", initialValues: { k: "1", n: 4 } },
      { id: "x5", initialValues: { k: true } },
      { id: "x6", initialValues: { k: [] } },
      { id: "x7", initialValues: { n: 5 } },
    ]);
    for (const min of [Number.POSITIVE_INFINITY, 0]) {
      setSummarySqlMinEntries(min);
      const result = await db.aggregate!({ groupBy: ["k"], totals: { sum: { op: "sum", field: "n" }, avg: { op: "avg", field: "n" } } });
      expect(result.total).toBe(7);
      expect(result.groups).toEqual([
        { key: [1], count: 1, totals: { sum: null, avg: null } },
        { key: ["1"], count: 1, totals: { sum: 4, avg: 4 } },
        { key: ["a"], count: 2, totals: { sum: 3, avg: 1.5 } },
        { key: ["b"], count: 1, totals: { sum: 1, avg: 1 } },
        { key: [true], count: 1, totals: { sum: null, avg: null } },
        { key: [null], count: 1, totals: { sum: 5, avg: 5 } },
      ]);
    }
  }, 60000);
});
