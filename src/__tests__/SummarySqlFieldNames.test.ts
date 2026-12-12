/**
 * Field names in summary SQL: a field name becomes part of the SQL text as a
 * JSON path literal (`'$."name"'`), so names with a quote must never reach
 * it. Filters, includes, aggregations and sort orders on such fields are
 * answered in JavaScript, and index declarations naming them are dropped.
 * A crafted name in a query or in the synced summary setup must not change
 * the SQL statement (it used to: `'` ended the literal).
 */
import { DatabaseSync } from "node:sqlite";

import { BaseMindooTenantFactory } from "../core/BaseMindooTenantFactory";
import { InMemoryContentAddressedStore } from "../core/appendonlystores/InMemoryContentAddressedStore";
import { InMemoryLocalCacheStore, type LocalCacheStore } from "../core/cache/LocalCacheStore";
import { SqliteSummaryTable, type SummaryTable, summaryIndexColumn, summaryValueColumn } from "../core/cache/SummaryTable";
import {
  MindooTenant,
  ContentAddressedStoreFactory,
  CreateStoreResult,
  OpenStoreOptions,
  StoreKind,
} from "../core/types";
import { NodeCryptoAdapter } from "../node/crypto/NodeCryptoAdapter";
import { createNodeSqliteExecutor } from "../node/appendonlystores/sqlite/NodeSqliteStore";
import { createViewLanguage } from "../core/expressions";
import { setSummarySqlMinEntries } from "../core/query/executeQuery";
import {
  compileAggregateFields,
  compileJoinKeyConditions,
  compileSummaryFilter,
  toSqlSortKeys,
} from "../core/indexing/summary/summarySql";
import {
  isIndexableSummaryField,
  resolveSummaryConfig,
  sanitizeSummaryConfig,
  summaryFieldPathLiteral,
} from "../core/indexing/summary/types";

const v = createViewLanguage<Record<string, unknown>>();

/** Ends the path literal and runs a subquery on another table (the old attack). */
const READ_PAYLOAD = "q' || char(34)) IS NULL AND CASE WHEN (SELECT count(*) FROM secret) > 0 THEN json('x') ELSE 1 END OR ('";
/** Ends the CREATE INDEX statement and runs DDL of its own (the old attack). */
const DDL_PAYLOAD = "n' || char(34)) ); DROP TABLE IF EXISTS secret; CREATE TABLE IF NOT EXISTS pwned(x); --";

const CONTEXT = { isPlainField: () => true, isSortField: () => true, collation: "root" as const };

describe("field names in summary SQL", () => {
  it("rejects names with quotes, backslashes, dots and control characters", () => {
    for (const name of ["status", "Kunde_Name", "größe", "a b", "a-b"]) {
      expect({ name, ok: isIndexableSummaryField(name) }).toEqual({ name, ok: true });
    }
    for (const name of ["", "Kunde's", "a\"b", "a\\b", "a.b", "a\u0000b", "a\nb", "toString", READ_PAYLOAD, DDL_PAYLOAD]) {
      expect({ name, ok: isIndexableSummaryField(name) }).toEqual({ name, ok: false });
    }
  });

  it("never puts a rejected name into SQL text", () => {
    expect(summaryFieldPathLiteral("status")).toBe(`'$."status"'`);
    expect(() => summaryFieldPathLiteral("Kunde's")).toThrow();
    expect(() => summaryIndexColumn(DDL_PAYLOAD)).toThrow();
    expect(() => summaryValueColumn(READ_PAYLOAD)).toThrow();
    expect(summaryIndexColumn("_lastModified")).toBe("last_modified");
  });

  it("leaves conditions on such fields to the evaluator", () => {
    for (const name of ["Kunde's", READ_PAYLOAD]) {
      for (const filter of [
        v.eq(v.field(name), "x"),
        v.eq(v.field(name), 3),
        v.gt(v.field(name), "x"),
        v.lt(v.field(name), 5),
        v.exists(v.field(name)),
        v.not(v.eq(v.field(name), true)),
        v.and(v.eq(v.field("type"), "x"), v.eq(v.field(name), "y")),
      ]) {
        const compiled = compileSummaryFilter(filter, CONTEXT);
        expect(compiled.sql).not.toContain(name);
        expect(compiled.exact).toBe(false);
      }
      expect(compileJoinKeyConditions(name, ["a"])).toBeNull();
      expect(compileAggregateFields([name], [])).toBeNull();
      expect(compileAggregateFields(["type"], [{ op: "sum", field: name }])).toBeNull();
      expect(toSqlSortKeys([{ field: name }], CONTEXT)).toBeNull();
    }
  });

  it("drops index declarations naming such fields", () => {
    const config = resolveSummaryConfig(sanitizeSummaryConfig({ indexes: ["Kunde's", DDL_PAYLOAD, ["name", "a'b"], "name"] }));
    expect(config.indexes).toEqual([["type"], ["_lastModified"], ["name"]]);
  });
});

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

describe("crafted field names against a SQLite summary table", () => {
  const crypto = new NodeCryptoAdapter();
  let sqlite: DatabaseSync;
  let statements: string[];
  let tenant: MindooTenant;

  beforeEach(async () => {
    sqlite = new DatabaseSync(":memory:");
    sqlite.exec("CREATE TABLE secret (v TEXT); INSERT INTO secret VALUES ('top');");
    statements = [];
    const executor = createNodeSqliteExecutor(sqlite);
    const recording = new Proxy(executor, {
      get(target, key) {
        const value = (target as unknown as Record<string | symbol, unknown>)[key];
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          if (typeof args[0] === "string") statements.push(args[0]);
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
    const table = new SqliteSummaryTable(recording, { collation: "root" });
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
        tenantId: "sql-field-names",
        adminName: "CN=admin/O=test",
        adminPassword: "adminpw",
        userName: "CN=user/O=test",
        userPassword: "userpw",
      })
    ).tenant;
    setSummarySqlMinEntries(0);
  }, 30000);

  afterEach(async () => {
    setSummarySqlMinEntries(2000);
    await (tenant as any).disposeCacheManager?.();
  });

  function tables(): string[] {
    return (sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>).map(
      (row) => row.name,
    );
  }

  it("answers queries on fields with a quote in JavaScript, with the right rows", async () => {
    const db = await tenant.openDB("contacts");
    (db as any).getSummaryStore({ indexes: ["name"] });
    await db.createDocuments([
      { id: "a", initialValues: { type: "contact", name: "Ann", "Kunde's": "yes" } },
      { id: "b", initialValues: { type: "contact", name: "Bob", "Kunde's": "no" } },
    ]);
    const result = await db.query!({ filter: v.eq(v.field("Kunde's"), "yes"), sortBy: [{ field: "name" }] });
    expect(result.rows.map((row: any) => row.docId)).toEqual(["a"]);
    const aggregated = await (db as any).aggregate({ groupBy: ["Kunde's"] });
    expect(aggregated.groups.map((group: any) => [group.key, group.count]).sort()).toEqual([[["no"], 1], [["yes"], 1]]);
    expect(statements.some((sql) => sql.includes("Kunde"))).toBe(false);
  }, 60000);

  it("does not run SQL from a crafted filter field name", async () => {
    const db = await tenant.openDB("contacts");
    (db as any).getSummaryStore({ indexes: ["name"] });
    await db.createDocuments([{ id: "a", initialValues: { type: "contact", name: "Ann" } }]);
    const result = await db.query!({ filter: v.eq(v.field(READ_PAYLOAD), "x"), sortBy: [{ field: "name" }] });
    expect(result.rows).toEqual([]);
    expect(statements.some((sql) => sql.includes("secret"))).toBe(false);
  }, 60000);

  it("does not run SQL from a crafted index name in the synced summary setup", async () => {
    const db = await tenant.openDB("contacts");
    await db.createDocuments([{ id: "a", initialValues: { type: "contact", name: "Ann" } }]);
    await (db as any).setSummarySetup({ indexes: [DDL_PAYLOAD, "name"] });
    (db as any).getSummaryStore();
    const result = await db.query!({ filter: v.eq(v.field("type"), "contact"), sortBy: [{ field: "name" }] });
    expect(result.rows.map((row: any) => row.docId)).toEqual(["a"]);
    expect(statements.some((sql) => sql.includes("pwned"))).toBe(false);
    expect(tables()).toContain("secret");
    expect(tables()).not.toContain("pwned");
  }, 60000);
});
