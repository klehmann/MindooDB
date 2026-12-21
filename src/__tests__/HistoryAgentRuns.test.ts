/**
 * History index with merged agent runs (`historySetup.coalesceAgentRuns`),
 * `roundTo` and the default clock of `asOf`/`compareAt`
 * (docs/history-index.md): merged runs are one version for the statistics,
 * yet `aggregate({ asOf })` and `compareAt()` stay equal to time-travel
 * instances because documents whose run spans the point in time are
 * replayed for it.
 */
import { DatabaseSync } from "node:sqlite";

import { BaseMindooTenantFactory } from "../core/BaseMindooTenantFactory";
import { InMemoryContentAddressedStoreFactory } from "../appendonlystores/InMemoryContentAddressedStoreFactory";
import { PUBLIC_INFOS_KEY_ID, type MindooDB } from "../core/types";
import { KeyBag } from "../core/keys/KeyBag";
import { NodeCryptoAdapter } from "../node/crypto/NodeCryptoAdapter";
import { createNodeSqliteExecutor } from "../node/appendonlystores/sqlite/NodeSqliteStore";
import { InMemoryLocalCacheStore } from "../core/cache/LocalCacheStore";
import { CacheManager } from "../core/cache/CacheManager";
import { SqliteHistoryTable, withHistoryTable, type HistoryTable } from "../core/history/HistoryTable";
import type { HistoryDocument } from "../core/history/types";
import { installManualSemanticClock, type ManualSemanticClock } from "./_helpers/manualSemanticClock";

const T0 = Date.UTC(2026, 0, 1);
const MIN = 60_000;
const STAGES = ["lead", "qualified", "proposal", "won", "lost"];

function random(seed: number): () => number {
  let state = seed;
  return () => (state = (state * 1103515245 + 12345) % 2147483648) / 2147483648;
}

function round<T>(value: T): T {
  return JSON.parse(JSON.stringify(value, (_, x) => (typeof x === "number" && !Number.isInteger(x) ? Math.round(x * 1e6) / 1e6 : x)));
}

describe("history index: agent runs, roundTo, default clock", () => {
  let clock: ManualSemanticClock;
  let tenant: any;
  let db: MindooDB;

  async function open(table: HistoryTable | null): Promise<void> {
    const crypto = new NodeCryptoAdapter();
    const factory = table
      ? new BaseMindooTenantFactory(new InMemoryContentAddressedStoreFactory(), crypto, undefined, withHistoryTable(new InMemoryLocalCacheStore(), table))
      : new BaseMindooTenantFactory(new InMemoryContentAddressedStoreFactory(), crypto);
    const admin = await factory.createUserId("CN=admin/O=runs", "adminpass");
    const user = await factory.createUserId("CN=anna/O=runs", "annapass");
    const keyBag = new KeyBag(user.userEncryptionKeyPair.privateKey, "annapass", crypto);
    await keyBag.createDocKey("runs", PUBLIC_INFOS_KEY_ID);
    await keyBag.createTenantKey("runs");
    tenant = await factory.openTenant("runs", admin.userSigningKeyPair.publicKey, admin.userEncryptionKeyPair.publicKey, user, "annapass", keyBag);
    if (table) {
      const old = tenant.cacheManager;
      if (old?.timer) clearTimeout(old.timer);
      old.timer = null;
      old.disposed = true;
      tenant.cacheManager = new CacheManager(old.getStore(), { flushIntervalMs: 3_600_000 });
    }
    await (await tenant.openDirectory()).registerUser(factory.toPublicUserId(user), admin.userSigningKeyPair.privateKey, "adminpass");
    db = await tenant.openDB("deals");
    db.setSummaryAutoUpdateEnabled!(false);
  }

  /** Deals edited by hand and by agent runs (3–5 tool calls a few seconds apart, one run id). */
  async function seed(rnd: () => number): Promise<{ runWindows: Array<[number, number]> }> {
    const ids: string[] = [];
    const runWindows: Array<[number, number]> = [];
    for (let step = 0; step < 120; step++) {
      clock.advance(Math.floor(rnd() * 20 * MIN) + 1);
      if (ids.length < 5 || rnd() < 0.12) {
        const doc = await db.createDocument({ initialValues: { stage: "lead", amount: Math.round(rnd() * 1000) } });
        ids.push(doc.getId());
        continue;
      }
      const id = ids[Math.floor(rnd() * ids.length)];
      let doc;
      try {
        doc = await db.getDocument(id);
      } catch {
        continue;
      }
      if (rnd() < 0.3) {
        // An agent run: several tool calls, seconds apart.
        const runId = `run-${step}`;
        const start = clock.now();
        const calls = 3 + Math.floor(rnd() * 3);
        for (let call = 0; call < calls; call++) {
          if (call > 0) clock.advance(2000 + Math.floor(rnd() * 8000));
          const set = rnd() < 0.5 ? { stage: STAGES[Math.floor(rnd() * STAGES.length)] } : { amount: Math.round(rnd() * 1000) };
          await db.applyDocumentUpdate!(await db.getDocument(id), { set }, { attribution: { kind: "agent", via: "webmcp", tool: "deal_update", runId } });
        }
        runWindows.push([start, clock.now()]);
      } else if (rnd() < 0.1) {
        await db.deleteDocument(id);
      } else {
        await db.applyDocumentUpdate!(doc, { set: { stage: STAGES[Math.floor(rnd() * STAGES.length)], amount: Math.round(rnd() * 1000) } });
      }
    }
    clock.advance(MIN);
    return { runWindows };
  }

  async function timeTravelAggregate(t: number, timeBasis: "author" | "trusted") {
    const snapshot = await tenant.openDB("deals", { timeTravelDate: t, timeBasis });
    const result = await snapshot.aggregate({ groupBy: ["stage"], totals: { amount: { op: "sum", field: "amount" } } });
    await tenant.closeDB("deals", { timeTravelDate: t, timeBasis });
    return result.groups;
  }

  beforeEach(() => {
    clock = installManualSemanticClock(T0);
  });
  afterEach(async () => {
    clock.restore();
    await tenant?.disposeCacheManager?.();
  });

  for (const storage of ["sqlite", "memory"] as const) {
    it(`merges agent runs and stays exact for asOf/compareAt (${storage})`, async () => {
      await open(storage === "sqlite" ? new SqliteHistoryTable(createNodeSqliteExecutor(new DatabaseSync(":memory:"))) : null);
      const rnd = random(storage === "sqlite" ? 5 : 9);
      const { runWindows } = await seed(rnd);
      expect(runWindows.length).toBeGreaterThan(10);

      // Without merging: one version per change.
      await db.setHistorySetup!({ enabled: true, fields: ["stage", "amount"], timeBasis: "author" });
      const plain = await db.updateHistoryIndex!();
      await db.setHistorySetup!({ enabled: true, fields: ["stage", "amount"], timeBasis: "author", coalesceAgentRuns: true });
      const merged = await db.updateHistoryIndex!();
      expect(merged.versions).toBeLessThan(plain.versions);
      const docs: HistoryDocument[] = await (db as any).getHistoryIndex().host.getTable().readDocuments((db as any).getHistoryIndex().host.historyKey, null, 100_000);
      expect(docs.some((doc) => doc.versions.some((v) => v.runFrom !== undefined))).toBe(true);

      // Points in time inside runs (replayed) and elsewhere.
      const cutoffs = runWindows.slice(0, 8).map(([a, b]) => a + Math.floor((b - a) / 2));
      for (let i = 0; i < 6; i++) cutoffs.push(T0 + Math.floor(rnd() * (clock.now() - T0)));
      let replayed = 0;
      for (const t of cutoffs) {
        const fromIndex = await db.aggregate!({ groupBy: ["stage"], totals: { amount: { op: "sum", field: "amount" } }, asOf: t });
        replayed += (db as any).lastHistoryReplayCount;
        expect(tenant.hasOpenTimeTravelInstance("deals", t, "author")).toBe(false);
        expect({ t, groups: round(fromIndex.groups) }).toEqual({ t, groups: round(await timeTravelAggregate(t, "author")) });
      }
      expect(replayed).toBeGreaterThan(0);

      // compareAt across a run boundary equals the time-travel comparison.
      const [a, b] = runWindows[2];
      const inside = a + Math.floor((b - a) / 2);
      const diff = await db.compareAt!({ from: inside, to: b + MIN, fields: ["stage", "amount"] });
      const before = await tenant.openDB("deals", { timeTravelDate: inside });
      const after = await tenant.openDB("deals", { timeTravelDate: b + MIN });
      const rows = async (x: any) => new Map((await x.query({ fields: ["stage", "amount"] })).rows.map((r: any) => [r.docId, JSON.stringify([r.fields.stage, r.fields.amount])]));
      const [rb, ra] = [await rows(before), await rows(after)];
      expect(diff.changed.map((c) => c.docId)).toEqual([...rb.keys()].filter((id) => ra.has(id) && rb.get(id) !== ra.get(id)).sort());
      expect(diff.added.map((r) => r.docId)).toEqual([...ra.keys()].filter((id) => !rb.has(id)).sort());

      // The statistics count a run once.
      const range: [number, number] = [T0, clock.now()];
      const plainChanges = plain.versions;
      const stats = await db.changeStats!({ range, groupBy: "field" });
      expect(stats.stats.reduce((sum, s) => sum + s.sets, 0)).toBeLessThan(plainChanges * 2);
    }, 180_000);
  }

  it("rounds asOf and compareAt down, so repeated relative points reuse one instance", async () => {
    await open(null);
    await seed(random(13));
    const now = clock.now();
    await db.query!({ asOf: now - 7 * 86_400_000 + 12_345, roundTo: "minute" });
    await db.query!({ asOf: now - 7 * 86_400_000 + 23_456, roundTo: "minute" });
    const rounded = Math.floor((now - 7 * 86_400_000 + 12_345) / MIN) * MIN;
    const instances = [...tenant.databaseCache.keys()].filter((key: string) => key.startsWith("deals::tt:"));
    expect(instances).toEqual([`deals::tt:${rounded}`]);
    const diff = await db.compareAt!({ from: now - 3_600_000 + 999, to: now - 1, roundTo: "hour" });
    expect(diff.from).toBe(Math.floor((now - 3_600_000 + 999) / 3_600_000) * 3_600_000);
    expect(diff.to).toBe(Math.floor((now - 1) / 3_600_000) * 3_600_000);
    await expect(db.query!({ asOf: now, roundTo: "week" as any })).rejects.toThrow(/roundTo/);
  }, 60_000);

  it("uses the history index's clock when asOf names none", async () => {
    await open(null);
    await seed(random(17));
    // The server witnessed every entry an hour after it was written.
    const store = db.getStore() as any;
    const metas = (await store.scanEntriesSince(null, 100_000)).entries;
    await store.applyWitnessReceipts(metas.map((meta: any) => ({ ...meta, receivedAt: meta.createdAt + 60 * MIN, receivedByPublicKey: "witness" })));
    clock.advance(2 * 60 * MIN);
    await db.setHistorySetup!({ enabled: true, fields: ["stage", "amount"], timeBasis: "trusted" });
    await db.updateHistoryIndex!();
    const t = T0 + Math.floor((clock.now() - T0) / 2);
    const result = await db.aggregate!({ groupBy: ["stage"], totals: { amount: { op: "sum", field: "amount" } }, asOf: t });
    expect(tenant.hasOpenTimeTravelInstance("deals", t, "trusted")).toBe(false);
    expect(result.total).toBeGreaterThan(0);
    expect(round(result.groups)).toEqual(round(await timeTravelAggregate(t, "trusted")));
    // An explicit clock still wins.
    const author = await db.aggregate!({ groupBy: ["stage"], asOf: t, timeBasis: "author" });
    expect(author.total).toBeGreaterThan(0);
  }, 60_000);
});
