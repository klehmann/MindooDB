/**
 * Include lookups (`MindooQuery.include`) on summaries kept in SQLite: the
 * children are looked up by their join keys (by id, or with SQL on the
 * summary table, lists included) instead of reading every entry of the
 * child summary. The results are the same as the scan's.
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

/** Counts full reads of the rows and lookups. */
class CountingSummaryTable extends SqliteSummaryTable {
  fullReads = 0;
  lookups = 0;
  override async readEntries(key: string, after: string | null, limit: number) {
    this.fullReads++;
    return super.readEntries(key, after, limit);
  }
  override async selectDocIds(key: string, select: SummaryTableSelect) {
    if (select.where?.includes("IN (")) this.lookups++;
    return super.selectDocIds(key, select);
  }
}

const COMPANIES = 60;

function companyId(i: number): string {
  return `co_${String(i).padStart(3, "0")}`;
}

/** Contacts referencing companies in every shape a join value takes. */
function contact(i: number): Record<string, unknown> {
  const values: Record<string, unknown> = {
    type: "contact",
    name: `Contact ${(i * 7919) % 1000}`,
    status: ["active", "inactive", "lead"][i % 3],
    score: (i * 37) % 100,
    // Mostly a single id, sometimes a list, sometimes missing or a number.
    companyId:
      i % 11 === 0
        ? [companyId(i % COMPANIES), companyId((i + 1) % COMPANIES)]
        : i % 17 === 0
          ? undefined
          : i % 19 === 0
            ? i % COMPANIES
            : companyId(i % COMPANIES),
    code: i % COMPANIES,
    flag: i % 2 === 0,
    managerId: i % 5 === 0 ? `ct_${String((i * 3) % 400).padStart(4, "0")}` : undefined,
  };
  for (const key of Object.keys(values)) if (values[key] === undefined) delete values[key];
  return values;
}

const QUERIES: MindooQuery[] = [
  {
    filter: v.eq(v.field("type"), "company"),
    sortBy: [{ field: "name" }],
    limit: 20,
    include: { contacts: { db: undefined as never, filter: v.eq(v.field("companyId"), v.parent("companyKey")), cardinality: "many", sortBy: [{ field: "name" }], limit: 50 } },
  },
  {
    filter: v.eq(v.field("type"), "company"),
    sortBy: [{ field: "name" }],
    include: {
      active: {
        db: undefined as never,
        filter: v.and(v.eq(v.field("companyId"), v.parent("companyKey")), v.eq(v.field("status"), "active")),
        cardinality: "many",
        sortBy: [{ field: "score", direction: "descending" }],
        limit: 5,
      },
    },
  },
  {
    // A residual filter SQL cannot express exactly.
    filter: v.eq(v.field("type"), "company"),
    limit: 15,
    sortBy: [{ field: "name" }],
    include: {
      some: { db: undefined as never, filter: v.and(v.eq(v.field("companyId"), v.parent("companyKey")), v.contains(v.field("name"), "1")), cardinality: "many" },
    },
  },
  {
    // Number keys (and booleans that must not match them).
    filter: v.eq(v.field("type"), "company"),
    limit: 25,
    sortBy: [{ field: "name" }],
    include: { byCode: { db: undefined as never, filter: v.eq(v.field("code"), v.parent("number")), cardinality: "many", sortBy: [{ field: "name" }] } },
  },
  {
    // By document id, with a nested lookup on a field.
    filter: v.exists(v.field("managerId")),
    sortBy: [{ field: "name" }],
    limit: 30,
    include: {
      manager: {
        db: undefined as never,
        filter: v.eq(v.docId(), v.parent("managerId")),
        cardinality: "one",
        include: { colleagues: { db: undefined as never, filter: v.eq(v.field("managerId"), v.parent("managerId")), cardinality: "many", limit: 3, sortBy: [{ field: "name" }] } },
      },
    },
  },
];

describe("include lookups on summaries in SQLite", () => {
  const crypto = new NodeCryptoAdapter();
  let contactsTable: CountingSummaryTable;
  let tenant: MindooTenant;

  beforeEach(async () => {
    const sqlite = new DatabaseSync(":memory:");
    contactsTable = new CountingSummaryTable(createNodeSqliteExecutor(sqlite), { collation: "root" });
    const plainStore = new InMemoryLocalCacheStore();
    const cacheStore: LocalCacheStore & { getSummaryTable(): SummaryTable | null } = {
      get: (type, id) => plainStore.get(type, id),
      getMany: (type, ids) => plainStore.getMany(type, ids),
      put: (type, id, value) => plainStore.put(type, id, value),
      delete: (type, id) => plainStore.delete(type, id),
      list: (type) => plainStore.list(type),
      clear: () => plainStore.clear(),
      getSummaryTable: () => contactsTable,
    };
    const factory = new BaseMindooTenantFactory(new PersistentInMemoryStoreFactory(), crypto, undefined, cacheStore);
    tenant = (
      await factory.createTenant({
        tenantId: "include-sql-tenant",
        adminName: "CN=admin/O=test",
        adminPassword: "adminpw",
        userName: "CN=user/O=test",
        userPassword: "userpw",
      })
    ).tenant;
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

  async function open(): Promise<{ companies: MindooDB; contacts: MindooDB }> {
    const companies = await tenant.openDB("companies");
    const contacts = await tenant.openDB("contacts");
    (companies as any).getSummaryStore({ indexes: ["name"] });
    (contacts as any).getSummaryStore({ indexes: ["companyId", "code", "managerId", "name"] });
    return { companies, contacts };
  }

  async function seed(): Promise<{ companies: MindooDB; contacts: MindooDB }> {
    const dbs = await open();
    await dbs.companies.createDocuments(
      Array.from({ length: COMPANIES }, (_, i) => ({
        id: companyId(i),
        initialValues: { type: "company", name: `Company ${(i * 31) % COMPANIES}`, companyKey: companyId(i), number: i % 7 === 0 ? true : i },
      })),
    );
    await dbs.contacts.createDocuments(
      Array.from({ length: 400 }, (_, i) => ({ id: `ct_${String(i).padStart(4, "0")}`, initialValues: contact(i) })),
    );
    return dbs;
  }

  function withDb(query: MindooQuery, contacts: MindooDB): MindooQuery {
    const bind = (includes: MindooQuery["include"]): MindooQuery["include"] =>
      includes &&
      Object.fromEntries(Object.entries(includes).map(([slot, include]) => [slot, { ...include, db: contacts, include: bind(include.include) }]));
    return { ...query, include: bind(query.include) };
  }

  it("answers includes like the scan, with lookups instead of reading every child", async () => {
    const { companies, contacts } = await seed();
    for (const [i, raw] of QUERIES.entries()) {
      const root = i === 4 ? contacts : companies;
      const query = withDb(raw, contacts);
      setSummarySqlMinEntries(Number.POSITIVE_INFINITY);
      const scan = await root.query!(query);
      setSummarySqlMinEntries(0);
      const lookups = contactsTable.lookups;
      const sql = await root.query!(query);
      expect({ i, result: sql }).toEqual({ i, result: scan });
      const attached = sql.rows.reduce((n, row) => n + Object.values(row.includes ?? {}).flat().filter(Boolean).length, 0);
      expect({ i, attached: attached > 0 }).toEqual({ i, attached: true });
      if (i !== 4) expect({ i, lookedUp: contactsTable.lookups > lookups }).toEqual({ i, lookedUp: true });
    }
  }, 120000);

  it("does not read every child row after a restart", async () => {
    await seed();
    await ((tenant as any).cacheManager as CacheManager).flush();
    replaceCacheManager();
    (tenant as any).databaseCache.clear();
    const { companies, contacts } = await open();
    setSummarySqlMinEntries(0);
    const fullReads = contactsTable.fullReads;
    const result = await companies.query!(withDb(QUERIES[0], contacts));
    expect(result.rows.length).toBe(20);
    expect(result.rows.some((row) => (row.includes?.contacts as unknown[]).length > 0)).toBe(true);
    expect(contactsTable.fullReads).toBe(fullReads);
  }, 120000);
});
