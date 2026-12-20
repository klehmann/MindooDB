/**
 * History index (docs/history-index.md): the acceptance property of the
 * concept — for random points in time, with concurrent edits on two
 * replicas and entries an offline replica delivers late, the index answers
 * exactly like `openDB({ timeTravelDate }).aggregate()` — plus progress,
 * abort/resume, incremental updates, purge and coalescing.
 */
import { DatabaseSync } from "node:sqlite";

import { BaseMindooTenantFactory } from "../core/BaseMindooTenantFactory";
import { InMemoryContentAddressedStoreFactory } from "../appendonlystores/InMemoryContentAddressedStoreFactory";
import type { InMemoryContentAddressedStore } from "../core/appendonlystores/InMemoryContentAddressedStore";
import { DEFAULT_TENANT_KEY_ID, PUBLIC_INFOS_KEY_ID, type MindooDB, type MindooDoc } from "../core/types";
import { KeyBag } from "../core/keys/KeyBag";
import { NodeCryptoAdapter } from "../node/crypto/NodeCryptoAdapter";
import { createNodeSqliteExecutor } from "../node/appendonlystores/sqlite/NodeSqliteStore";
import { InMemoryLocalCacheStore } from "../core/cache/LocalCacheStore";
import { CacheManager } from "../core/cache/CacheManager";
import { materializeDocuments, type MaterializeTask } from "../core/materialize/materializeCore";
import { nodeSyncEntryCrypto } from "../node/materialize/nodeSyncEntryCrypto";
import { setHistoryBatchEntriesForTesting } from "../core/history/HistoryIndex";
import { SqliteHistoryTable, withHistoryTable, type HistoryTable } from "../core/history/HistoryTable";
import type { HistoryDocument, HistoryIndexStatus } from "../core/history/types";
import type { TimeBasis } from "../core/query/types";
import { installManualSemanticClock, type ManualSemanticClock } from "./_helpers/manualSemanticClock";

const T0 = Date.UTC(2026, 0, 1);
const MIN = 60_000;
const STAGES = ["lead", "qualified", "proposal", "won", "lost"];
const OWNERS = ["ann", "ben", "cid"];

/** Deterministic random numbers. */
function random(seed: number): () => number {
  let state = seed;
  return () => (state = (state * 1103515245 + 12345) % 2147483648) / 2147483648;
}

/** Tenants to dispose after each test (their cache managers run timers). */
const openedTenants: any[] = [];

interface Replica {
  tenant: any;
  db: MindooDB;
}

async function createReplicas(clock: ManualSemanticClock, historyTable: HistoryTable | null): Promise<{ a: Replica; b: Replica }> {
  const crypto = new NodeCryptoAdapter();
  const factoryA = historyTable
    ? new BaseMindooTenantFactory(new InMemoryContentAddressedStoreFactory(), crypto, undefined, withHistoryTable(new InMemoryLocalCacheStore(), historyTable))
    : new BaseMindooTenantFactory(new InMemoryContentAddressedStoreFactory(), crypto);
  const admin = await factoryA.createUserId("CN=admin/O=hist", "adminpass");
  const userA = await factoryA.createUserId("CN=anna/O=hist", "annapass");
  const keyBagA = new KeyBag(userA.userEncryptionKeyPair.privateKey, "annapass", crypto);
  await keyBagA.createDocKey("hist", PUBLIC_INFOS_KEY_ID);
  await keyBagA.createTenantKey("hist");
  const tenantA = await factoryA.openTenant("hist", admin.userSigningKeyPair.publicKey, admin.userEncryptionKeyPair.publicKey, userA, "annapass", keyBagA);
  if (historyTable) {
    const t = tenantA as any;
    const old = t.cacheManager;
    if (old?.timer) {
      clearTimeout(old.timer);
      old.timer = null;
    }
    if (old) old.disposed = true;
    t.cacheManager = new CacheManager(old.getStore(), { flushIntervalMs: 600_000 });
  }
  const dirA = await tenantA.openDirectory();
  await dirA.registerUser(factoryA.toPublicUserId(userA), admin.userSigningKeyPair.privateKey, "adminpass");

  const factoryB = new BaseMindooTenantFactory(new InMemoryContentAddressedStoreFactory(), crypto);
  const userB = await factoryB.createUserId("CN=ben/O=hist", "benpass");
  const keyBagB = new KeyBag(userB.userEncryptionKeyPair.privateKey, "benpass", crypto);
  await keyBagB.set("doc", "hist", DEFAULT_TENANT_KEY_ID, (await keyBagA.get("doc", "hist", DEFAULT_TENANT_KEY_ID))!);
  await keyBagB.set("doc", "hist", PUBLIC_INFOS_KEY_ID, (await keyBagA.get("doc", "hist", PUBLIC_INFOS_KEY_ID))!);
  const tenantB = await factoryB.openTenant("hist", admin.userSigningKeyPair.publicKey, admin.userEncryptionKeyPair.publicKey, userB, "benpass", keyBagB);
  await dirA.registerUser(factoryB.toPublicUserId(userB), admin.userSigningKeyPair.privateKey, "adminpass");
  await (await tenantB.openDB("directory")).pullChangesFrom((await tenantA.openDB("directory")).getStore());
  await (await tenantA.openDB("directory")).pullChangesFrom((await tenantB.openDB("directory")).getStore());
  void clock;
  openedTenants.push(tenantA, tenantB);
  return { a: { tenant: tenantA, db: await tenantA.openDB("deals") }, b: { tenant: tenantB, db: await tenantB.openDB("deals") } };
}

/** Witness every un-witnessed entry of a store at `at` (what the server would do on upload). */
async function witnessAll(db: MindooDB, at: number): Promise<void> {
  const store = db.getStore() as InMemoryContentAddressedStore;
  const metas = (await store.scanEntriesSince!(null, 100_000)).entries.filter((meta) => meta.receivedAt === undefined);
  await store.applyWitnessReceipts(metas.map((meta) => ({ ...meta, receivedAt: at, receivedByPublicKey: "witness" })));
}

/** Count and amount per stage at `t` from the index's versions (a version set at g is visible after g). */
function aggregateFromIndex(docs: HistoryDocument[], t: number): Record<string, [number, number | null]> {
  const out: Record<string, [number, number | null]> = {};
  for (const doc of docs) {
    const version = doc.versions.find((v) => v.from < t && (v.to === null || v.to >= t));
    if (!version) continue;
    const stage = version.values[0] === undefined ? "null" : JSON.stringify(version.values[0]);
    const amount = version.values[1];
    const group = (out[stage] ??= [0, null]);
    group[0]++;
    if (typeof amount === "number") group[1] = (group[1] ?? 0) + amount;
  }
  return out;
}

async function aggregateFromTimeTravel(tenant: any, t: number, timeBasis: TimeBasis): Promise<Record<string, [number, number | null]>> {
  const snapshot = await tenant.openDB("deals", { timeTravelDate: t, timeBasis });
  const result = await snapshot.aggregate({ groupBy: ["stage"], totals: { amount: { op: "sum", field: "amount" } }, filter: undefined });
  await tenant.closeDB("deals", { timeTravelDate: t, timeBasis });
  const out: Record<string, [number, number | null]> = {};
  for (const group of result.groups) out[JSON.stringify(group.key[0])] = [group.count, group.totals.amount];
  return out;
}

async function allIndexDocs(db: MindooDB): Promise<HistoryDocument[]> {
  const index = (db as any).getHistoryIndex();
  const table = (index as any).host.getTable() as HistoryTable;
  return table.readDocuments((index as any).host.historyKey, null, 1_000_000);
}

describe("history index", () => {
  let clock: ManualSemanticClock;
  beforeEach(() => {
    clock = installManualSemanticClock(T0);
  });
  afterEach(async () => {
    clock.restore();
    for (const tenant of openedTenants.splice(0)) await tenant.disposeCacheManager?.();
  });

  for (const [timeBasis, storage] of [["author", "sqlite"], ["trusted", "memory"]] as const) {
    it(`answers like a time-travel instance at random points in time (${timeBasis} clock, ${storage})`, async () => {
      const table = storage === "sqlite" ? new SqliteHistoryTable(createNodeSqliteExecutor(new DatabaseSync(":memory:"))) : null;
      const { a, b } = await createReplicas(clock, table);
      if (timeBasis === "trusted") {
        // The trusted run replays with node:crypto, as the Node workers do.
        const sync = nodeSyncEntryCrypto();
        const subtle = new NodeCryptoAdapter().getSubtle();
        a.tenant.setMaterializationPool({ size: 1, run: (tasks: MaterializeTask[]) => materializeDocuments(tasks, { subtle, sync }), close: async () => {} });
      }
      await a.db.setHistorySetup!({ enabled: true, fields: ["stage", "amount", "owner"], timeBasis, coalesceSeconds: 0 });
      const rnd = random(timeBasis === "author" ? 7 : 11);
      const docs: Array<{ id: string; deleted: boolean }> = [];
      const times: number[] = [];
      let bOffline = false;

      async function sync(): Promise<void> {
        // B uploads (unless offline), the server witnesses, A pulls.
        if (bOffline) return;
        await witnessAll(b.db, clock.now());
        await a.db.pullChangesFrom(b.db.getStore());
        await b.db.pullChangesFrom(a.db.getStore());
      }

      for (let step = 0; step < 160; step++) {
        clock.advance(Math.floor(rnd() * 30 * MIN) + 1);
        times.push(clock.now());
        const replica = rnd() < 0.35 ? b : a;
        const r = rnd();
        if (docs.length < 4 || r < 0.15) {
          const doc = await replica.db.createDocument({
            initialValues: { type: "deal", stage: "lead", amount: Math.round(rnd() * 1000), owner: OWNERS[Math.floor(rnd() * 3)], title: `t${step}` },
          });
          docs.push({ id: doc.getId(), deleted: false });
        } else {
          const target = docs[Math.floor(rnd() * docs.length)];
          let doc: MindooDoc;
          try {
            doc = await replica.db.getDocument(target.id);
          } catch {
            continue; // not on this replica yet, or deleted there
          }
          if (r < 0.2) {
            await replica.db.deleteDocument(target.id);
          } else if (r < 0.6) {
            await replica.db.applyDocumentUpdate!(doc, { set: { stage: STAGES[Math.floor(rnd() * STAGES.length)] } });
          } else if (r < 0.8) {
            await replica.db.applyDocumentUpdate!(doc, { set: { amount: Math.round(rnd() * 1000) } });
          } else if (r < 0.9) {
            await replica.db.applyDocumentUpdate!(doc, { set: { title: `x${step}` } }); // untracked
          } else {
            await replica.db.applyDocumentUpdate!(doc, { set: { owner: OWNERS[Math.floor(rnd() * 3)] } });
          }
        }
        if (replica === a) await witnessAll(a.db, clock.now() + Math.floor(rnd() * 3 * MIN));
        if (step % 9 === 0) await sync();
        // B goes offline for a while: its entries arrive late, older than what A indexed meanwhile.
        if (step === 40) bOffline = true;
        if (step === 90) {
          bOffline = false;
          await sync();
        }
        if (step % 25 === 0) await a.db.updateHistoryIndex!();
      }
      await sync();
      clock.advance(MIN);
      await witnessAll(a.db, clock.now());
      const status = await a.db.updateHistoryIndex!();
      expect(status.state).toBe("ready");
      expect(status.storage).toBe(storage);

      const indexDocs = await allIndexDocs(a.db);
      expect(indexDocs.length).toBeGreaterThan(0);
      const cutoffs = [T0 - 1, times[5], times[39] + 1, times[64], times[90] - 1, times[120], times[159], clock.now() + 1];
      for (let i = 0; i < 8; i++) cutoffs.push(T0 + Math.floor(rnd() * (clock.now() - T0)));
      let nonEmpty = 0;
      for (const t of cutoffs) {
        const expected = await aggregateFromTimeTravel(a.tenant, t, timeBasis);
        if (Object.keys(expected).length > 1) nonEmpty++;
        expect({ t, groups: aggregateFromIndex(indexDocs, t) }).toEqual({ t, groups: expected });
      }
      expect(nonEmpty).toBeGreaterThan(cutoffs.length / 2);
      // B's documents (some delivered late, after A had indexed newer entries) are in the index.
      const authors = new Set(indexDocs.flatMap((doc) => doc.versions.map((v) => v.author)));
      expect(authors.size).toBe(2);
    }, 240_000);
  }

  it("reports progress, pauses on abort and resumes", async () => {
    const { a } = await createReplicas(clock, null);
    for (let i = 0; i < 30; i++) {
      clock.advance(MIN);
      const doc = await a.db.createDocument({ initialValues: { stage: "lead", amount: i } });
      clock.advance(MIN);
      await a.db.applyDocumentUpdate!(doc, { set: { stage: "won" } });
    }
    // No background runs: this test drives the index itself.
    a.db.setSummaryAutoUpdateEnabled!(false);
    await a.db.setHistorySetup!({ enabled: true, fields: ["stage", "amount"], timeBasis: "author", coalesceSeconds: 0 });
    const seen: HistoryIndexStatus[] = [];
    const controller = new AbortController();
    const off = a.db.onHistoryIndexProgress!((s) => {
      seen.push(s);
      if (s.entriesDone > 0) controller.abort();
    });
    // Small batches, so the abort lands in the middle.
    const previous = setHistoryBatchEntriesForTesting(10);
    let status = await a.db.updateHistoryIndex!({ signal: controller.signal });
    off();
    expect(seen[0].entriesTotal).toBe(60);
    expect(status.state).toBe("paused");
    expect(status.entriesDone).toBeLessThan(60);
    status = await a.db.updateHistoryIndex!();
    setHistoryBatchEntriesForTesting(previous);
    expect(status.state).toBe("ready");
    expect(status.docs).toBe(30);
    expect(status.versions).toBe(60);
    expect(status.coveredUntil).toBe(clock.now());
  }, 60_000);

  it("follows new entries, recomputes late ones, removes purged documents and coalesces", async () => {
    const { a } = await createReplicas(clock, null);
    a.db.setSummaryAutoUpdateEnabled!(false);
    await a.db.setHistorySetup!({ enabled: true, fields: ["stage"], timeBasis: "author", coalesceSeconds: 120 });
    clock.advance(MIN);
    const doc = await a.db.createDocument({ initialValues: { stage: "lead" } });
    const created = clock.now();
    clock.advance(30_000);
    await a.db.applyDocumentUpdate!(doc, { set: { stage: "qualified" } }); // same author within 120 s: one version
    const coalesced = clock.now();
    clock.advance(10 * MIN);
    await a.db.applyDocumentUpdate!(doc, { set: { stage: "won" } });
    const won = clock.now();
    await a.db.updateHistoryIndex!();
    let docs = await allIndexDocs(a.db);
    expect(docs[0].versions.map((v) => [v.from, v.to, v.values[0]])).toEqual([
      [coalesced, won, "qualified"],
      [won, null, "won"],
    ]);
    expect(created).toBeLessThan(coalesced);

    // A late entry (written "earlier" by a device with an old clock) rewrites the document's history.
    // It builds on "won", so it takes effect only from "won" on (as in a time-travel instance).
    clock.set(won - 5 * MIN);
    await a.db.applyDocumentUpdate!(doc, { set: { stage: "proposal" } });
    clock.set(won + 20 * MIN);
    await a.db.updateHistoryIndex!();
    docs = await allIndexDocs(a.db);
    expect(docs[0].versions.map((v) => [v.from, v.values[0]])).toEqual([
      [coalesced, "qualified"],
      [won, "proposal"],
    ]);

    // Deleting ends the versions; purging removes the document's rows.
    clock.advance(MIN);
    await a.db.deleteDocument(doc.getId());
    await a.db.updateHistoryIndex!();
    docs = await allIndexDocs(a.db);
    expect(docs[0].versions[docs[0].versions.length - 1].to).toBe(clock.now());
    // Purge and key removal drop the document's rows at once.
    await (a.db as any).getHistoryIndex().removeDocuments([doc.getId()]);
    expect(await allIndexDocs(a.db)).toEqual([]);

    // Disabling the setup drops the index.
    await a.db.setHistorySetup!({ enabled: false, fields: ["stage"] });
    const status = await a.db.updateHistoryIndex!();
    expect(status.state).toBe("disabled");
  }, 60_000);
});
