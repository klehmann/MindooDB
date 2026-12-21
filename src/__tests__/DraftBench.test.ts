/**
 * Opt-in benchmark of drafts (docs/drafts.md) on a database of deals:
 * opening a draft, an agent run changing N documents in it, queries and
 * aggregates in the draft against the live database, commit and discard.
 *
 *   BENCH_DRAFT=1 npm test -- DraftBench
 *
 * Environment:
 * - BENCH_DEALS (default 5000): documents in the live database (concept: 50000)
 * - BENCH_TOUCHED (default "100,10000"): documents the draft changes, per round
 * - BENCH_WORKERS (default 4): materialization worker threads (0: inline)
 */
import { buildSync } from "esbuild";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import * as path from "path";
import { DatabaseSync } from "node:sqlite";

import { BaseMindooTenantFactory } from "../core/BaseMindooTenantFactory";
import { InMemoryContentAddressedStore } from "../core/appendonlystores/InMemoryContentAddressedStore";
import { InMemoryLocalCacheStore } from "../core/cache/LocalCacheStore";
import { CacheManager } from "../core/cache/CacheManager";
import { SqliteSummaryTable, withSummaryTable } from "../core/cache/SummaryTable";
import { SqliteFulltextTable, withFulltextTable } from "../core/cache/FulltextTable";
import { StoreKind, type ContentAddressedStoreFactory, type CreateStoreResult, type MindooDB, type OpenStoreOptions } from "../core/types";
import { NodeCryptoAdapter } from "../node/crypto/NodeCryptoAdapter";
import { NodeMaterializationPool } from "../node/materialize/NodeMaterializationPool";
import { InlineMaterializationPool } from "../core/materialize/pool";
import { createNodeSqliteExecutor } from "../node/appendonlystores/sqlite/NodeSqliteStore";
import { setSummarySqlMinEntries } from "../core/query/executeQuery";
import { createViewLanguage } from "../core/expressions";
import { MindooLogger, LogLevel } from "../core/logging";
import { ColumnSorting, TotalMode, VirtualViewColumn, VirtualViewFactory } from "../core/indexing/virtualviews";
import { SqlViewIndex } from "../core/indexing/virtualviews/sql/SqlViewIndex";

const RUN = process.env.BENCH_DRAFT === "1";
const DEALS = Number(process.env.BENCH_DEALS ?? 5000);
const TOUCHED = (process.env.BENCH_TOUCHED ?? "100,10000").split(",").map(Number).filter((n) => n > 0);
const WORKERS = Number(process.env.BENCH_WORKERS ?? 4);
const STAGES = ["lead", "qualified", "proposal", "negotiation", "won", "lost"];
const v = createViewLanguage<Record<string, unknown>>();

class PersistentInMemoryStoreFactory implements ContentAddressedStoreFactory {
  readonly stores = new Map<string, CreateStoreResult>();
  createStore(dbId: string, options?: OpenStoreOptions): CreateStoreResult {
    let created = this.stores.get(dbId);
    if (!created) {
      created = {
        docStore: new InMemoryContentAddressedStore(dbId, StoreKind.docs, undefined, options),
        attachmentStore: new InMemoryContentAddressedStore(dbId, StoreKind.attachments, undefined, options),
      };
      this.stores.set(dbId, created);
    }
    return created;
  }
}

function bundleWorker(): string {
  const outfile = path.join(__dirname, "..", "..", ".tmp", "materialize-worker", "materializeWorker.js");
  buildSync({
    entryPoints: [path.join(__dirname, "..", "node", "materialize", "materializeWorker.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    packages: "external",
    outfile,
    logLevel: "silent",
  });
  return outfile;
}

/** Statements of the draft's virtual summary, for BENCH_EXPLAIN=1. */
const overlayStatements = new Map<string, unknown[]>();
function recording<T extends { all: (sql: string, params?: any[]) => Promise<any[]> }>(executor: T): T {
  const all = executor.all.bind(executor);
  executor.all = (sql: string, params?: any[]) => {
    if (process.env.BENCH_EXPLAIN === "1" && params?.some((p) => typeof p === "string" && p.endsWith("#overlay")) && !sql.startsWith("EXPLAIN")) {
      overlayStatements.set(sql, params);
    }
    return all(sql, params);
  };
  return executor;
}

/** Median of `runs` timings of `work` in ms. */
async function median(runs: number, work: () => Promise<unknown>): Promise<number> {
  const times: number[] = [];
  for (let i = 0; i < runs; i++) {
    const started = performance.now();
    await work();
    times.push(performance.now() - started);
  }
  times.sort((a, b) => a - b);
  return Math.round(times[Math.floor(times.length / 2)] * 10) / 10;
}

(RUN ? describe : describe.skip)("draft benchmark", () => {
  it("opens, edits, queries, commits and discards a draft", async () => {
    const log = (...a: unknown[]) => console.log("[draft]", ...a);
    const dir = mkdtempSync(path.join(tmpdir(), "mindoodb-draft-"));
    const sqlite = new DatabaseSync(path.join(dir, "cache.sqlite"));
    sqlite.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
    const crypto = new NodeCryptoAdapter();
    const factory = new BaseMindooTenantFactory(
      new PersistentInMemoryStoreFactory(),
      crypto,
      new MindooLogger(LogLevel.ERROR, "bench", true),
      withFulltextTable(
        withSummaryTable(new InMemoryLocalCacheStore(), new SqliteSummaryTable(recording(createNodeSqliteExecutor(sqlite)))),
        new SqliteFulltextTable(createNodeSqliteExecutor(sqlite)),
      ),
    );
    const { tenant } = await factory.createTenant({
      tenantId: "draft-bench",
      adminName: "CN=admin/O=bench",
      adminPassword: "adminpw",
      userName: "CN=anna/O=bench",
      userPassword: "userpw",
    });
    const t = tenant as any;
    const old = t.cacheManager;
    if (old?.timer) clearTimeout(old.timer);
    if (old) {
      old.timer = null;
      old.disposed = true;
    }
    t.cacheManager = new CacheManager(old.getStore(), { flushIntervalMs: 3_600_000 });
    const pool = WORKERS > 0 ? new NodeMaterializationPool({ size: WORKERS, workerScript: bundleWorker() }) : new InlineMaterializationPool(crypto.getSubtle());
    t.setMaterializationPool(pool);
    setSummarySqlMinEntries(0);
    try {
      const live: MindooDB = await tenant.openDB("crm");
      live.setSummaryAutoUpdateEnabled!(false);
      live.getSummaryStore!({ include: ["stage", "amount", "owner", "title"], indexes: [["stage"], ["amount"]] });
      let seed = 42;
      const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
      let started = performance.now();
      for (let i = 0; i < DEALS; i += 1000) {
        await live.createDocuments(
          Array.from({ length: Math.min(1000, DEALS - i) }, (_, k) => ({
            initialValues: {
              title: `Deal ${i + k}`,
              stage: STAGES[Math.floor(rnd() * STAGES.length)],
              amount: Math.round(1000 + rnd() * 99000),
              owner: `user${Math.floor(rnd() * 25)}`,
            },
          })),
        );
      }
      log(`live: ${DEALS} deals created in ${((performance.now() - started) / 1000).toFixed(1)} s`);
      started = performance.now();
      await live.query!({ limit: 1 });
      log(`live: summary built in ${((performance.now() - started) / 1000).toFixed(1)} s`);
      await live.setFulltextSetup!({ enabled: true, include: ["title"] } as any);
      started = performance.now();
      await live.searchText!("deal");
      log(`live: full-text index built in ${((performance.now() - started) / 1000).toFixed(1)} s`);
      const ids = [...(await live.getAllDocumentIds())];

      const queries = {
        aggregate: (db: MindooDB) => db.aggregate!({ groupBy: ["stage"], totals: { sum: { field: "amount", op: "sum" } } } as any),
        page: (db: MindooDB) => db.query!({ filter: v.eq(v.field("stage"), "won"), sortBy: [{ field: "amount", direction: "descending" }], limit: 50 }),
        count: (db: MindooDB) => db.query!({ filter: v.gt(v.field("amount"), 50000), limit: 0 }),
        search: (db: MindooDB) => db.searchText!("deal 4711", { limit: 20 }),
        textQuery: (db: MindooDB) => db.query!({ text: { query: "deal" }, filter: v.eq(v.field("stage"), "won"), limit: 50 } as any),
      };
      const liveTimes = {
        aggregate: await median(7, () => queries.aggregate(live)),
        page: await median(7, () => queries.page(live)),
        count: await median(7, () => queries.count(live)),
        search: await median(7, () => queries.search(live)),
        textQuery: await median(7, () => queries.textQuery(live)),
      };
      log(`live queries (ms): ${JSON.stringify(liveTimes)}`);

      // A view kept in SQLite (category stage, sorted by title, sum of amount).
      const viewSql = createNodeSqliteExecutor(sqlite);
      const buildView = async (db: MindooDB) => {
        const builder = VirtualViewFactory.createView();
        builder.addColumn(VirtualViewColumn.category("stage", { sorting: ColumnSorting.ASCENDING }));
        builder.addColumn(VirtualViewColumn.sorted("title", ColumnSorting.ASCENDING));
        builder.addColumn(VirtualViewColumn.total("amount", TotalMode.SUM));
        return builder.withDB("crm", db).build();
      };
      started = performance.now();
      const liveView = await buildView(live);
      await liveView.useSqlStorage(viewSql, "deals", "v1");
      await liveView.update();
      await liveView.sqlSettled();
      log(`live: SQL view built in ${((performance.now() - started) / 1000).toFixed(1)} s`);

      for (const touched of TOUCHED) {
        const n = Math.min(touched, ids.length);
        started = performance.now();
        const draft = await tenant.startDraft!();
        const inDraft = await draft.openDB("crm");
        const openMs = performance.now() - started;
        started = performance.now();
        await inDraft.query!({ limit: 1 });
        const firstQueryMs = performance.now() - started;
        // The agent run: every k-th deal gets a new stage and amount (one change each).
        const step = Math.max(1, Math.floor(ids.length / n));
        started = performance.now();
        let changed = 0;
        for (let i = 0; i < ids.length && changed < n; i += step, changed++) {
          const doc = await inDraft.getDocument(ids[i]);
          await inDraft.applyDocumentUpdate!(doc, { set: { stage: "won", amount: 100 + changed, title: `Deal ${4711 + changed} renamed` } }, {
            attribution: { kind: "agent", via: "webmcp", tool: "deal_update", runId: "bench" },
          });
        }
        const editMs = performance.now() - started;
        started = performance.now();
        await inDraft.query!({ limit: 1 });
        const catchUpMs = performance.now() - started;
        const draftTimes = {
          aggregate: await median(7, () => queries.aggregate(inDraft)),
          page: await median(7, () => queries.page(inDraft)),
          count: await median(7, () => queries.count(inDraft)),
          search: await median(7, () => queries.search(inDraft)),
          textQuery: await median(7, () => queries.textQuery(inDraft)),
        };
        const rows = Number((sqlite.prepare("SELECT count(*) AS n FROM summary_row WHERE summary_key LIKE ?").get(`%/draft/${draft.id}/summary`) as { n: number }).n);
        log(
          `draft ${changed} docs: open ${openMs.toFixed(0)} ms, first query ${firstQueryMs.toFixed(0)} ms, ` +
            `agent run ${(editMs / 1000).toFixed(1)} s (${(editMs / changed).toFixed(2)} ms/doc), summary catch-up ${catchUpMs.toFixed(0)} ms, ` +
            `draft rows ${rows}`,
        );
        log(`draft ${changed} docs queries (ms): ${JSON.stringify(draftTimes)}`);
        started = performance.now();
        const draftView = await buildView(inDraft);
        await draftView.useSqlStorage(viewSql, SqlViewIndex.draftViewId("deals", draft.id), "v1", { copyFrom: "deals" });
        const copyMs = performance.now() - started;
        let applied = 0;
        draftView.onDidUpdate((stats) => {
          applied += stats.addedCount + stats.removedCount;
        });
        started = performance.now();
        await draftView.update();
        await draftView.sqlSettled();
        log(`draft ${changed} docs: SQL view copy ${copyMs.toFixed(0)} ms, then ${(performance.now() - started).toFixed(0)} ms for ${applied} row changes`);
        for (const [statement, params] of overlayStatements) {
          const plan = sqlite.prepare(`EXPLAIN QUERY PLAN ${statement}`).all(...(params as any[])) as Array<{ detail: string }>;
          log(`PLAN ${statement.slice(0, 400)}\n  ${plan.map((row) => row.detail).join("\n  ")}`);
        }
        overlayStatements.clear();
        const won = await queries.page(inDraft);
        expect(won.rows.length).toBe(50);

        started = performance.now();
        const changes = await draft.listChanges();
        const listMs = performance.now() - started;
        expect(changes[0].changed).toBe(changed);
        if (touched === TOUCHED[TOUCHED.length - 1]) {
          started = performance.now();
          const result = await draft.commit();
          log(`draft ${changed} docs: listChanges ${listMs.toFixed(0)} ms, commit ${(performance.now() - started).toFixed(0)} ms (${result.databases[0].entries} entries)`);
        } else {
          started = performance.now();
          await draft.discard();
          log(`draft ${changed} docs: listChanges ${listMs.toFixed(0)} ms, discard ${(performance.now() - started).toFixed(0)} ms`);
        }
      }
    } finally {
      setSummarySqlMinEntries(2000);
      await pool.close();
      await t.disposeCacheManager?.();
      sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 3_600_000);
});
