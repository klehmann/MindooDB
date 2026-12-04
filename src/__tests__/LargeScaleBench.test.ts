/**
 * Opt-in benchmark for large local databases (stage 0 of the "one million
 * documents" work): writes N mail-like documents into SQLite stores and
 * reports the numbers the later stages have to improve.
 *
 *   BENCH=1 NODE_OPTIONS=--expose-gc npm test -- LargeScaleBench
 *
 * Environment:
 * - BENCH_DOCS (default 10000): number of documents
 * - BENCH_DIR: keep the stores there (default: a temp dir, removed afterwards)
 * - BENCH_INDEX=sqlite: keep the per-document state as rows of a
 *   DocStateTable (`<dir>/index.db`) instead of the `db-meta` checkpoint
 * - BENCH_SKIP_QUERY=1: stop after the open phases (no summary, no query)
 * - BENCH_FULLTEXT=memory|sqlite: full-text index build, search and restore
 *   (MiniSearch in memory, or SQLite FTS5)
 * - BENCH_CACHE=sqlite: keep the local cache (L2 records …) in a SQLite file
 *   (SqliteLocalCacheStore) instead of memory
 * - BENCH_SUMMARY_SQL=1: keep the summary rows in a SummaryTable (SQLite file)
 *   for the query phase, and compare SQL queries with the in-memory scan
 * - BENCH_WORKERS=n: build the summary with n materialization worker threads
 *   (-1: the same tasks inline in this thread, to compare)
 *   (NodeMaterializationPool; the worker is bundled from source with esbuild)
 * - BENCH_SUMMARY_DURING_SEED=1: activate the summary before writing, so it
 *   follows the writes (auto-update) instead of being built afterwards
 *
 * Phases:
 * - seed: create the documents (500 per call), documents per second
 * - checkpoint: flush the tenant cache; size and time of the `db-meta` entry
 *   (one JSON value with the whole changefeed index)
 * - warm open: reopen the database with the cache (checkpoint restore)
 * - cold open: reopen with an empty cache (index rebuilt from the store)
 * - summary: build the summary buffer, time and retained heap
 * - query: filtered + sorted page (top-k), first page and a deep page
 */
import { buildSync } from "esbuild";
import { NodeMaterializationPool } from "../node/materialize/NodeMaterializationPool";
import { InlineMaterializationPool } from "../core/materialize/pool";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { Session } from "node:inspector/promises";
import { tmpdir } from "os";
import * as path from "path";
import { BaseMindooTenantFactory } from "../core/BaseMindooTenantFactory";
import type { BaseMindooTenant } from "../core/BaseMindooTenant";
import { KeyBag } from "../core/keys/KeyBag";
import { DEFAULT_TENANT_KEY_ID, PUBLIC_INFOS_KEY_ID, type MindooDB, type PrivateUserId } from "../core/types";
import { InMemoryLocalCacheStore, type LocalCacheStore } from "../core/cache/LocalCacheStore";
import { SqliteDocStateTable, withDocStateTable, type DocStateWrite } from "../core/cache/DocStateTable";
import { DatabaseSync } from "node:sqlite";
import { statSync } from "fs";
import { SqliteSummaryTable, withSummaryTable } from "../core/cache/SummaryTable";
import { SqliteLocalCacheStore } from "../core/cache/SqliteLocalCacheStore";
import { SqliteFulltextTable, withFulltextTable } from "../core/cache/FulltextTable";
import { setSummarySqlMinEntries } from "../core/query/executeQuery";
import { MindooLogger, LogLevel } from "../core/logging";
import { createViewLanguage } from "../core/expressions";
import { MindooValue } from "../core/values";
import { NodeCryptoAdapter } from "../node/crypto/NodeCryptoAdapter";
import {
  createNodeSqliteExecutor,
  openNodeSqliteStore,
  type NodeSqliteStoreHandle,
} from "../node/appendonlystores/sqlite/NodeSqliteStore";
import { StoreKind, type ContentAddressedStoreFactory, type CreateStoreResult } from "../core/appendonlystores/types";

const RUN = process.env.BENCH === "1";
const DOCS = Number(process.env.BENCH_DOCS ?? 10_000);
const KEEP_DIR = process.env.BENCH_DIR;
const INDEX_SQLITE = process.env.BENCH_INDEX === "sqlite";
const SKIP_QUERY = process.env.BENCH_SKIP_QUERY === "1";
const SUMMARY_DURING_SEED = process.env.BENCH_SUMMARY_DURING_SEED === "1";
const SUMMARY_SQL = process.env.BENCH_SUMMARY_SQL === "1";
const CACHE_SQLITE = process.env.BENCH_CACHE === "sqlite";
/** BENCH_WORKERS=n: build the summary with a materialization pool of n worker threads. */
const WORKERS = Number(process.env.BENCH_WORKERS ?? 0);
/** BENCH_FULLTEXT=memory|sqlite: build and search a full-text index after the summary. */
const FULLTEXT = process.env.BENCH_FULLTEXT === "memory" || process.env.BENCH_FULLTEXT === "sqlite" ? process.env.BENCH_FULLTEXT : null;

function openSqliteCache(dir: string): SqliteLocalCacheStore {
  const db = new DatabaseSync(path.join(dir, "cache.db"));
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
  return new SqliteLocalCacheStore(createNodeSqliteExecutor(db));
}
const collectGarbage = (): void => (globalThis as { gc?: () => void }).gc?.();
const BENCH_SUMMARY_CONFIG = { indexes: [["folder", "receivedAt"], "receivedAt", "subject"] };
const TENANT_ID = "bench-large";
const gc = (globalThis as unknown as { gc?: () => void }).gc;

function heapMb(): number {
  gc?.();
  gc?.();
  return process.memoryUsage().heapUsed / 1048576;
}

/** One SQLite file per database and store kind below `dir`. */
class NodeSqliteStoreFactory implements ContentAddressedStoreFactory {
  private readonly handles = new Map<string, CreateStoreResult>();
  private readonly open: NodeSqliteStoreHandle[] = [];
  constructor(private readonly dir: string) {}

  createStore(dbId: string): CreateStoreResult {
    let result = this.handles.get(dbId);
    if (!result) {
      const base = path.join(this.dir, dbId.replace(/[^a-zA-Z0-9_-]/g, "_"));
      const docs = path.join(base, "docs");
      const attachments = path.join(base, "attachments");
      mkdirSync(docs, { recursive: true });
      mkdirSync(attachments, { recursive: true });
      const d = openNodeSqliteStore(docs, dbId, StoreKind.docs);
      const a = openNodeSqliteStore(attachments, dbId, StoreKind.attachments);
      this.open.push(d, a);
      result = { docStore: d.store, attachmentStore: a.store };
      this.handles.set(dbId, result);
    }
    return result;
  }

  close(): void {
    for (const handle of this.open) handle.close();
    this.open.length = 0;
    this.handles.clear();
  }
}

/** Cache store that records the size and write time of every `db-meta` checkpoint. */
class MeasuringCacheStore extends InMemoryLocalCacheStore {
  metaPuts: Array<{ bytes: number }> = [];
  override async put(type: string, id: string, value: Uint8Array): Promise<void> {
    if (type === "db-meta") this.metaPuts.push({ bytes: value.length });
    return super.put(type, id, value);
  }
}

/** Doc-state table on a SQLite file that records the rows of every write. */
class MeasuringDocStateTable extends SqliteDocStateTable {
  writes: Array<{ rows: number; deletes: number; metaBytes: number }> = [];
  constructor(private readonly db: DatabaseSync) {
    super(createNodeSqliteExecutor(db));
  }
  override async write(dbKey: string, change: DocStateWrite): Promise<void> {
    this.writes.push({ rows: change.upserts.length, deletes: change.deletes.length, metaBytes: change.metaJson.length });
    return super.write(dbKey, change);
  }
  close(): void {
    this.db.close();
  }
}

function openDocStateTable(dir: string): MeasuringDocStateTable {
  const db = new DatabaseSync(path.join(dir, "index.db"));
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
  return new MeasuringDocStateTable(db);
}

function textGenerator(seed: number): (length: number) => string {
  let state = seed;
  const words =
    "lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore meeting project invoice offer review update".split(
      " ",
    );
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return (chars) => {
    const out: string[] = [];
    let len = 0;
    while (len < chars) {
      const w = words[Math.floor(next() * words.length)];
      out.push(w);
      len += w.length + 1;
    }
    return out.join(" ").slice(0, chars);
  };
}

const FOLDERS = ["Inbox", "Archive", "Sent", "Projects", "Customers", "Invoices", "Newsletter", "Team", "Travel", "Private"];

function mail(i: number, text: (n: number) => string): Record<string, unknown> {
  const a = (value: string) => MindooValue.atomic(value);
  return {
    type: a("message"),
    subject: a(text(50)),
    from: a(`${text(14)} <sender${i % 500}@example.com>`),
    receivedAt: a(new Date(Date.UTC(2020, 0, 1) + i * 60_000).toISOString()),
    folder: a(FOLDERS[i % FOLDERS.length]),
    isRead: i % 4 !== 0,
    size: 2000 + (i % 7000),
    preview: a(text(140)),
  };
}

interface Identity {
  admin: PrivateUserId;
  user: PrivateUserId;
  keyBag: KeyBag;
}

const ADMIN_PW = "admin-bench-pw";
const USER_PW = "user-bench-pw";

async function openTenant(
  storeFactory: ContentAddressedStoreFactory,
  cacheStore: LocalCacheStore,
  identity?: Identity,
): Promise<{ tenant: BaseMindooTenant; identity: Identity }> {
  const crypto = new NodeCryptoAdapter();
  const factory = new BaseMindooTenantFactory(storeFactory, crypto, new MindooLogger(LogLevel.ERROR, "Bench", true), cacheStore);
  if (identity) {
    const tenant = await factory.openTenant(
      TENANT_ID,
      identity.admin.userSigningKeyPair.publicKey,
      identity.admin.userEncryptionKeyPair.publicKey,
      identity.user,
      USER_PW,
      identity.keyBag,
    );
    return { tenant: tenant as BaseMindooTenant, identity };
  }
  const admin = await factory.createUserId(`CN=admin/O=${TENANT_ID}`, ADMIN_PW);
  const user = await factory.createUserId(`CN=user/O=${TENANT_ID}`, USER_PW);
  const adminKeyBag = new KeyBag(admin.userEncryptionKeyPair.privateKey, ADMIN_PW, crypto);
  const keyBag = new KeyBag(user.userEncryptionKeyPair.privateKey, USER_PW, crypto);
  await adminKeyBag.createDocKey(TENANT_ID, PUBLIC_INFOS_KEY_ID);
  await adminKeyBag.createTenantKey(TENANT_ID);
  await keyBag.set("doc", TENANT_ID, PUBLIC_INFOS_KEY_ID, (await adminKeyBag.get("doc", TENANT_ID, PUBLIC_INFOS_KEY_ID))!);
  await keyBag.set("doc", TENANT_ID, DEFAULT_TENANT_KEY_ID, (await adminKeyBag.get("doc", TENANT_ID, DEFAULT_TENANT_KEY_ID))!);
  const tenant = await factory.openTenant(
    TENANT_ID,
    admin.userSigningKeyPair.publicKey,
    admin.userEncryptionKeyPair.publicKey,
    user,
    USER_PW,
    keyBag,
  );
  const directory = await tenant.openDirectory();
  await directory.registerUser(factory.toPublicUserId(admin), admin.userSigningKeyPair.privateKey, ADMIN_PW);
  await directory.registerUser(factory.toPublicUserId(user), admin.userSigningKeyPair.privateKey, ADMIN_PW);
  return { tenant: tenant as BaseMindooTenant, identity: { admin, user, keyBag } };
}

async function timed<T>(work: () => Promise<T>): Promise<{ ms: number; value?: T; error?: string }> {
  const started = performance.now();
  try {
    const value = await work();
    return { ms: performance.now() - started, value };
  } catch (e) {
    return { ms: performance.now() - started, error: e instanceof Error ? `${e.name}: ${e.message}` : String(e) };
  }
}

/** BENCH_PROFILE=<dir>: write a CPU profile of a phase there. */
async function startProfile(phase: string): Promise<(label: string) => Promise<void>> {
  const dir = process.env.BENCH_PROFILE;
  const phases = (process.env.BENCH_PROFILE_PHASES ?? "warm").split(",");
  if (!dir || !phases.includes(phase)) return async () => {};
  const session = new Session();
  session.connect();
  await session.post("Profiler.enable");
  await session.post("Profiler.setSamplingInterval", { interval: 1000 });
  await session.post("Profiler.start");
  return async (label) => {
    const { profile } = await session.post("Profiler.stop");
    writeFileSync(path.join(dir, `${label}-${DOCS}.cpuprofile`), JSON.stringify(profile));
    session.disconnect();
  };
}

/** The materialization worker, bundled from source (dependencies stay in node_modules). */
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

const s = (ms: number) => `${(ms / 1000).toFixed(2)} s`;

(RUN ? describe : describe.skip)("large database benchmark", () => {
  it(`${DOCS} documents in SQLite stores`, async () => {
    const dir = KEEP_DIR ?? mkdtempSync(path.join(tmpdir(), "mindoodb-large-"));
    mkdirSync(dir, { recursive: true });
    const log = (line: string) => void process.stdout.write(line + "\n");
    log(`large database benchmark: ${DOCS} documents, dir ${dir}`);
    const v = createViewLanguage<Record<string, unknown>>();
    try {
      // Seed
      let storeFactory = new NodeSqliteStoreFactory(dir);
      const measuringStore = new MeasuringCacheStore();
      let docStateTable = INDEX_SQLITE ? openDocStateTable(dir) : null;
      // BENCH_CACHE=sqlite: L2 records and the rest of the cache in a SQLite file.
      const sqliteCache = CACHE_SQLITE ? openSqliteCache(dir) : null;
      const baseCacheStore: LocalCacheStore = sqliteCache ?? measuringStore;
      const cacheStoreFor = (): LocalCacheStore =>
        docStateTable ? withDocStateTable(baseCacheStore, docStateTable) : baseCacheStore;
      log(`index backend: ${INDEX_SQLITE ? "sqlite (doc-state rows)" : "checkpoint (db-meta)"}`);
      const opened = await openTenant(storeFactory, cacheStoreFor());
      let tenant = opened.tenant;
      const identity = opened.identity;
      let db: MindooDB = await tenant.openDB("mail", { autoIndexing: false } as never);
      const text = textGenerator(42);
      if (SUMMARY_DURING_SEED) {
        // The bench opens with autoIndexing: false; follow the writes here.
        (db as any).setSummaryAutoUpdateEnabled(true);
        db.getSummaryStore!();
      }
      const seedStart = performance.now();
      const heapBefore = heapMb();
      let nextReport = DOCS / 10;
      for (let start = 0; start < DOCS; start += 500) {
        const n = Math.min(500, DOCS - start);
        await db.createDocuments(Array.from({ length: n }, (_, k) => ({ initialValues: mail(start + k, text) })));
        // Give timers a turn, as an app between import batches would: the
        // change event (and with it the summary auto-update) fires on a timer.
        if (SUMMARY_DURING_SEED) await new Promise((resolve) => setTimeout(resolve, Number(process.env.BENCH_SEED_PAUSE_MS ?? 0)));
        if (start + n >= nextReport) {
          const elapsed = performance.now() - seedStart;
          log(`  seeded ${start + n} (${s(elapsed)}, ${Math.round(((start + n) * 1000) / elapsed)} docs/s, heap ${heapMb().toFixed(0)} MB${SUMMARY_DURING_SEED ? `, summary ${db.getSummaryStore!().getSize()}` : ""})`);
          nextReport += DOCS / 10;
        }
      }
      log(`seed: ${s(performance.now() - seedStart)}, heap +${(heapMb() - heapBefore).toFixed(0)} MB`);
      if (SUMMARY_DURING_SEED) {
        const rest = await timed(async () => db.getSummaryStore!().update());
        log(`summary after seed (rest of the auto-update): ${s(rest.ms)}, ${db.getSummaryStore!().getSize()} entries`);
      }

      // Locally created documents do not move the store cursor; the first
      // sync scans the store once and advances it (what a device does after
      // a bulk import). Without it, every open would rescan the store.
      const catchUp = await timed(async () => db.syncStoreChanges());
      log(`first sync after seed (store scan): ${s(catchUp.ms)}${catchUp.error ? `, FAILED ${catchUp.error}` : ""}`);

      // Checkpoint
      const describeFlush = (): string => {
        const metaBytes = Math.max(0, ...measuringStore.metaPuts.map((p) => p.bytes));
        const rows = docStateTable?.writes.reduce((n, w) => n + w.rows, 0) ?? 0;
        const rowMeta = Math.max(0, ...(docStateTable?.writes.map((w) => w.metaBytes) ?? [0]));
        measuringStore.metaPuts = [];
        if (docStateTable) docStateTable.writes = [];
        return docStateTable
          ? `${rows} rows, meta ${(rowMeta / 1024).toFixed(1)} KB` +
              (metaBytes ? `, db-meta ${(metaBytes / 1048576).toFixed(1)} MB` : "")
          : `largest db-meta ${(metaBytes / 1048576).toFixed(1)} MB` +
              (DOCS ? ` (${Math.round(metaBytes / DOCS)} B/doc)` : "");
      };
      measuringStore.metaPuts = [];
      const flush = await timed(async () => tenant.getCacheManager()!.flush());
      log(`checkpoint flush: ${s(flush.ms)}, ${describeFlush()}${flush.error ? `, FAILED ${flush.error}` : ""}`);

      // One more change: what a flush costs for a single changed document.
      const someId = (await db.getAllDocumentIds())[Math.floor(DOCS / 2)];
      const one = await db.getDocument(someId);
      await db.changeDoc(one, (d) => {
        d.getData().isRead = true;
      });
      const flushOne = await timed(async () => tenant.getCacheManager()!.flush());
      log(`flush after 1 changed doc: ${flushOne.ms.toFixed(0)} ms, ${describeFlush()}${flushOne.error ? `, FAILED ${flushOne.error}` : ""}`);
      await tenant.disposeCacheManager();
      storeFactory.close();
      docStateTable?.close();

      // Warm open
      storeFactory = new NodeSqliteStoreFactory(dir);
      docStateTable = INDEX_SQLITE ? openDocStateTable(dir) : null;
      let heap0 = heapMb();
      const stop = await startProfile("warm");
      const warm = await timed(async () => {
        const t0 = performance.now();
        tenant = (await openTenant(storeFactory, cacheStoreFor(), identity)).tenant;
        const t1 = performance.now();
        db = await tenant.openDB("mail", { autoIndexing: false } as never);
        const t2 = performance.now();
        await db.syncStoreChanges();
        log(`  warm: openTenant ${s(t1 - t0)}, openDB ${s(t2 - t1)}, syncStoreChanges ${s(performance.now() - t2)}`);
      });
      await stop("warm");
      log(`warm open: ${s(warm.ms)}, heap +${(heapMb() - heap0).toFixed(0)} MB${warm.error ? `, FAILED ${warm.error}` : ""}`);
      // Documents read after the open (from L2 where cached, else materialized).
      const allIds = await db.getAllDocumentIds();
      const sample = Array.from({ length: Math.min(2000, allIds.length) }, (_, i) => allIds[Math.floor((i * allIds.length) / 2000)]);
      const reads = await timed(async () => {
        for (const docId of sample) await db.getDocument(docId);
      });
      log(`read ${sample.length} documents after warm open: ${s(reads.ms)}${reads.error ? `, FAILED ${reads.error}` : ""}`);
      const flushAfterWarm = await timed(async () => tenant.getCacheManager()!.flush());
      log(`flush after warm open: ${flushAfterWarm.ms.toFixed(0)} ms, ${describeFlush()}`);
      await tenant.disposeCacheManager();
      storeFactory.close();
      docStateTable?.close();
      if (SKIP_QUERY) return;

      // Cold open
      storeFactory = new NodeSqliteStoreFactory(dir);
      heap0 = heapMb();
      const summaryDbPath = path.join(dir, "summary.db");
      let summaryDb: DatabaseSync | null = null;
      const coldCacheStore = new InMemoryLocalCacheStore();
      const summaryCacheStore = (): LocalCacheStore => {
        if (!SUMMARY_SQL && FULLTEXT !== "sqlite") return coldCacheStore;
        summaryDb = new DatabaseSync(summaryDbPath);
        summaryDb.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
        let store: LocalCacheStore = coldCacheStore;
        if (SUMMARY_SQL) store = withSummaryTable(store, new SqliteSummaryTable(createNodeSqliteExecutor(summaryDb)));
        if (FULLTEXT === "sqlite") store = withFulltextTable(store, new SqliteFulltextTable(createNodeSqliteExecutor(summaryDb)));
        return store;
      };
      const cold = await timed(async () => {
        tenant = (await openTenant(storeFactory, summaryCacheStore(), identity)).tenant;
        db = await tenant.openDB("mail", { autoIndexing: false } as never);
        await db.syncStoreChanges();
      });
      log(`cold open (no cache): ${s(cold.ms)}, heap +${(heapMb() - heap0).toFixed(0)} MB${cold.error ? `, FAILED ${cold.error}` : ""}`);

      // Summary
      heap0 = heapMb();
      // With a summary table: the indexes the SQL queries below use.
      const summary = SUMMARY_SQL ? db.getSummaryStore!(BENCH_SUMMARY_CONFIG) : db.getSummaryStore!();
      const pool =
        WORKERS > 0
          ? new NodeMaterializationPool({ size: WORKERS, workerScript: bundleWorker() })
          : WORKERS < 0
            ? new InlineMaterializationPool(globalThis.crypto.subtle)
            : null;
      tenant.setMaterializationPool(pool);
      const stopSummary = await startProfile("summary");
      const built = await timed(async () => summary.update());
      await stopSummary("summary");
      log(`summary build${pool ? ` (${WORKERS} workers)` : ""}: ${s(built.ms)}, ${summary.getSize()} entries, heap +${(heapMb() - heap0).toFixed(0)} MB${built.error ? `, FAILED ${built.error}` : ""}`);

      if (!FULLTEXT) {
        tenant.setMaterializationPool(null);
        await pool?.close();
      }

      // Query
      if (SUMMARY_SQL) setSummarySqlMinEntries(Number.POSITIVE_INFINITY);
      for (const [label, offset] of [["first page", 0], ["deep page", Math.floor(DOCS / 20)]] as const) {
        const q = await timed(async () =>
          db.query!({
            filter: v.eq(v.field("folder"), "Inbox"),
            sortBy: [{ field: "receivedAt", direction: "descending" }],
            offset,
            limit: 50,
          }),
        );
        log(
          `query ${label} (Inbox, receivedAt desc, offset ${offset}, limit 50): ${q.ms.toFixed(0)} ms` +
            (q.value ? `, total ${q.value.total}, rows ${q.value.rows.length}` : "") +
            (q.error ? `, FAILED ${q.error}` : ""),
        );
      }
      if (FULLTEXT) {
        // Full-text index: in memory (MiniSearch) or in SQLite FTS5.
        const fulltext = (db as any).getFullTextIndex({ enabled: true });
        collectGarbage();
        heap0 = heapMb();
        const ftBuild = await timed(async () => fulltext.update());
        log(`fulltext (${FULLTEXT}) build${pool ? ` (${WORKERS} workers)` : ""}: ${s(ftBuild.ms)}, ${fulltext.getSize()} documents, heap +${(heapMb() - heap0).toFixed(0)} MB${ftBuild.error ? `, FAILED ${ftBuild.error}` : ""}`);
        tenant.setMaterializationPool(null);
        await pool?.close();
        const ftFlush = await timed(async () => tenant.getCacheManager()!.flush());
        log(`fulltext flush: ${s(ftFlush.ms)}${FULLTEXT === "sqlite" ? `, file ${(statSync(summaryDbPath).size / 1048576).toFixed(0)} MB` : ""}${ftFlush.error ? `, FAILED ${ftFlush.error}` : ""}`);
        for (const query of ["meeting project", "invoice", "lorem ipsum dolor"]) {
          const hit = await timed(async () => fulltext.search(query, { limit: 50 }));
          log(`  search "${query}" (limit 50): ${hit.ms.toFixed(0)} ms, ${hit.value?.hits.length ?? 0} hits${hit.error ? `, FAILED ${hit.error}` : ""}`);
        }
        const one = (await db.getAllDocumentIds())[Math.floor(DOCS / 2)];
        await db.changeDoc(await db.getDocument(one), (d) => {
          d.getData().subject = "unique zebra subject";
        });
        const ftChange = await timed(async () => fulltext.search("zebra"));
        log(`  search after 1 change: ${ftChange.ms.toFixed(0)} ms, ${ftChange.value?.hits.length ?? 0} hits`);
        const ftFlushOne = await timed(async () => tenant.getCacheManager()!.flush());
        log(`fulltext flush after 1 change: ${ftFlushOne.ms.toFixed(0)} ms`);
        await tenant.disposeCacheManager();
        storeFactory.close();
        (summaryDb as DatabaseSync | null)?.close();

        storeFactory = new NodeSqliteStoreFactory(dir);
        tenant = (await openTenant(storeFactory, summaryCacheStore(), identity)).tenant;
        db = await tenant.openDB("mail", { autoIndexing: false } as never);
        await db.syncStoreChanges();
        collectGarbage();
        heap0 = heapMb();
        const reopened = (db as any).getFullTextIndex({ enabled: true });
        const ftRestore = await timed(async () => reopened.search("meeting project", { limit: 50 }));
        log(`fulltext restore + first search: ${s(ftRestore.ms)}, ${ftRestore.value?.hits.length ?? 0} hits, heap +${(heapMb() - heap0).toFixed(0)} MB`);
        await tenant.disposeCacheManager();
        storeFactory.close();
        (summaryDb as DatabaseSync | null)?.close();
        return;
      }
      if (SUMMARY_SQL) {
        // First write of every row to the summary table.
        const tableFlush = await timed(async () => tenant.getCacheManager()!.flush());
        log(`summary table flush (all rows): ${s(tableFlush.ms)}, file ${(statSync(summaryDbPath).size / 1048576).toFixed(0)} MB${tableFlush.error ? `, FAILED ${tableFlush.error}` : ""}`);
        const queries: Array<[string, Parameters<NonNullable<MindooDB["query"]>>[0]]> = [
          ["Inbox, receivedAt desc, limit 50", { filter: v.eq(v.field("folder"), "Inbox"), sortBy: [{ field: "receivedAt", direction: "descending" }], limit: 50 }],
          [`Inbox, receivedAt desc, offset ${Math.floor(DOCS / 20)}`, { filter: v.eq(v.field("folder"), "Inbox"), sortBy: [{ field: "receivedAt", direction: "descending" }], offset: Math.floor(DOCS / 20), limit: 50 }],
          ["all, subject asc, limit 50", { sortBy: [{ field: "subject" }], limit: 50 }],
          ["unread Inbox, size desc, limit 50", { filter: v.and(v.eq(v.field("folder"), "Inbox"), v.eq(v.field("isRead"), false)), sortBy: [{ field: "size", direction: "descending" }], limit: 50 }],
          ["size > 8000 (inexact), receivedAt desc, limit 50", { filter: v.gt(v.field("size"), 8000), sortBy: [{ field: "receivedAt", direction: "descending" }], limit: 50 }],
          ["contains (not compiled), limit 50", { filter: v.contains(v.field("subject"), "invoice offer"), sortBy: [{ field: "receivedAt", direction: "descending" }], limit: 50 }],
        ];
        for (const [label, query] of queries) {
          // (run with --expose-gc: a major collection inside a timing would dominate it)
          setSummarySqlMinEntries(Number.POSITIVE_INFINITY);
          collectGarbage();
          const scan = await timed(async () => db.query!(query));
          setSummarySqlMinEntries(0);
          collectGarbage();
          const sql = await timed(async () => db.query!(query));
          const same = JSON.stringify(scan.value?.rows) === JSON.stringify(sql.value?.rows) && scan.value?.total === sql.value?.total;
          log(`  query ${label}: scan ${scan.ms.toFixed(0)} ms, sql ${sql.ms.toFixed(0)} ms, total ${sql.value?.total}${same ? "" : " — RESULTS DIFFER"}${sql.error ? `, FAILED ${sql.error}` : ""}`);
        }
        // One changed document: the table write before the next SQL query.
        const changeId = (await db.getAllDocumentIds())[Math.floor(DOCS / 3)];
        await db.changeDoc(await db.getDocument(changeId), (d) => {
          d.getData().folder = "Inbox";
        });
        const afterChange = await timed(async () => db.query!(queries[0][1]));
        log(`  query after 1 change (table write + query): ${afterChange.ms.toFixed(0)} ms`);
        await tenant.disposeCacheManager();
        storeFactory.close();
        (summaryDb as DatabaseSync | null)?.close();

        // Restore the summary from the table.
        storeFactory = new NodeSqliteStoreFactory(dir);
        tenant = (await openTenant(storeFactory, summaryCacheStore(), identity)).tenant;
        db = await tenant.openDB("mail", { autoIndexing: false } as never);
        await db.syncStoreChanges();
        heap0 = heapMb();
        const restored = await timed(async () => db.getSummaryStore!(BENCH_SUMMARY_CONFIG).update());
        log(`summary restore from table: ${s(restored.ms)}, ${db.getSummaryStore!().getSize()} entries, heap +${(heapMb() - heap0).toFixed(0)} MB`);
        collectGarbage();
        const q = await timed(async () => db.query!(queries[0][1]));
        log(`  first query after restore (sql): ${q.ms.toFixed(0)} ms`);
        const q2 = await timed(async () => db.query!(queries[2][1]));
        log(`  second query after restore (sql, other index): ${q2.ms.toFixed(0)} ms`);
        heap0 = heapMb();
        const loadAll = await timed(async () => db.getSummaryStore!().ensureAllEntries());
        log(`  load every row (for views / unindexed queries): ${s(loadAll.ms)}, heap +${(heapMb() - heap0).toFixed(0)} MB`);
        setSummarySqlMinEntries(2000);
        await tenant.disposeCacheManager();
        storeFactory.close();
        (summaryDb as DatabaseSync | null)?.close();
        return;
      }
      await tenant.disposeCacheManager();
      storeFactory.close();
    } finally {
      if (!KEEP_DIR) rmSync(dir, { recursive: true, force: true });
    }
  }, 24 * 3600_000);
});
