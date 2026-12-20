/**
 * Queries over the history index (docs/history-index.md#queries): the SQL
 * path equals the JavaScript path, trends equal time-travel instances at
 * the bucket ends, and `asOf` / `compareAt` are answered from an exact index
 * without opening time-travel instances.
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
import { SqliteHistoryTable, withHistoryTable } from "../core/history/HistoryTable";
import { trendBuckets } from "../core/history/historyQueries";
import { createViewLanguage } from "../core/expressions";
import { installManualSemanticClock, type ManualSemanticClock } from "./_helpers/manualSemanticClock";

const v = createViewLanguage<Record<string, unknown>>();
const DAY = 86_400_000;
const T0 = Date.UTC(2026, 0, 1);
const END = Date.UTC(2026, 3, 1);
const STAGES = ["lead", "qualified", "proposal", "won", "lost"];

function random(seed: number): () => number {
  let state = seed;
  return () => (state = (state * 1103515245 + 12345) % 2147483648) / 2147483648;
}

/** Rounds floating totals (sums in another order may differ in the last bits). */
function round<T>(value: T): T {
  return JSON.parse(JSON.stringify(value, (_, x) => (typeof x === "number" && !Number.isInteger(x) ? Math.round(x * 1e6) / 1e6 : x)));
}

describe("history index queries", () => {
  let clock: ManualSemanticClock;
  let tenant: any;
  let db: MindooDB;

  beforeAll(async () => {
    clock = installManualSemanticClock(T0);
    const crypto = new NodeCryptoAdapter();
    const table = new SqliteHistoryTable(createNodeSqliteExecutor(new DatabaseSync(":memory:")));
    const factory = new BaseMindooTenantFactory(new InMemoryContentAddressedStoreFactory(), crypto, undefined, withHistoryTable(new InMemoryLocalCacheStore(), table));
    const admin = await factory.createUserId("CN=admin/O=hq", "adminpass");
    const user = await factory.createUserId("CN=anna/O=hq", "annapass");
    const keyBag = new KeyBag(user.userEncryptionKeyPair.privateKey, "annapass", crypto);
    await keyBag.createDocKey("hq", PUBLIC_INFOS_KEY_ID);
    await keyBag.createTenantKey("hq");
    tenant = await factory.openTenant("hq", admin.userSigningKeyPair.publicKey, admin.userEncryptionKeyPair.publicKey, user, "annapass", keyBag);
    const old = tenant.cacheManager;
    if (old?.timer) clearTimeout(old.timer);
    old.timer = null;
    old.disposed = true;
    tenant.cacheManager = new CacheManager(old.getStore(), { flushIntervalMs: 3_600_000 });
    await (await tenant.openDirectory()).registerUser(factory.toPublicUserId(user), admin.userSigningKeyPair.privateKey, "adminpass");
    db = await tenant.openDB("deals");
    db.setSummaryAutoUpdateEnabled!(false);
    await db.setHistorySetup!({ enabled: true, fields: ["stage", "amount", "tags"], timeBasis: "author", coalesceSeconds: 0 });

    const rnd = random(3);
    const events: Array<{ t: number; run: () => Promise<unknown> }> = [];
    for (let i = 0; i < 60; i++) {
      let t = T0 + Math.floor(rnd() * 60 * DAY);
      const id = `deal_${String(i).padStart(3, "0")}`;
      const amount = rnd() < 0.1 ? "n/a" : Math.round(rnd() * 1000);
      events.push({ t, run: () => db.createDocument({ id, assumeUniqueId: true, initialValues: { stage: "lead", amount, tags: i % 3 === 0 ? ["a"] : [] } }) });
      for (let s = 1; s < 4 && rnd() < 0.8; s++) {
        t += Math.floor(rnd() * 15 * DAY) + 1;
        const stage = s === 3 ? (rnd() < 0.5 ? "won" : "lost") : STAGES[s];
        const set = rnd() < 0.3 ? { stage, amount: Math.round(rnd() * 1000) } : { stage };
        events.push({ t, run: async () => db.applyDocumentUpdate!(await db.getDocument(id), { set }) });
      }
      if (rnd() < 0.1) {
        t += 3 * DAY;
        events.push({ t, run: () => db.deleteDocument(id) });
      }
    }
    events.sort((a, b) => a.t - b.t);
    for (const event of events) {
      clock.set(event.t);
      await event.run();
    }
    clock.set(END + DAY);
    const status = await db.updateHistoryIndex!();
    expect(status.state).toBe("ready");
  }, 120_000);

  afterAll(async () => {
    clock.restore();
    await tenant.disposeCacheManager?.();
  });

  it("computes calendar buckets", () => {
    const weeks = trendBuckets(Date.UTC(2026, 0, 7), Date.UTC(2026, 0, 20), "week");
    expect(weeks.map(([start, end, label]) => [new Date(start).toISOString().slice(0, 10), new Date(end).toISOString().slice(0, 10), label])).toEqual([
      ["2026-01-05", "2026-01-12", "2026-W02"],
      ["2026-01-12", "2026-01-19", "2026-W03"],
      ["2026-01-19", "2026-01-20", "2026-W04"],
    ]);
    expect(trendBuckets(Date.UTC(2026, 1, 3), Date.UTC(2026, 6, 1), "quarter").map(([, , label]) => label)).toEqual(["2026-Q1", "2026-Q2"]);
    const berlin = trendBuckets(Date.UTC(2026, 0, 1), Date.UTC(2026, 0, 3), "day", 60);
    expect(berlin[0][0]).toBe(Date.UTC(2025, 11, 31, 23));
  });

  it("trend: SQL equals JavaScript and the time-travel instances at the bucket ends", async () => {
    const request = {
      range: [T0, END] as [number, number],
      groupBy: "stage",
      totals: {
        amount: { op: "sum" as const, field: "amount" },
        n: { op: "count" as const, field: "amount" },
        avg: { op: "avg" as const, field: "amount" },
        min: { op: "min" as const, field: "amount" },
        max: { op: "max" as const, field: "amount" },
      },
    };
    for (const bucket of ["week", "month", 5 * DAY] as const) {
      const sql = await db.trend!({ ...request, bucket });
      const js = await db.trend!({ ...request, bucket }, { useSql: false });
      expect({ bucket, points: round(sql.points) }).toEqual({ bucket, points: round(js.points) });
      expect(sql.coverage).toBe("full");
    }
    const months = await db.trend!({ ...request, bucket: "month" });
    for (const end of [...new Set(months.points.map((p) => p.end))]) {
      const snapshot = await tenant.openDB("deals", { timeTravelDate: end });
      const expected = await snapshot.aggregate({ groupBy: ["stage"], totals: request.totals });
      await tenant.closeDB("deals", { timeTravelDate: end });
      const actual = months.points.filter((p) => p.end === end).map((p) => ({ key: [p.key], count: p.count, totals: p.totals }));
      expect(round(actual)).toEqual(round(expected.groups));
    }
    // A filter (JavaScript path) and min/max.
    const filtered = await db.trend!({ range: [T0, END], bucket: "month", filter: v.gt(v.field("amount"), 500), totals: { max: { op: "max", field: "amount" } } });
    for (const point of filtered.points) expect(point.totals.max).toBeGreaterThan(500);
  }, 60_000);

  it("durations, transitions and change statistics: SQL equals JavaScript", async () => {
    const range: [number, number] = [T0, END];
    const plain = await db.durations!({ field: "stage", range });
    expect(round(plain)).toEqual(round(await db.durations!({ field: "stage", range }, { useSql: false })));
    expect(plain.values[0].medianMs).toBeUndefined();
    const stats = ["median", "p90", "docs"] as Array<"median" | "p90" | "docs">;
    const d1 = await db.durations!({ field: "stage", range, stats });
    const d2 = await db.durations!({ field: "stage", range, stats }, { useSql: false });
    expect(round(d1)).toEqual(round(d2));
    expect(round(d1.values.map(({ docs, medianMs, p90Ms, ...rest }) => rest))).toEqual(round(plain.values));
    expect(d1.values.map((x) => x.value)).toEqual(["lead", "lost", "proposal", "qualified", "won"]);
    const lead = d1.values.find((x) => x.value === "lead")!;
    expect(lead.docs).toBeGreaterThan(30);
    expect(lead.medianMs).toBeLessThanOrEqual(lead.p90Ms);

    const t1 = await db.transitions!({ field: "stage", range });
    const t2 = await db.transitions!({ field: "stage", range }, { useSql: false });
    expect(round(t1)).toEqual(round(t2));
    const created = t1.transitions.find((x) => x.from === null && x.to === "lead")!;
    expect(created.count).toBeGreaterThan(50); // creations (and undeletes)
    expect(t1.transitions.find((x) => x.from === "lead" && x.to === "qualified")!.avgAfterMs).toBeGreaterThan(0);

    for (const groupBy of ["_author", "docId", "field"] as const) {
      const c1 = await db.changeStats!({ range, groupBy });
      const c2 = await db.changeStats!({ range, groupBy }, { useSql: false });
      expect(c1).toEqual(c2);
    }
    const byField = await db.changeStats!({ range, groupBy: "field" });
    expect(byField.stats.find((x) => x.key === "stage")!.changes).toBeGreaterThan(40);
  }, 60_000);

  it("queryHistory: a document's field history and spans at a point in time", async () => {
    const history = await db.queryHistory!({ time: { all: true }, docId: "deal_001", fields: ["stage"] });
    expect(history.rows.length).toBeGreaterThan(0);
    expect(history.rows[0].value).toBe("lead");
    for (let i = 1; i < history.rows.length; i++) expect(history.rows[i].validFrom).toBeGreaterThanOrEqual(history.rows[i - 1].validTo ?? Infinity);
    const t = T0 + 30 * DAY;
    const asOf = await db.queryHistory!({ time: { asOf: t }, fields: ["stage"], filter: v.eq(v.field("stage"), "lead") });
    const snapshot = await tenant.openDB("deals", { timeTravelDate: t });
    const expected = await snapshot.query({ filter: v.eq(v.field("stage"), "lead") });
    await tenant.closeDB("deals", { timeTravelDate: t });
    expect(asOf.rows.map((r) => r.docId).sort()).toEqual(expected.rows.map((r: any) => r.docId).sort());
    const paged = await db.queryHistory!({ time: { fromTo: [T0, END] }, limit: 5, offset: 2, direction: "descending" });
    expect(paged.rows).toHaveLength(5);
    expect(paged.total).toBeGreaterThan(100);
    await expect(db.queryHistory!({ time: { all: true }, filter: v.eq(v.field("title"), "x") })).rejects.toThrow(/not tracked/);
  });

  it("answers aggregate asOf and compareAt from the exact index", async () => {
    const t = T0 + 45 * DAY;
    const request = { groupBy: ["stage"], totals: { amount: { op: "sum" as const, field: "amount" } } };
    const fromIndex = await db.aggregate!({ ...request, asOf: t });
    expect(tenant.hasOpenTimeTravelInstance("deals", t, "author")).toBe(false);
    const snapshot = await tenant.openDB("deals", { timeTravelDate: t });
    expect(round(fromIndex.groups)).toEqual(round((await snapshot.aggregate(request)).groups));
    await tenant.closeDB("deals", { timeTravelDate: t });

    // A list value among the keys: the SQL GROUP BY steps aside, the result stays exact.
    const byTags = await db.aggregate!({ groupBy: ["tags", "stage"], totals: { max: { op: "max", field: "amount" } }, asOf: t });
    const snapshotTags = await tenant.openDB("deals", { timeTravelDate: t });
    expect(round(byTags.groups)).toEqual(round((await snapshotTags.aggregate({ groupBy: ["tags", "stage"], totals: { max: { op: "max", field: "amount" } } })).groups));
    await tenant.closeDB("deals", { timeTravelDate: t });

    const from = T0 + 20 * DAY;
    const diff = await db.compareAt!({ from, to: t, fields: ["stage", "amount"] });
    expect(tenant.hasOpenTimeTravelInstance("deals", from, "author")).toBe(false);
    const a = await tenant.openDB("deals", { timeTravelDate: from });
    const b = await tenant.openDB("deals", { timeTravelDate: t });
    const rows = async (x: any) => (await x.query({ fields: ["stage", "amount"] })).rows;
    const before = new Map((await rows(a)).map((r: any) => [r.docId, r.fields]));
    const after = new Map((await rows(b)).map((r: any) => [r.docId, r.fields]));
    expect(diff.added.map((r) => r.docId)).toEqual([...after.keys()].filter((id) => !before.has(id)).sort());
    expect(diff.removed.map((r) => r.docId)).toEqual([...before.keys()].filter((id) => !after.has(id)).sort());
    expect(diff.changed.map((c) => c.docId)).toEqual(
      [...before.keys()].filter((id) => after.has(id) && JSON.stringify(before.get(id)) !== JSON.stringify(after.get(id))).sort(),
    );
  }, 60_000);
});
