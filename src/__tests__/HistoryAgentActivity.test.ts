/**
 * Agent activity from the history index (docs/history-index.md): the
 * attribution kept per version and field span, `db.agentRuns()` from the run
 * index (every agent change, any field), the agent groupings of
 * `changeStats` and `queryHistory({ agent })`. Checked against the
 * attribution `iterateDocumentHistory()` reports, on SQLite and in memory.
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
import { agentRuns, type MindooAgentRun } from "../core/history/historyQueries";
import { installManualSemanticClock, type ManualSemanticClock } from "./_helpers/manualSemanticClock";

const T0 = Date.UTC(2026, 0, 1);
const MIN = 60_000;
const STAGES = ["lead", "qualified", "proposal", "won", "lost"];
const TOOLS = ["deal_update", "deal_note", "deal_assign"];

function random(seed: number): () => number {
  let state = seed;
  return () => (state = (state * 1103515245 + 12345) % 2147483648) / 2147483648;
}

describe("history index: agent activity", () => {
  let clock: ManualSemanticClock;
  let tenant: any;
  let db: MindooDB;

  async function open(table: HistoryTable | null): Promise<void> {
    const crypto = new NodeCryptoAdapter();
    const factory = table
      ? new BaseMindooTenantFactory(new InMemoryContentAddressedStoreFactory(), crypto, undefined, withHistoryTable(new InMemoryLocalCacheStore(), table))
      : new BaseMindooTenantFactory(new InMemoryContentAddressedStoreFactory(), crypto);
    const admin = await factory.createUserId("CN=admin/O=act", "adminpass");
    const user = await factory.createUserId("CN=anna/O=act", "annapass");
    const keyBag = new KeyBag(user.userEncryptionKeyPair.privateKey, "annapass", crypto);
    await keyBag.createDocKey("act", PUBLIC_INFOS_KEY_ID);
    await keyBag.createTenantKey("act");
    tenant = await factory.openTenant("act", admin.userSigningKeyPair.publicKey, admin.userEncryptionKeyPair.publicKey, user, "annapass", keyBag);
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

  /**
   * Deals edited by hand, by agent runs over several deals (with run ids,
   * two apps, several tools; also untracked fields) and by single agent
   * changes without a run id.
   */
  async function seed(rnd: () => number): Promise<string[]> {
    const ids: string[] = [];
    let counter = 0;
    for (let step = 0; step < 70; step++) {
      clock.advance(Math.floor(rnd() * 30 * MIN) + 1);
      if (ids.length < 6 || rnd() < 0.15) {
        ids.push((await db.createDocument({ initialValues: { stage: "lead", amount: Math.round(rnd() * 1000) } })).getId());
        continue;
      }
      const r = rnd();
      if (r < 0.35) {
        const runId = `run-${step}`;
        const app = rnd() < 0.5 ? "crm" : "assistant";
        const docs = 1 + Math.floor(rnd() * 3);
        for (let k = 0; k < docs; k++) {
          const id = ids[Math.floor(rnd() * ids.length)];
          const calls = 1 + Math.floor(rnd() * 3);
          for (let call = 0; call < calls; call++) {
            clock.advance(1000 + Math.floor(rnd() * 5000));
            const tool = TOOLS[Math.floor(rnd() * TOOLS.length)];
            const set =
              tool === "deal_note"
                ? { notes: `note ${counter++}` } // not tracked by the index
                : tool === "deal_assign"
                  ? { owner: `user${counter++}` }
                  : { stage: STAGES[Math.floor(rnd() * STAGES.length)], amount: counter++ };
            await db.applyDocumentUpdate!(await db.getDocument(id), { set }, {
              attribution: { kind: "agent", via: "webmcp", app, tool, runId, model: "test-model", confirmed: rnd() < 0.5 },
            });
          }
        }
      } else if (r < 0.45) {
        const id = ids[Math.floor(rnd() * ids.length)];
        await db.applyDocumentUpdate!(await db.getDocument(id), { set: { amount: counter++ } }, { attribution: { kind: "agent", via: "mcp", tool: "deal_update" } });
      } else {
        const id = ids[Math.floor(rnd() * ids.length)];
        await db.applyDocumentUpdate!(await db.getDocument(id), { set: { stage: STAGES[Math.floor(rnd() * STAGES.length)], amount: counter++ } });
      }
    }
    clock.advance(MIN);
    return ids;
  }

  /** The runs as iterateDocumentHistory() reports the attribution. */
  async function oracleRuns(ids: string[]): Promise<Map<string, { docs: Map<string, { entries: number; tools: Set<string>; from: number; to: number }>; via: string; app?: string }>> {
    const runs = new Map<string, { docs: Map<string, { entries: number; tools: Set<string>; from: number; to: number }>; via: string; app?: string }>();
    for (const id of ids) {
      for await (const entry of db.iterateDocumentHistory(id)) {
        const attribution = (entry as any).attribution;
        if (!attribution) continue;
        const key = attribution.runId ?? `~${(entry as any).changeEntryId}`;
        let run = runs.get(key);
        if (!run) runs.set(key, (run = { docs: new Map(), via: attribution.via, ...(attribution.app ? { app: attribution.app } : {}) }));
        let doc = run.docs.get(id);
        const t = (entry as any).changeCreatedAt as number;
        if (!doc) run.docs.set(id, (doc = { entries: 0, tools: new Set(), from: t, to: t }));
        doc.entries++;
        if (attribution.tool) doc.tools.add(attribution.tool);
        doc.from = Math.min(doc.from, t);
        doc.to = Math.max(doc.to, t);
      }
    }
    return runs;
  }

  async function allRuns(request: Parameters<NonNullable<MindooDB["agentRuns"]>>[0] = {}, useSql?: boolean): Promise<MindooAgentRun[]> {
    const out: MindooAgentRun[] = [];
    let after: string | undefined;
    for (;;) {
      const page = await db.agentRuns!({ ...request, limit: 4, ...(after ? { after } : {}) }, useSql === false ? { useSql: false } : undefined);
      out.push(...page.runs);
      if (!page.nextCursor) return out;
      after = page.nextCursor;
    }
  }

  beforeEach(() => {
    clock = installManualSemanticClock(T0);
  });
  afterEach(async () => {
    clock.restore();
    await tenant?.disposeCacheManager?.();
  });

  for (const storage of ["sqlite", "memory"] as const) {
    it(`reports every agent run like iterateDocumentHistory (${storage})`, async () => {
      await open(storage === "sqlite" ? new SqliteHistoryTable(createNodeSqliteExecutor(new DatabaseSync(":memory:"))) : null);
      const ids = await seed(random(storage === "sqlite" ? 21 : 23));
      await db.setHistorySetup!({ enabled: true, fields: ["stage", "amount"], timeBasis: "author" });
      await db.updateHistoryIndex!();

      const expected = await oracleRuns(ids);
      expect(expected.size).toBeGreaterThan(10);
      const runs = await allRuns();
      // Every run exactly once over the pages, newest last change first.
      expect(new Set(runs.map((r) => r.run)).size).toBe(runs.length);
      for (let i = 1; i < runs.length; i++) expect(runs[i - 1].to).toBeGreaterThanOrEqual(runs[i].to);
      expect(runs.map((r) => r.run).sort()).toEqual([...expected.keys()].sort());
      for (const run of runs) {
        const oracle = expected.get(run.run)!;
        expect(run.via).toBe(oracle.via);
        expect(run.app).toBe(oracle.app);
        expect(run.docs.map((d) => d.docId).sort()).toEqual([...oracle.docs.keys()].sort());
        for (const doc of run.docs) {
          const o = oracle.docs.get(doc.docId)!;
          expect({ run: run.run, doc: doc.docId, entries: doc.entries, tools: doc.tools.slice().sort(), from: doc.from, to: doc.to }).toEqual({
            run: run.run,
            doc: doc.docId,
            entries: o.entries,
            tools: [...o.tools].sort(),
            from: o.from,
            to: o.to,
          });
          // Untracked fields are part of the run index too.
          if (doc.tools.includes("deal_note")) expect(doc.fields).toContain("notes");
        }
      }
      expect(runs.some((r) => r.runId === null)).toBe(true); // single changes without a run id
      expect(runs.some((r) => r.docs.length > 1)).toBe(true);

      // SQL and JavaScript give the same runs; filters work on both.
      const byRun = (list: MindooAgentRun[]) => list.slice().sort((x, y) => (x.run < y.run ? -1 : 1));
      expect(byRun(await allRuns({}, false))).toEqual(byRun(runs));
      const crm = await allRuns({ app: "crm" });
      expect(crm.length).toBeGreaterThan(0);
      expect(crm.every((r) => r.app === "crm")).toBe(true);
      expect(byRun(await allRuns({ app: "crm" }, false))).toEqual(byRun(crm));
      const mid = T0 + Math.floor((clock.now() - T0) / 2);
      const recent = await allRuns({ range: [mid, clock.now()] });
      expect(recent.every((r) => r.to >= mid)).toBe(true);
      expect(byRun(await allRuns({ range: [mid, clock.now()] }, false))).toEqual(byRun(recent));
      const one = runs.find((r) => r.docs.length > 1)!.docs[0].docId;
      const forDoc = await allRuns({ docId: one });
      expect(forDoc.every((r) => r.docs.every((d) => d.docId === one))).toBe(true);

      // Values set by agents, and statistics by agent label: SQL = JavaScript.
      const range: [number, number] = [T0, clock.now()];
      const all = await db.queryHistory!({ time: { all: true } });
      const byAgent = await db.queryHistory!({ time: { all: true }, agent: true });
      const byUser = await db.queryHistory!({ time: { all: true }, agent: false });
      expect(byAgent.total + byUser.total).toBe(all.total);
      expect(byAgent.total).toBeGreaterThan(0);
      expect(byAgent.rows.every((r) => r.agent?.via)).toBe(true);
      expect(byUser.rows.every((r) => r.agent === undefined)).toBe(true);
      for (const request of [
        { time: { all: true } },
        { time: { all: true }, agent: true, limit: 7, offset: 3 },
        { time: { fromTo: [mid, clock.now()] }, agent: false, direction: "descending" },
        { time: { asOf: mid }, fields: ["stage"] },
        { time: { all: true }, docId: one },
      ] as const) {
        const sql = await db.queryHistory!(request as any);
        const js = await db.queryHistory!(request as any, { useSql: false });
        expect({ request, result: sql }).toEqual({ request, result: js });
      }
      for (const groupBy of ["_agent", "_app", "_tool", "_runId"] as const) {
        const sql = await db.changeStats!({ range, groupBy });
        const js = await db.changeStats!({ range, groupBy }, { useSql: false });
        expect({ groupBy, stats: sql.stats }).toEqual({ groupBy, stats: js.stats });
      }
      const agentStats = await db.changeStats!({ range, groupBy: "_agent" });
      expect(agentStats.stats.map((s) => s.key).sort()).toEqual(["agent", "user"]);

      // Purge (or a revoked key) removes the document from the run index at once.
      // (Read without an update: the next update would rebuild it from the
      // entries still in this store; a real purge removes those too.)
      const index = (db as any).getHistoryIndex();
      await index.removeDocuments([one]);
      const left = await agentRuns(index.querySource(), { limit: 1000 });
      expect(left.runs.length).toBeGreaterThan(0);
      expect(left.runs.some((r) => r.docs.some((d) => d.docId === one))).toBe(false);
    }, 180_000);
  }
});
