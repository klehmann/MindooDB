/**
 * Opt-in benchmark of the history index (docs/history-index.md), the
 * scenario of the prototype in konzepte/mindoodb-zeitreise-analysen-konzept.md
 * §7a: CRM deals over one simulated year (stage lead → … → won/lost, amount,
 * owner, probability, region, an untracked title; 2.5 % of the lost deals
 * deleted).
 *
 *   BENCH_HISTORY=1 npm test -- HistoryIndexBench
 *
 * Environment:
 * - BENCH_DEALS (default 5000): number of deals (the prototype: 50000)
 * - BENCH_WORKERS (default 4): materialization worker threads (0: inline)
 * - BENCH_DIR: keep the SQLite file there (default: a temp dir)
 * - BENCH_CHECK=1: compare three points in time with time-travel instances
 */
import { buildSync } from "esbuild";
import { mkdtempSync, mkdirSync, rmSync, statSync } from "fs";
import { tmpdir } from "os";
import * as path from "path";
import { DatabaseSync } from "node:sqlite";

import { BaseMindooTenantFactory } from "../core/BaseMindooTenantFactory";
import { InMemoryContentAddressedStoreFactory } from "../appendonlystores/InMemoryContentAddressedStoreFactory";
import { KeyBag } from "../core/keys/KeyBag";
import { PUBLIC_INFOS_KEY_ID, type MindooDB } from "../core/types";
import { NodeCryptoAdapter } from "../node/crypto/NodeCryptoAdapter";
import { NodeMaterializationPool } from "../node/materialize/NodeMaterializationPool";
import { InlineMaterializationPool } from "../core/materialize/pool";
import { createNodeSqliteExecutor } from "../node/appendonlystores/sqlite/NodeSqliteStore";
import { InMemoryLocalCacheStore } from "../core/cache/LocalCacheStore";
import { CacheManager } from "../core/cache/CacheManager";
import { SqliteHistoryTable, withHistoryTable } from "../core/history/HistoryTable";
import { MindooLogger, LogLevel } from "../core/logging";
import { installManualSemanticClock } from "./_helpers/manualSemanticClock";

const RUN = process.env.BENCH_HISTORY === "1";
const DEALS = Number(process.env.BENCH_DEALS ?? 5000);
const WORKERS = Number(process.env.BENCH_WORKERS ?? 4);
const CHECK = process.env.BENCH_CHECK === "1";
const DAY = 86_400_000;
const YEAR_START = Date.UTC(2026, 0, 1);
const YEAR_END = Date.UTC(2026, 11, 20);
export const TRACKED = ["stage", "amount", "owner", "probability", "region"];

/** The prototype's deterministic deal plans (same generator and seed). */
export function planDeals(count: number): Array<Array<{ t: number; create?: Record<string, unknown>; set?: Record<string, unknown>; del?: boolean }>> {
  let seed = 42;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const pick = <T,>(a: T[]) => a[Math.floor(rnd() * a.length)];
  const STAGES = ["lead", "qualified", "proposal", "negotiation"];
  const OWNERS = Array.from({ length: 25 }, (_, i) => "user" + i);
  const REGIONS = ["Nord", "Süd", "West", "Ost", "DACH", "EU"];
  const plans: Array<Array<{ t: number; create?: Record<string, unknown>; set?: Record<string, unknown>; del?: boolean }>> = [];
  for (let n = 0; n < count; n++) {
    const events: Array<{ t: number; create?: Record<string, unknown>; set?: Record<string, unknown>; del?: boolean }> = [];
    let t = YEAR_START + Math.floor(rnd() * (YEAR_END - YEAR_START - 20 * DAY));
    let amount = Math.round(1000 + rnd() * 99000);
    events.push({ t, create: { stage: "lead", amount, owner: pick(OWNERS), region: pick(REGIONS), probability: 10, title: "Deal " + Math.floor(rnd() * 1e6), type: "deal" } });
    let si = 0;
    for (;;) {
      t += Math.floor((1 + rnd() * 20) * DAY);
      if (t > YEAR_END) break;
      const r = rnd();
      if (r < 0.15) { amount = Math.round(amount * (0.8 + rnd() * 0.4)); events.push({ t, set: { amount } }); continue; }
      if (r < 0.22) { events.push({ t, set: { owner: pick(OWNERS) } }); continue; }
      if (r < 0.3) { events.push({ t, set: { title: "Deal " + Math.floor(rnd() * 1e6) } }); continue; }
      if (si < STAGES.length - 1 && rnd() < 0.8) { si++; events.push({ t, set: { stage: STAGES[si], probability: 10 + si * 20 } }); continue; }
      const won = rnd() < 0.45;
      events.push({ t, set: { stage: won ? "won" : "lost", probability: won ? 100 : 0 } });
      if (!won && rnd() < 0.05) events.push({ t: t + DAY, del: true });
      break;
    }
    plans.push(events);
  }
  return plans;
}

/** The materialization worker, bundled from source (dependencies stay in node_modules, so it lives in the repo). */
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

export interface HistoryBenchSetup {
  tenant: any;
  db: MindooDB;
  table: SqliteHistoryTable;
  sqlite: DatabaseSync;
  file: string;
  entries: number;
  close(): Promise<void>;
}

/** Tenant + generated deals + SQLite history table (shared with the query benchmark). */
export async function setUpHistoryBench(label: string): Promise<HistoryBenchSetup> {
  const log = (...a: unknown[]) => console.log(`[${label}]`, ...a);
  const dir = process.env.BENCH_DIR ?? mkdtempSync(path.join(tmpdir(), "mindoodb-history-"));
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `history-${DEALS}.sqlite`);
  for (const f of [file, `${file}-wal`, `${file}-shm`]) rmSync(f, { force: true });
  const sqlite = new DatabaseSync(file);
  sqlite.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
  const table = new SqliteHistoryTable(createNodeSqliteExecutor(sqlite));
  const crypto = new NodeCryptoAdapter();
  const factory = new BaseMindooTenantFactory(
    new InMemoryContentAddressedStoreFactory(),
    crypto,
    new MindooLogger(LogLevel.ERROR, "bench", true),
    withHistoryTable(new InMemoryLocalCacheStore(), table),
  );
  const admin = await factory.createUserId("CN=admin/O=zt", "adminpass123");
  const user = await factory.createUserId("CN=anna/O=zt", "userpass123");
  const keyBag = new KeyBag(user.userEncryptionKeyPair.privateKey, "userpass123", crypto);
  await keyBag.createDocKey("zt-bench", PUBLIC_INFOS_KEY_ID);
  await keyBag.createTenantKey("zt-bench");
  const tenant: any = await factory.openTenant("zt-bench", admin.userSigningKeyPair.publicKey, admin.userEncryptionKeyPair.publicKey, user, "userpass123", keyBag);
  const old = tenant.cacheManager;
  if (old?.timer) {
    clearTimeout(old.timer);
    old.timer = null;
  }
  if (old) old.disposed = true;
  tenant.cacheManager = new CacheManager(old.getStore(), { flushIntervalMs: 3_600_000 });
  await (await tenant.openDirectory()).registerUser(factory.toPublicUserId(user), admin.userSigningKeyPair.privateKey, "adminpass123");
  const db: MindooDB = await tenant.openDB("crm");
  db.setSummaryAutoUpdateEnabled!(false);

  const clock = installManualSemanticClock(YEAR_START);
  const started = Date.now();
  let entries = 0;
  for (const plan of planDeals(DEALS)) {
    let doc = null as Awaited<ReturnType<MindooDB["createDocument"]>> | null;
    for (const event of plan) {
      clock.set(event.t);
      if (event.create) doc = await db.createDocument({ initialValues: event.create });
      else if (event.del) await db.deleteDocument(doc!.getId());
      else await db.applyDocumentUpdate!(doc!, { set: event.set! });
      entries++;
    }
  }
  clock.set(YEAR_END + DAY);
  log(`generated ${DEALS} deals, ${entries} entries in ${((Date.now() - started) / 1000).toFixed(1)} s`);
  const pool = WORKERS > 0 ? new NodeMaterializationPool({ size: WORKERS, workerScript: bundleWorker() }) : new InlineMaterializationPool(crypto.getSubtle());
  tenant.setMaterializationPool(pool);
  return {
    tenant,
    db,
    table,
    sqlite,
    file,
    entries,
    close: async () => {
      clock.restore();
      await pool.close();
      await tenant.disposeCacheManager?.();
      sqlite.close();
      if (!process.env.BENCH_DIR) rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Build the index, report time per entry and size per row. */
export async function buildHistoryBench(setup: HistoryBenchSetup, label: string): Promise<void> {
  const log = (...a: unknown[]) => console.log(`[${label}]`, ...a);
  const { db, sqlite, file, entries } = setup;
  await db.setHistorySetup!({ enabled: true, fields: TRACKED, timeBasis: "author", coalesceSeconds: 0 });
  const started = performance.now();
  const status = await db.updateHistoryIndex!({
    onProgress: (s) =>
      log(`progress ${s.state} ${s.entriesDone}/${s.entriesTotal} entries (${Math.round((100 * s.entriesDone) / Math.max(1, s.entriesTotal))} %), ETA ${s.etaMs === null ? "?" : Math.round(s.etaMs / 100) / 10 + " s"}`),
  });
  const buildMs = performance.now() - started;
  log(`BUILD ${status.docs} docs, ${status.versions} versions, ${status.rows} field rows: ${(buildMs / 1000).toFixed(1)} s, ${(buildMs / entries).toFixed(3)} ms/entry (${WORKERS} workers)`);
  sqlite.exec("PRAGMA wal_checkpoint(TRUNCATE); VACUUM; ANALYZE;");
  const sizes = sqlite.prepare("SELECT name, SUM(pgsize) AS bytes FROM dbstat GROUP BY name").all() as Array<{ name: string; bytes: number }>;
  const total = sizes.filter((r) => r.name.startsWith("hist_") || r.name.includes("hist_")).reduce((sum, r) => sum + Number(r.bytes), 0);
  const fieldBytes = sizes.filter((r) => /hist_(field|doc|dict)/.test(r.name)).reduce((sum, r) => sum + Number(r.bytes), 0);
  const versionBytes = sizes.filter((r) => /hist_ver_/.test(r.name)).reduce((sum, r) => sum + Number(r.bytes), 0);
  log(
    `SIZE total ${(total / 1e6).toFixed(1)} MB (file ${(statSync(file).size / 1e6).toFixed(1)} MB); ` +
      `field spans incl. dictionaries ${(fieldBytes / Math.max(1, status.rows)).toFixed(0)} B/row; ` +
      `version table ${(versionBytes / Math.max(1, status.versions)).toFixed(0)} B/version`,
  );
  log("SIZE detail", JSON.stringify(Object.fromEntries(sizes.filter((r) => r.name.includes("hist")).map((r) => [r.name, r.bytes]))));
}

/** Median of five runs of `run`. */
async function median(run: () => Promise<unknown>): Promise<number> {
  const times: number[] = [];
  for (let i = 0; i < 5; i++) {
    const started = performance.now();
    await run();
    times.push(performance.now() - started);
  }
  return times.sort((x, y) => x - y)[2];
}

/** Query times on the built index (the prototype's query set). */
export async function queryHistoryBench(setup: HistoryBenchSetup, label: string): Promise<void> {
  const log = (...a: unknown[]) => console.log(`[${label}]`, ...a);
  const { db } = setup;
  const asOf = Date.UTC(2026, 5, 30);
  const year: [number, number] = [YEAR_START, YEAR_END];
  const amount = { amount: { op: "sum" as const, field: "amount" } };
  const ms = (x: number) => `${x.toFixed(1)} ms`;
  log(`Q asOf 30.06. count + sum by stage (aggregate from the index): ${ms(await median(() => db.aggregate!({ groupBy: ["stage"], totals: amount, asOf })))}`);
  log(`Q trend weeks x stage, count + sum (SQL delta): ${ms(await median(() => db.trend!({ range: year, bucket: "week", groupBy: "stage", totals: amount })))}`);
  log(`Q trend weeks x stage, count + sum (JavaScript): ${ms(await median(() => db.trend!({ range: year, bucket: "week", groupBy: "stage", totals: amount }, { useSql: false })))}`);
  log(`Q trend months x stage (SQL, calendar buckets): ${ms(await median(() => db.trend!({ range: year, bucket: "month", groupBy: "stage", totals: amount })))}`);
  log(`Q durations per stage (count, total, avg, min, max): ${ms(await median(() => db.durations!({ field: "stage", range: year })))}`);
  log(`Q durations per stage + median, p90, docs: ${ms(await median(() => db.durations!({ field: "stage", range: year, stats: ["median", "p90", "docs"] })))}`);
  log(`Q durations per stage + median, p90: ${ms(await median(() => db.durations!({ field: "stage", range: year, stats: ["median", "p90"] })))}`);
  log(`Q transitions stage -> stage: ${ms(await median(() => db.transitions!({ field: "stage", range: year })))}`);
  log(`Q change stats per author: ${ms(await median(() => db.changeStats!({ range: year, groupBy: "_author" })))}`);
  const docId = (await db.queryHistory!({ time: { all: true }, fields: ["stage"], limit: 1 })).rows[0].docId;
  log(`Q one document's full field history: ${ms(await median(() => db.queryHistory!({ time: { all: true }, docId })))}`);
}

(RUN ? describe : describe.skip)("history index benchmark", () => {
  it(`${DEALS} deals`, async () => {
    const setup = await setUpHistoryBench("history");
    try {
      await buildHistoryBench(setup, "history");
      await queryHistoryBench(setup, "history");
      if (CHECK) {
        const { tenant } = setup;
        for (const t of [Date.UTC(2026, 2, 1), Date.UTC(2026, 5, 30), Date.UTC(2026, 9, 15)]) {
          const started = performance.now();
          const snapshot = await tenant.openDB("crm", { timeTravelDate: t });
          await snapshot.aggregate({ groupBy: ["stage"], totals: { amount: { op: "sum", field: "amount" } } });
          console.log(`[history] time-travel instance ${new Date(t).toISOString().slice(0, 10)}: open + aggregate ${((performance.now() - started) / 1000).toFixed(1)} s`);
          await tenant.closeDB("crm", { timeTravelDate: t });
        }
      }
    } finally {
      await setup.close();
    }
  }, 3_600_000);
});
