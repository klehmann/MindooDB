/**
 * Queries with a text clause on a database whose summary and full-text
 * index are tables of one SQLite database: the full-text matches join the
 * summary rows in one SQL query (filter, order also by score, count and
 * page in SQLite). The result is the same as on the path that searches
 * the full-text index apart and filters, sorts and pages in JavaScript.
 */
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";

import { BaseMindooTenantFactory } from "../core/BaseMindooTenantFactory";
import { InMemoryContentAddressedStore } from "../core/appendonlystores/InMemoryContentAddressedStore";
import { InMemoryLocalCacheStore, type LocalCacheStore } from "../core/cache/LocalCacheStore";
import { CacheManager } from "../core/cache/CacheManager";
import { SqliteSummaryTable, type SummaryTable, type SummaryTableSelect } from "../core/cache/SummaryTable";
import { SqliteFulltextTable, type FulltextTable } from "../core/cache/FulltextTable";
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

/** The summary table, counting the queries that joined full-text matches. */
class CountingSummaryTable extends SqliteSummaryTable {
  textSelects = 0;
  override async selectRows(key: string, select: SummaryTableSelect) {
    if (select.text) this.textSelects++;
    return super.selectRows(key, select);
  }
}

const WORDS = ["report", "budget", "meeting", "Müller", "Straße", "invoice", "lunch", "travel", "Rechnung", "Bericht"];
const FOLDERS = ["Inbox", "Archiv", "Ärger", "Zebra", ""];

function seed(i: number): Record<string, unknown> {
  const words = [WORDS[i % WORDS.length], WORDS[(i * 7) % WORDS.length], WORDS[(i * 3 + 1) % WORDS.length]];
  // "report" in many documents, a few times in some (different scores).
  const body = `${words.join(" ")} ${i % 4 === 0 ? "report report" : ""} note ${i}`;
  return {
    subject: `${WORDS[(i * 5) % WORDS.length]} ${i % 13}`,
    body,
    folder: FOLDERS[i % FOLDERS.length],
    amount: (i * 37) % 101,
  };
}

const SUMMARY_CONFIG = { indexes: [["folder", "amount"], "subject", "amount", "_lastModified"] };

const QUERIES: MindooQuery[] = [
  { text: { query: "report" } },
  { text: { query: "report" }, sortBy: [{ field: "amount", direction: "descending" }] },
  { text: { query: "report" }, filter: v.eq(v.field("folder"), "Inbox") },
  { text: { query: "report" }, filter: v.eq(v.field("folder"), "Archiv"), sortBy: [{ field: "subject" }] },
  { text: { query: "report budget" } },
  { text: { query: "report budget", combineWith: "OR" }, sortBy: [{ special: "textScore", direction: "ascending" }, { field: "amount" }] },
  { text: { query: "rep" } },
  { text: { query: "report", prefix: false } },
  { text: { query: "müller" }, sortBy: [{ field: "_lastModified", direction: "descending" }] },
  { text: { query: "report", fields: ["subject"] } },
  { text: { query: "report", fields: ["unknown"] } },
  { text: { query: "   " } },
  { text: { query: "nothingmatches" } },
  // Filters SQL cannot express exactly: narrowed in SQL, finished in JavaScript.
  { text: { query: "report" }, filter: v.contains(v.field("subject"), "eet"), sortBy: [{ field: "amount" }] },
  { text: { query: "report" }, sortBy: [{ expression: v.field("amount") }] },
  { text: { query: "invoice" }, idPrefix: "a", sortBy: [{ field: "subject" }] },
];

for (const separate of [false, true]) describe(`text queries ${separate ? "with the full-text index in another database (searched apart)" : "in one SQL query"}`, () => {
  const crypto = new NodeCryptoAdapter();
  let dir: string;
  let summaryTable: CountingSummaryTable;
  let tenant: MindooTenant;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "fts-sql-"));
    const file = path.join(dir, "cache.db");
    // One database, a connection per table (as createSqliteCacheStore).
    summaryTable = new CountingSummaryTable(createNodeSqliteExecutor(new DatabaseSync(file)), { collation: "root" });
    const fulltextTable = new SqliteFulltextTable(createNodeSqliteExecutor(new DatabaseSync(separate ? path.join(dir, "fts.db") : file)));
    const plainStore = new InMemoryLocalCacheStore();
    const cacheStore: LocalCacheStore & { getSummaryTable(): SummaryTable | null; getFulltextTable(): FulltextTable | null } = {
      get: (type, id) => plainStore.get(type, id),
      getMany: (type, ids) => plainStore.getMany(type, ids),
      put: (type, id, value) => plainStore.put(type, id, value),
      delete: (type, id) => plainStore.delete(type, id),
      list: (type) => plainStore.list(type),
      clear: () => plainStore.clear(),
      getSummaryTable: () => summaryTable,
      getFulltextTable: () => fulltextTable,
    };
    const factory = new BaseMindooTenantFactory(new PersistentInMemoryStoreFactory(), crypto, undefined, cacheStore);
    tenant = (
      await factory.createTenant({
        tenantId: "fts-sql-tenant",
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
    rmSync(dir, { recursive: true, force: true });
  });

  async function openSeeded(count: number): Promise<MindooDB> {
    const db = await tenant.openDB("mail");
    (db as any).getSummaryStore(SUMMARY_CONFIG);
    (db as any).getFullTextIndex({ enabled: true });
    await db.createDocuments(
      Array.from({ length: count }, (_, i) => ({ id: `${i % 2 === 0 ? "a" : "b"}_${String(i).padStart(4, "0")}`, initialValues: seed(i) })),
    );
    return db;
  }

  async function bothPaths(db: MindooDB, query: MindooQuery): Promise<[MindooQueryResult, MindooQueryResult]> {
    setSummarySqlMinEntries(Number.POSITIVE_INFINITY);
    const scan = await db.query!(query);
    setSummarySqlMinEntries(0);
    const sql = await db.query!(query);
    return [scan, sql];
  }

  it("answers text queries like the JavaScript path, paged and unpaged, and in SQL", async () => {
    const db = await openSeeded(300);
    for (const query of QUERIES) {
      const before = summaryTable.textSelects;
      const [scan, sql] = await bothPaths(db, query);
      expect({ query, result: sql }).toEqual({ query, result: scan });
      if (query.text!.query.trim() !== "" && !query.text!.fields?.includes("unknown")) {
        // Answered by a query that joined the full-text matches.
        expect({ query, joined: summaryTable.textSelects > before }).toEqual({ query, joined: !separate });
      }
      for (const [limit, offset] of [[1, 0], [7, 0], [5, 3], [50, 0], [0, 0]]) {
        const [scanPage, sqlPage] = await bothPaths(db, { ...query, limit, offset });
        expect({ query, limit, offset, result: sqlPage }).toEqual({ query, limit, offset, result: scanPage });
      }
      // Keyset paging continues the same way on both paths.
      let after: string | undefined;
      for (let page = 0; page < 8; page++) {
        const [scanPage, sqlPage] = await bothPaths(db, { ...query, limit: 11, after });
        expect({ query, page, result: sqlPage }).toEqual({ query, page, result: scanPage });
        if (!scanPage.nextCursor) break;
        after = scanPage.nextCursor;
      }
    }
  }, 120000);

  it("follows changes and deletions", async () => {
    const db = await openSeeded(120);
    await db.changeDoc(await db.getDocument("a_0002"), (d) => {
      d.getData().body = "report report report report";
    });
    await db.changeDoc(await db.getDocument("a_0004"), (d) => {
      d.getData().body = "nothing here";
      d.getData().subject = "nothing";
    });
    await db.deleteDocument("a_0008");
    for (const query of [{ text: { query: "report" }, limit: 10 }, { text: { query: "report" }, sortBy: [{ field: "subject" }] }] as MindooQuery[]) {
      const [scan, sql] = await bothPaths(db, query);
      expect(sql).toEqual(scan);
      const ids = sql.rows.map((row) => row.docId);
      expect(ids).not.toContain("a_0004");
      expect(ids).not.toContain("a_0008");
    }
    const best = await db.query!({ text: { query: "report" }, limit: 1 });
    expect(best.rows[0].docId).toBe("a_0002");
  }, 60000);
});
