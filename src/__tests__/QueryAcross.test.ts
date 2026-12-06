/**
 * Queries across several databases (queryAcross): with summaries in one
 * SQLite table, one SQL query selects, counts, orders and pages across
 * every source; otherwise the sources are queried and merged. Both give
 * the same rows, totals and cursors.
 */
import { DatabaseSync } from "node:sqlite";

import { BaseMindooTenantFactory } from "../core/BaseMindooTenantFactory";
import { InMemoryContentAddressedStore } from "../core/appendonlystores/InMemoryContentAddressedStore";
import { InMemoryLocalCacheStore, type LocalCacheStore } from "../core/cache/LocalCacheStore";
import { CacheManager } from "../core/cache/CacheManager";
import { SqliteSummaryTable, type SummaryTable, type SummaryTableSelect } from "../core/cache/SummaryTable";
import { queryAcross, type MindooQueryAcrossSource } from "../core/query/queryAcross";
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
import type { MindooQuery } from "../core/query/types";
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
  across = 0;
  override async selectRows(key: string, select: SummaryTableSelect) {
    if (select.summaryKeys) this.across++;
    return super.selectRows(key, select);
  }
}

const TYPES = ["deal", "lead", "note"];
const REGIONS = ["Nord", "Süd", "Ost", "West", ""];

function deal(i: number, db: number): Record<string, unknown> {
  const values: Record<string, unknown> = {
    type: TYPES[(i + db) % TYPES.length],
    region: REGIONS[(i * 3 + db) % REGIONS.length],
    amount: (i * 37 + db * 11) % 50,
    title: `Deal ${(i * 7919 + db) % 97}`,
    year: 2023 + ((i + db) % 3),
  };
  if (i % 13 === 0) delete values.amount;
  return values;
}

const QUERIES: Array<{ query: MindooQuery; filters?: Array<MindooQuery["filter"]> }> = [
  { query: { sortBy: [{ field: "amount", direction: "descending" }] } },
  { query: { filter: v.eq(v.field("type"), "deal"), sortBy: [{ field: "region" }, { field: "amount" }] } },
  { query: { sortBy: [{ field: "title" }] }, filters: [v.eq(v.field("year"), 2024), v.eq(v.field("year"), 2025), undefined] },
  { query: { filter: v.eq(v.field("region"), "Nord"), sortBy: [{ field: "_lastModified", direction: "descending" }] } },
  { query: { sortBy: [{ field: "amount" }], fields: ["amount", "region"] } },
  { query: { idPrefix: "a", sortBy: [{ field: "title" }] } },
  // Not exact in SQL: merged.
  { query: { filter: v.gte(v.field("amount"), 25), sortBy: [{ field: "amount" }] } },
  { query: { filter: v.contains(v.field("title"), "1"), sortBy: [{ field: "amount" }] } },
  { query: { sortBy: [{ expression: v.field("amount") }] } },
];

describe("queries across databases", () => {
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
        tenantId: "across-tenant",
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

  async function seed(): Promise<MindooDB[]> {
    const dbs: MindooDB[] = [];
    for (const [n, name] of ["sales", "archive", "partners"].entries()) {
      const db = await tenant.openDB(name);
      (db as any).getSummaryStore({ indexes: ["amount", "region", "title", ["type", "amount"]] });
      // Some ids exist in several databases: ties go by origin.
      await db.createDocuments(
        Array.from({ length: 150 + n * 40 }, (_, i) => ({ id: `${i % 2 === 0 ? "a" : "b"}_${String(i).padStart(4, "0")}`, initialValues: deal(i, n) })),
      );
      dbs.push(db);
    }
    return dbs;
  }

  async function bothPaths(sources: MindooQueryAcrossSource[], query: MindooQuery): Promise<[MindooQueryResult, MindooQueryResult, boolean]> {
    setSummarySqlMinEntries(Number.POSITIVE_INFINITY);
    const merged = await queryAcross(sources, query);
    setSummarySqlMinEntries(0);
    const before = table.across;
    const sql = await queryAcross(sources, query);
    return [merged, sql, table.across > before];
  }

  it("answers like the merge of the single-database queries, paged and with cursors", async () => {
    const dbs = await seed();
    for (const [i, { query, filters }] of QUERIES.entries()) {
      const sources = dbs.map((db, n) => ({ db, origin: ["s", "a", "p"][n], ...(filters ? { filter: filters[n] } : {}) }));
      const [merged, sql, usedSql] = await bothPaths(sources, query);
      expect({ i, result: sql }).toEqual({ i, result: merged });
      expect(merged.total).toBeGreaterThan(20);
      expect({ i, usedSql }).toEqual({ i, usedSql: i < 6 });
      for (const [limit, offset] of [[1, 0], [7, 0], [5, 3], [0, 0]]) {
        const [mergedPage, sqlPage] = await bothPaths(sources, { ...query, limit, offset });
        expect({ i, limit, offset, result: sqlPage }).toEqual({ i, limit, offset, result: mergedPage });
      }
      let after: string | undefined;
      const seen: string[] = [];
      for (let page = 0; page < 200; page++) {
        const [mergedPage, sqlPage] = await bothPaths(sources, { ...query, limit: 37, after });
        expect({ i, page, result: sqlPage }).toEqual({ i, page, result: mergedPage });
        seen.push(...sqlPage.rows.map((row) => `${row.origin}/${row.docId}`));
        if (!mergedPage.nextCursor) break;
        after = mergedPage.nextCursor;
      }
      // Paging with cursors visits every row once.
      expect(seen).toEqual(merged.rows.map((row) => `${row.origin}/${row.docId}`));
    }
  }, 300000);

  it("checks the sources and tags rows with their origin", async () => {
    const [sales, archive] = await seed();
    const result = await queryAcross([{ db: sales }, { db: archive }], { sortBy: [{ field: "amount" }], limit: 500 });
    const origins = new Set(result.rows.map((row) => row.origin));
    expect(origins.size).toBe(2);
    await expect(queryAcross([{ db: sales }, { db: sales }], {})).rejects.toThrow(/Duplicate source origin/);
    await expect(queryAcross([], {})).rejects.toThrow(/at least one source/);
    await expect(queryAcross([{ db: sales }], { filter: v.eq(v.field("nope"), 1) })).resolves.toBeDefined();
  }, 120000);
});
