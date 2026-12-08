/**
 * db.query({ related }): figures about related documents per row (count
 * and totals), computed before paging so they can filter (require,
 * having) and order the rows. Both execution paths (summary entries in
 * memory, summary table in SQLite) must give the same result.
 */
import { DatabaseSync } from "node:sqlite";
import { jest } from "@jest/globals";

import { BaseMindooTenantFactory } from "../core/BaseMindooTenantFactory";
import { InMemoryContentAddressedStore } from "../core/appendonlystores/InMemoryContentAddressedStore";
import { InMemoryLocalCacheStore, type LocalCacheStore } from "../core/cache/LocalCacheStore";
import { CacheManager } from "../core/cache/CacheManager";
import { SqliteSummaryTable, type SummaryTable } from "../core/cache/SummaryTable";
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
import type { MindooQuery, MindooQueryResult } from "../core/query/types";
import { setSummarySqlMinEntries } from "../core/query/executeQuery";
import { queryAcross } from "../core/query/queryAcross";
import { resetRelatedFigureCache } from "../core/query/executeQueryRelated";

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

async function waitFor(condition: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor: condition not met within timeout");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const CUSTOMERS = 240;
const id = (prefix: string, i: number) => `${prefix}_${String(i).padStart(4, "0")}`;
const AMOUNTS: unknown[] = [100, 25.5, 7, "12", null, 300, 0, 42];

interface Invoice {
  id: string;
  customerId?: unknown;
  status: string;
  amount?: unknown;
}

function invoices(): Invoice[] {
  const out: Invoice[] = [];
  let n = 0;
  for (let c = 0; c < CUSTOMERS; c++) {
    for (let k = 0; k < c % 5; k++) {
      const amount = AMOUNTS[n % AMOUNTS.length];
      out.push({
        id: id("inv", n),
        customerId: id("c", c),
        status: (n + c) % 3 === 0 ? "paid" : "open",
        ...(amount === null ? {} : { amount }),
      });
      n++;
    }
  }
  // Without or with an unknown customer: belong to no row.
  out.push({ id: id("inv", n++), status: "open", amount: 5 });
  out.push({ id: id("inv", n++), customerId: "c_9999", status: "open", amount: 5 });
  // A number id must not join the string id of a customer.
  out.push({ id: id("inv", n++), customerId: 3, status: "open", amount: 5 });
  return out;
}

/** The figures in plain JavaScript: open invoices per customer. */
function expectedOpen(): Map<string, { count: number; sum: number | null; max: number | null }> {
  const out = new Map<string, { count: number; sum: number | null; max: number | null }>();
  for (const invoice of invoices()) {
    if (invoice.status !== "open" || typeof invoice.customerId !== "string") continue;
    const figures = out.get(invoice.customerId) ?? { count: 0, sum: null, max: null };
    figures.count++;
    if (typeof invoice.amount === "number") {
      figures.sum = (figures.sum ?? 0) + invoice.amount;
      figures.max = figures.max === null ? invoice.amount : Math.max(figures.max, invoice.amount);
    }
    out.set(invoice.customerId, figures);
  }
  return out;
}

describe("db.query related", () => {
  const crypto = new NodeCryptoAdapter();
  let table: SqliteSummaryTable;
  let tenant: MindooTenant;
  let customersDb: MindooDB;
  let invoicesDb: MindooDB;

  beforeAll(async () => {
    table = new SqliteSummaryTable(createNodeSqliteExecutor(new DatabaseSync(":memory:")), { collation: "root" });
    const plainStore = new InMemoryLocalCacheStore();
    const cacheStore: LocalCacheStore & { getSummaryTable(): SummaryTable | null } = {
      get: (type, docId) => plainStore.get(type, docId),
      getMany: (type, ids) => plainStore.getMany(type, ids),
      put: (type, docId, value) => plainStore.put(type, docId, value),
      delete: (type, docId) => plainStore.delete(type, docId),
      list: (type) => plainStore.list(type),
      clear: () => plainStore.clear(),
      getSummaryTable: () => table,
    };
    const factory = new BaseMindooTenantFactory(new PersistentInMemoryStoreFactory(), crypto, undefined, cacheStore);
    tenant = (
      await factory.createTenant({
        tenantId: "related-tenant",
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

    customersDb = await tenant.openDB("customers");
    (customersDb as any).getSummaryStore({ indexes: ["type", "region"] });
    await customersDb.createDocuments(
      Array.from({ length: CUSTOMERS }, (_, i) => ({
        id: id("c", i),
        initialValues: { type: "customer", name: `Customer ${i}`, region: ["Nord", "Süd", "West"][i % 3] },
      }))
    );
    invoicesDb = await tenant.openDB("invoices");
    (invoicesDb as any).getSummaryStore({ indexes: ["customerId", "status"] });
    await invoicesDb.createDocuments(
      invoices().map(({ id: docId, ...values }) => ({ id: docId, initialValues: { type: "invoice", ...values } }))
    );
  }, 60000);

  afterEach(() => {
    setSummarySqlMinEntries(2000);
  });

  afterAll(async () => {
    await (tenant as any).disposeCacheManager?.();
  });

  const openInvoices = (extra: Partial<NonNullable<MindooQuery["related"]>[string]> = {}) => ({
    db: invoicesDb,
    filter: v.and(v.eq(v.field("customerId"), v.parentDocId()), v.eq(v.field("status"), "open")),
    totals: { open: { op: "sum" as const, field: "amount" }, largest: { op: "max" as const, field: "amount" } },
    ...extra,
  });

  /** The query answered in memory and in SQL: both results must be equal. */
  async function bothPaths(query: MindooQuery): Promise<MindooQueryResult> {
    // Each path computes its own figures, not the other's cached ones.
    resetRelatedFigureCache();
    setSummarySqlMinEntries(Number.POSITIVE_INFINITY);
    const memory = await customersDb.query!(query);
    resetRelatedFigureCache();
    setSummarySqlMinEntries(0);
    const aggregate = jest.spyOn(table, "aggregate");
    const sql = await customersDb.query!(query);
    // Related on a field: the figures come from one GROUP BY per entry.
    const onField = Object.values(query.related ?? {}).filter((entry) => !entry.localKey).length;
    expect(aggregate).toHaveBeenCalledTimes(onField);
    aggregate.mockRestore();
    expect(sql).toEqual(memory);
    return memory;
  }

  it("reports count and totals per row without leaving rows out", async () => {
    const result = await bothPaths({
      filter: v.eq(v.field("type"), "customer"),
      related: { invoices: openInvoices() },
      fields: ["name"],
    });
    const expected = expectedOpen();
    expect(result.total).toBe(CUSTOMERS);
    for (const row of result.rows) {
      const figures = expected.get(row.docId);
      expect({ id: row.docId, related: row.related }).toEqual({
        id: row.docId,
        related: { invoices: { count: figures?.count ?? 0, totals: { open: figures?.sum ?? null, largest: figures?.max ?? null } } },
      });
    }
  }, 60000);

  it("keeps rows with (require: some) and without (require: none) related documents", async () => {
    const expected = expectedOpen();
    const some = await bothPaths({ filter: v.eq(v.field("type"), "customer"), related: { invoices: openInvoices({ require: "some" }) } });
    const withOpen = [...expected.keys()].filter((docId) => docId < id("c", CUSTOMERS)).sort();
    expect(some.rows.map((row) => row.docId)).toEqual(withOpen);
    expect(some.total).toBe(withOpen.length);

    const none = await bothPaths({
      filter: v.eq(v.field("region"), "Nord"),
      related: { invoices: openInvoices({ require: "none", totals: undefined }) },
    });
    const nord = Array.from({ length: CUSTOMERS }, (_, i) => i).filter((i) => i % 3 === 0).map((i) => id("c", i));
    expect(none.rows.map((row) => row.docId)).toEqual(nord.filter((docId) => !expected.has(docId)));
    expect(none.rows.every((row) => row.related!.invoices.count === 0)).toBe(true);
  }, 60000);

  it("filters by having and orders and pages by a total", async () => {
    const expected = expectedOpen();
    const query: MindooQuery = {
      filter: v.eq(v.field("type"), "customer"),
      related: { invoices: openInvoices({ having: 'v.gte(v.field("open"), 100)' }) },
      sortBy: [{ related: "invoices", total: "open", direction: "descending" }],
      fields: ["name"],
      limit: 7,
    };
    const want = [...expected.entries()]
      .filter(([, figures]) => (figures.sum ?? -Infinity) >= 100)
      .sort((a, b) => b[1].sum! - a[1].sum! || a[0].localeCompare(b[0]))
      .map(([docId]) => docId);
    expect(want.length).toBeGreaterThan(20);

    for (const min of [Number.POSITIVE_INFINITY, 0]) {
      resetRelatedFigureCache();
      setSummarySqlMinEntries(min);
      const seen: string[] = [];
      let after: string | undefined;
      do {
        const page = await customersDb.query!({ ...query, after });
        expect(page.total).toBe(want.length);
        seen.push(...page.rows.map((row) => row.docId));
        after = page.nextCursor;
      } while (after);
      expect(seen).toEqual(want);
    }

    // By count, ascending: rows without invoices first.
    const byCount = await bothPaths({
      filter: v.eq(v.field("type"), "customer"),
      related: { invoices: openInvoices() },
      sortBy: [{ related: "invoices", direction: "ascending" }],
      limit: 3,
    });
    expect(byCount.rows.map((row) => row.related!.invoices.count)).toEqual([0, 0, 0]);

    // Rows without a total come last in either direction.
    for (const direction of ["ascending", "descending"] as const) {
      const all = await bothPaths({
        filter: v.eq(v.field("type"), "customer"),
        related: { invoices: openInvoices() },
        sortBy: [{ related: "invoices", total: "open", direction }],
      });
      const totals = all.rows.map((row) => row.related!.invoices.totals.open);
      const firstNull = totals.indexOf(null);
      expect(firstNull).toBeGreaterThan(0);
      expect(totals.slice(firstNull).every((total) => total === null)).toBe(true);
    }
  }, 60000);

  it("joins by document id over a list (localKey) and counts each related document once", async () => {
    const meetings = await tenant.openDB("meetings");
    (meetings as any).getSummaryStore({ indexes: ["type"] });
    await meetings.createDocuments([
      { id: "m_1", initialValues: { type: "meeting", participantIds: ["c_0001", "c_0002", "c_0001", "nobody"] } },
      { id: "m_2", initialValues: { type: "meeting", participantIds: [] } },
      { id: "m_3", initialValues: { type: "meeting", participantIds: "c_0004" } },
      { id: "m_4", initialValues: { type: "meeting" } },
    ]);
    const vipQuery: MindooQuery = {
      filter: v.eq(v.field("type"), "meeting"),
      related: {
        people: {
          db: customersDb,
          localKey: "participantIds",
          filter: v.eq(v.field("region"), "Süd"),
          totals: { named: { op: "count", field: "name" } },
        },
      },
    };
    for (const min of [Number.POSITIVE_INFINITY, 0]) {
      resetRelatedFigureCache();
      setSummarySqlMinEntries(min);
      const result = await meetings.query!(vipQuery);
      expect(result.rows.map((row) => [row.docId, row.related!.people])).toEqual([
        // c_0001 (Süd) once, c_0002 is West.
        ["m_1", { count: 1, totals: { named: 1 } }],
        // count totals are 0, not null, as in db.aggregate().
        ["m_2", { count: 0, totals: { named: 0 } }],
        ["m_3", { count: 1, totals: { named: 1 } }],
        ["m_4", { count: 0, totals: { named: 0 } }],
      ]);
      const required = await meetings.query!({ ...vipQuery, related: { people: { ...vipQuery.related!.people, require: "some" } } });
      expect(required.rows.map((row) => row.docId)).toEqual(["m_1", "m_3"]);
    }
  }, 60000);

  it("rejects what it cannot answer", async () => {
    const base = { filter: v.eq(v.field("type"), "customer") };
    const cases: Array<[MindooQuery, RegExp]> = [
      [{ ...base, related: { x: { ...openInvoices(), bogus: 1 } as any } }, /unknown property "bogus"/],
      [{ ...base, related: { x: openInvoices({ require: "all" as any }) } }, /invalid require/],
      [{ ...base, related: { x: openInvoices({ having: 'v.gt(v.field("name"), 1)' }) } }, /can only read "count", "open", "largest"/],
      [{ ...base, related: { x: { db: invoicesDb, filter: v.eq(v.field("status"), "open") } } }, /does not reference the parent/],
      [{ ...base, related: { x: openInvoices() }, sortBy: [{ related: "y" }] }, /does not define/],
      [{ ...base, related: { x: openInvoices() }, sortBy: [{ related: "x", total: "nope" }] }, /total "nope"/],
      [{ ...base, sortBy: [{ related: "x" }] }, /no related entries/],
      [{ ...base, related: Object.fromEntries(["a", "b", "c", "d", "e"].map((k) => [k, openInvoices()])) }, /at most 4/],
      [{ ...base, related: { x: { ...openInvoices(), totals: { count: { op: "sum", field: "amount" } } } } }, /reserved/],
      [{ ...base, related: { x: { ...openInvoices(), totals: { s: { op: "sum", field: "notcovered.deep" } } } } }, /Related "x": Field/],
    ];
    for (const [query, message] of cases) {
      await expect(customersDb.query!(query)).rejects.toThrow(message);
    }
    await expect(customersDb.query!({ ...base, related: { x: openInvoices() } }, { allowFullScan: true })).rejects.toThrow(
      /allowFullScan/
    );
    await expect(queryAcross([{ db: customersDb }], { ...base, related: { x: openInvoices() } })).rejects.toThrow(/do not support related/);

    // A list joined on a field could count a related document twice.
    const tags = await tenant.openDB("tags");
    (tags as any).getSummaryStore({});
    await tags.createDocuments([{ id: "t_1", initialValues: { codes: ["c_0001", "c_0002"] } }]);
    await expect(
      tags.query!({
        related: { inv: { db: invoicesDb, filter: v.eq(v.field("customerId"), v.parent("codes")) } },
      })
    ).rejects.toThrow(/holds a list/);
  }, 60000);

  it("reuses the figures while the related summary is unchanged", async () => {
    resetRelatedFigureCache();
    setSummarySqlMinEntries(0);
    const aggregate = jest.spyOn(table, "aggregate");
    const query: MindooQuery = {
      filter: v.eq(v.field("type"), "customer"),
      related: { invoices: openInvoices({ require: "some" }) },
      sortBy: [{ related: "invoices", total: "open", direction: "descending" }],
      limit: 3,
    };
    const first = await customersDb.query!(query);
    await customersDb.query!(query);
    expect(aggregate).toHaveBeenCalledTimes(1);

    // A change of the rows' own database: the figures still hold.
    const customer = await customersDb.getDocument(first.rows[0].docId);
    await customersDb.changeDoc(customer, (d) => {
      d.getData().name = "Renamed";
    });
    const renamed = await customersDb.query!(query);
    expect(aggregate).toHaveBeenCalledTimes(1);
    expect(renamed.rows[0].fields.name).toBe("Renamed");
    // Rows get copies: changing one must not change the cached figures.
    renamed.rows[0].related!.invoices.totals.open = -1;
    expect((await customersDb.query!(query)).rows[0].related!.invoices.totals.open).toBe(first.rows[0].related!.invoices.totals.open);

    // A change of the related database: computed again.
    await invoicesDb.createDocuments([
      { id: "inv_cache", initialValues: { type: "invoice", customerId: "c_0003", status: "open", amount: 5e6 } },
    ]);
    const after = await customersDb.query!(query);
    expect(aggregate).toHaveBeenCalledTimes(2);
    expect(after.rows[0].docId).toBe("c_0003");
    aggregate.mockRestore();
  }, 60000);

  it("pushes a live result when a related document changes", async () => {
    const results: MindooQueryResult[] = [];
    const subscription = customersDb.queryLive!(
      {
        filter: v.eq(v.field("type"), "customer"),
        related: { invoices: openInvoices({ require: "some" }) },
        sortBy: [{ related: "invoices", total: "open", direction: "descending" }],
        limit: 1,
      },
      (result) => results.push(result)
    );
    await waitFor(() => results.length === 1);
    const before = results[0].total;

    // A big open invoice for a customer without one: new top row.
    await invoicesDb.createDocuments([
      { id: "inv_live", initialValues: { type: "invoice", customerId: "c_0000", status: "open", amount: 1e7 } },
    ]);
    await waitFor(() => results.length === 2);
    expect(results[1].total).toBe(before + 1);
    expect(results[1].rows[0].docId).toBe("c_0000");
    expect(results[1].rows[0].related!.invoices.totals.open).toBe(1e7);
    subscription.unsubscribe();
  }, 30000);
});
