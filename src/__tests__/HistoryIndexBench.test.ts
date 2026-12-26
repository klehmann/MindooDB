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
 * - BENCH_ACCESS=identity|content: access control on, every entry witnessed; 20 rules by
 *   group, with "content" one of them reads the document (BENCH_ACCESS=off: witnessed only)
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
import { stampEntryReceipt } from "../core/crypto/WitnessReceipt";
import { installManualSemanticClock } from "./_helpers/manualSemanticClock";
import { createTestWitness } from "./_helpers/witnessingStore";

const RUN = process.env.BENCH_HISTORY === "1";
const DEALS = Number(process.env.BENCH_DEALS ?? 5000);
const WORKERS = Number(process.env.BENCH_WORKERS ?? 4);
const CHECK = process.env.BENCH_CHECK === "1";
/** BENCH_AGENT_RUNS=1: 30 % of the stage steps are agent runs (one tool call per field, seconds apart). */
const AGENT_RUNS = process.env.BENCH_AGENT_RUNS === "1";
/** Access control: "off" (witnessed entries only), "identity" or "content" rules. */
const ACCESS = process.env.BENCH_ACCESS;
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
  const witness = await createTestWitness();
  /** What a server does on upload: a receipt per entry (deals at their creation time). */
  const stampAll = async (of: MindooDB, at?: number) => {
    const store = of.getStore() as any;
    const receipts = [];
    for (const meta of (await store.scanEntriesSince(null, 10_000_000)).entries) {
      if (meta.receivedAt === undefined) receipts.push({ ...meta, ...(await stampEntryReceipt(meta, { dbid: store.getId(), receivedAt: at ?? meta.createdAt + 1 }, witness)) });
    }
    await store.applyWitnessReceipts(receipts);
    await of.syncStoreChanges();
  };
  if (ACCESS === "identity" || ACCESS === "content") {
    const directory = await tenant.openDirectory();
    const as = [admin.userSigningKeyPair.privateKey, "adminpass123"];
    await directory.addTrustedWitness({ witnessPublicKey: witness.publicKeyPem }, ...as);
    await directory.setDefaultAccessPolicy({}, ...as);
    for (let i = 0; i < 20; i++) {
      await directory.addUsersToGroup(`group${i}`, i % 2 ? ["CN=anna/O=zt"] : ["CN=ben/O=zt"], ...as);
      await directory.createAccessRule({ ruleId: `rule${i}`, type: "doc_change", dbid: "crm", action: i % 2 ? "allow" : "deny", groups: [`group${i}`] }, ...as);
    }
    if (ACCESS === "content") {
      const withfields = [{ key: "stage", op: "equals", value: "archived", when: "before" }];
      await directory.createAccessRule({ ruleId: "archived", type: "doc_change", dbid: "crm", action: "deny", users_hashes: ["$everyone"], withfields }, ...as);
    }
    await stampAll(await tenant.openDB("directory"), YEAR_START - DAY);
  }
  let agentSeed = 7;
  const agentRnd = () => (agentSeed = (agentSeed * 1103515245 + 12345) % 2147483648) / 2147483648;
  let runs = 0;
  const started = Date.now();
  let entries = 0;
  for (const plan of planDeals(DEALS)) {
    let doc = null as Awaited<ReturnType<MindooDB["createDocument"]>> | null;
    for (const event of plan) {
      clock.set(event.t);
      if (event.create) doc = await db.createDocument({ initialValues: event.create });
      else if (event.del) await db.deleteDocument(doc!.getId());
      else if (AGENT_RUNS && Object.keys(event.set!).length > 1 && agentRnd() < 0.3) {
        // An agent run: one tool call per field, seconds apart, one run id.
        const runId = `run-${runs++}`;
        let t = event.t;
        for (const [field, value] of Object.entries(event.set!)) {
          clock.set(t);
          await db.applyDocumentUpdate!(doc!, { set: { [field]: value } }, { attribution: { kind: "agent", via: "webmcp", tool: "deal_update", runId } });
          entries++;
          t += 3000 + Math.floor(agentRnd() * 5000);
        }
        entries--;
      } else await db.applyDocumentUpdate!(doc!, { set: event.set! });
      entries++;
    }
  }
  if (AGENT_RUNS) log(`agent runs: ${runs}`);
  clock.set(YEAR_END + DAY);
  if (ACCESS) await stampAll(db);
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
  await db.setHistorySetup!({ enabled: true, fields: TRACKED, timeBasis: ACCESS ? "trusted" : "author", coalesceSeconds: 0 });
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
  const runBytes = sizes.filter((r) => /hist_run/.test(r.name)).reduce((sum, r) => sum + Number(r.bytes), 0);
  const runRows = Number((sqlite.prepare("SELECT count(*) AS c FROM hist_run").get() as { c: number }).c);
  log(`SIZE run index ${(runBytes / 1e6).toFixed(1)} MB, ${runRows} rows, ${(runBytes / Math.max(1, runRows)).toFixed(0)} B/row`);
  log("SIZE detail", JSON.stringify(Object.fromEntries(sizes.filter((r) => r.name.includes("hist")).map((r) => [r.name, r.bytes]))));
}

/**
 * asOf and compareAt from the index at a spread of points in time (and, with
 * merged agent runs, how many documents had to be replayed).
 */
async function pointInTimeBench(setup: HistoryBenchSetup, label: string): Promise<void> {
  const log = (...a: unknown[]) => console.log(`[${label}]`, ...a);
  const { db } = setup;
  const points = Array.from({ length: 12 }, (_, i) => YEAR_START + Math.floor(((i + 0.5) * (YEAR_END - YEAR_START)) / 12) + 4321);
  const amount = { amount: { op: "sum" as const, field: "amount" } };
  const asOfTimes: number[] = [];
  const replays: number[] = [];
  for (const t of points) {
    const started = performance.now();
    await db.aggregate!({ groupBy: ["stage"], totals: amount, asOf: t });
    asOfTimes.push(performance.now() - started);
    replays.push((db as any).lastHistoryReplayCount);
  }
  const sorted = (x: number[]) => x.slice().sort((a, b) => a - b);
  const med = (x: number[]) => sorted(x)[Math.floor(x.length / 2)];
  const docs = (await db.getHistoryIndexStatus!()).docs;
  log(
    `P asOf at 12 points: median ${med(asOfTimes).toFixed(1)} ms, max ${Math.max(...asOfTimes).toFixed(1)} ms; ` +
      `replayed documents per point: median ${med(replays)}, max ${Math.max(...replays)} (${((100 * med(replays)) / Math.max(1, docs)).toFixed(3)} % of ${docs})`,
  );
  const compareTimes: number[] = [];
  for (let i = 0; i + 1 < points.length; i += 2) {
    const started = performance.now();
    await db.compareAt!({ from: points[i], to: points[i + 1], fields: ["stage", "amount"], totals: amount });
    compareTimes.push(performance.now() - started);
  }
  log(`P compareAt (6 pairs, stage + amount): median ${med(compareTimes).toFixed(1)} ms, max ${Math.max(...compareTimes).toFixed(1)} ms`);
  // Points in time inside merged agent runs: those documents are replayed.
  const runs = setup.sqlite
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'hist_ver_%'`)
    .all()
    .map((row) => String((row as { name: string }).name));
  const table = runs[runs.length - 1];
  const total = table ? Number((setup.sqlite.prepare(`SELECT count(*) AS c FROM ${table} WHERE run_from IS NOT NULL`).get() as { c: number }).c) : 0;
  if (total === 0) return;
  const insideTimes: number[] = [];
  const insideReplays: number[] = [];
  const compareInside: number[] = [];
  for (let i = 0; i < 12; i++) {
    const row = setup.sqlite
      .prepare(`SELECT run_from AS a, valid_from AS b FROM ${table} WHERE run_from IS NOT NULL ORDER BY valid_from LIMIT 1 OFFSET ?`)
      .get(Math.floor(((i + 0.5) * total) / 12)) as { a: number; b: number };
    const t = Math.floor((row.a + row.b) / 2) + 1;
    let started = performance.now();
    await db.aggregate!({ groupBy: ["stage"], totals: amount, asOf: t });
    insideTimes.push(performance.now() - started);
    insideReplays.push((db as any).lastHistoryReplayCount);
    started = performance.now();
    await db.compareAt!({ from: t - 7 * DAY, to: t, fields: ["stage", "amount"], totals: amount });
    compareInside.push(performance.now() - started);
  }
  log(
    `P asOf inside agent runs (12 points): median ${med(insideTimes).toFixed(1)} ms, max ${Math.max(...insideTimes).toFixed(1)} ms; ` +
      `replayed documents per point: median ${med(insideReplays)}, max ${Math.max(...insideReplays)} (${((100 * med(insideReplays)) / Math.max(1, docs)).toFixed(3)} %)`,
  );
  log(`P compareAt ending inside agent runs (12): median ${med(compareInside).toFixed(1)} ms, max ${Math.max(...compareInside).toFixed(1)} ms`);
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
  if (AGENT_RUNS) {
    log(`Q agentRuns, first page of 100: ${ms(await median(() => db.agentRuns!({ limit: 100 })))}`);
    log(`Q agentRuns, last 30 days, first page of 100: ${ms(await median(() => db.agentRuns!({ range: [YEAR_END - 30 * DAY, YEAR_END + DAY], limit: 100 })))}`);
    const allPages = async () => {
      let after: string | undefined;
      let count = 0;
      do {
        const page = await db.agentRuns!({ limit: 1000, ...(after ? { after } : {}) });
        count += page.runs.length;
        after = page.nextCursor;
      } while (after);
      return count;
    };
    const started = performance.now();
    const count = await allPages();
    log(`Q agentRuns, all ${count} runs in pages of 1000: ${ms(performance.now() - started)}`);
    log(`Q changeStats per tool: ${ms(await median(() => db.changeStats!({ range: year, groupBy: "_tool" })))}`);
    log(`Q queryHistory agent values, first 500: ${ms(await median(() => db.queryHistory!({ time: { all: true }, agent: true, limit: 500 })))}`);
  }
  const docId = (await db.queryHistory!({ time: { all: true }, fields: ["stage"], limit: 1 })).rows[0].docId;
  log(`Q one document's full field history: ${ms(await median(() => db.queryHistory!({ time: { all: true }, docId })))}`);
}

(RUN ? describe : describe.skip)("history index benchmark", () => {
  it(`${DEALS} deals`, async () => {
    const setup = await setUpHistoryBench("history");
    try {
      await buildHistoryBench(setup, "history");
      await queryHistoryBench(setup, "history");
      await pointInTimeBench(setup, "history plain");
      if (AGENT_RUNS) {
        await setup.db.setHistorySetup!({ enabled: true, fields: TRACKED, timeBasis: "author", coalesceAgentRuns: true });
        const started = performance.now();
        const status = await setup.db.updateHistoryIndex!();
        console.log(`[history runs] BUILD merged agent runs: ${status.versions} versions, ${status.rows} field rows, ${((performance.now() - started) / 1000).toFixed(1)} s`);
        await pointInTimeBench(setup, "history runs");
        await queryHistoryBench(setup, "history runs");
      }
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
