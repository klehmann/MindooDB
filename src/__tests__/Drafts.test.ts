/**
 * Drafts (docs/drafts.md): changes made in a draft stay in a local overlay
 * until they are committed or discarded; the live database, its sync and
 * its summary see nothing of them, while live changes show in the draft.
 *
 * The property tests check the two promises of the concept:
 * - the draft reads like the live database would after committing it
 *   (documents, queries, aggregates; in memory and in SQL);
 * - discarding leaves the live database exactly as it was.
 */
import { DatabaseSync } from "node:sqlite";

import { BaseMindooTenantFactory } from "../core/BaseMindooTenantFactory";
import { InMemoryContentAddressedStore } from "../core/appendonlystores/InMemoryContentAddressedStore";
import { InMemoryLocalCacheStore, type LocalCacheStore } from "../core/cache/LocalCacheStore";
import { CacheManager } from "../core/cache/CacheManager";
import { SqliteSummaryTable, type SummaryTable } from "../core/cache/SummaryTable";
import { SqliteFulltextTable, type FulltextTable } from "../core/cache/FulltextTable";
import {
  StoreKind,
  type ContentAddressedStoreFactory,
  type CreateStoreResult,
  type MindooDB,
  type MindooDraft,
  type MindooTenant,
  type OpenStoreOptions,
} from "../core/types";
import { NodeCryptoAdapter } from "../node/crypto/NodeCryptoAdapter";
import { createNodeSqliteExecutor } from "../node/appendonlystores/sqlite/NodeSqliteStore";
import { setSummarySqlMinEntries } from "../core/query/executeQuery";
import { DraftNotAllowedError } from "../core/drafts/DraftDatabaseContext";
import {
  ActivityIndex,
  MemoryActivityTable,
  createMindooDBActivitySource,
  createSummaryFieldReader,
  createSummaryRuleClassifier,
  summaryPrepare,
  type ActivityRules,
} from "../core/activity";
import { createViewLanguage } from "../core/expressions";
import type { MindooQuery } from "../core/query/types";
import { VirtualViewFactory } from "../core/indexing/virtualviews/VirtualViewFactory";
import { SelectedOnly } from "../core/indexing/virtualviews/types";

const v = createViewLanguage<Record<string, unknown>>();

/** Hands out the same stores for a database id every time (an app restart keeps them). */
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

function random(seed: number): () => number {
  let state = seed;
  return () => (state = (state * 1103515245 + 12345) % 2147483648) / 2147483648;
}

const STAGES = ["lead", "qualified", "proposal", "won", "lost"];
const OWNERS = ["anna", "ben", "cleo"];
const SUMMARY = { include: ["stage", "amount", "owner", "title"], indexes: [["stage"], ["amount"]] };

const QUERIES: MindooQuery[] = [
  {},
  { filter: v.eq(v.field("stage"), "won") },
  { filter: v.gt(v.field("amount"), 500), sortBy: [{ field: "amount", direction: "descending" }] },
  { sortBy: [{ field: "stage" }, { field: "amount" }], limit: 7 },
  { filter: v.eq(v.field("owner"), "ben"), sortBy: [{ field: "title" }], limit: 5, offset: 2 },
];

describe.each([
  { label: "summary rows in SQLite", sql: true },
  { label: "summary in memory", sql: false },
])("drafts ($label)", ({ sql }) => {
  const crypto = new NodeCryptoAdapter();
  let stores: PersistentInMemoryStoreFactory;
  let tenant: MindooTenant;
  let sqlite: DatabaseSync;

  beforeEach(async () => {
    stores = new PersistentInMemoryStoreFactory();
    const plain = new InMemoryLocalCacheStore();
    sqlite = new DatabaseSync(":memory:");
    const table = new SqliteSummaryTable(createNodeSqliteExecutor(sqlite), { collation: "root" });
    const fulltextTable = new SqliteFulltextTable(createNodeSqliteExecutor(sqlite));
    const cacheStore: LocalCacheStore & { getSummaryTable(): SummaryTable | null; getFulltextTable(): FulltextTable | null } = {
      get: (type, id) => plain.get(type, id),
      getMany: (type, ids) => plain.getMany(type, ids),
      put: (type, id, value) => plain.put(type, id, value),
      delete: (type, id) => plain.delete(type, id),
      list: (type) => plain.list(type),
      clear: () => plain.clear(),
      getSummaryTable: () => (sql ? table : null),
      getFulltextTable: () => (sql ? fulltextTable : null),
    };
    const factory = new BaseMindooTenantFactory(stores, crypto, undefined, cacheStore);
    const result = await factory.createTenant({
      tenantId: "draft-tenant",
      adminName: "CN=admin/O=draft",
      adminPassword: "adminpw",
      userName: "CN=anna/O=draft",
      userPassword: "userpw",
    });
    tenant = result.tenant;
    replaceCacheManager();
    setSummarySqlMinEntries(sql ? 0 : Number.POSITIVE_INFINITY);
  }, 30000);

  afterEach(async () => {
    setSummarySqlMinEntries(2000);
    await (tenant as any).disposeCacheManager?.();
  });

  function replaceCacheManager(): void {
    const t = tenant as any;
    const old = t.cacheManager as any;
    if (old.timer) {
      clearTimeout(old.timer);
      old.timer = null;
    }
    old.disposed = true;
    t.cacheManager = new CacheManager(old.getStore(), { flushIntervalMs: 3_600_000 });
  }

  /** As after an app restart: open databases and drafts are gone, stores and caches stay. */
  async function restart(): Promise<void> {
    await ((tenant as any).cacheManager as CacheManager).flush({ force: true });
    replaceCacheManager();
    const t = tenant as any;
    t.databaseCache.clear();
    t.draftOverlayStores.clear();
    t.draftInfos = null;
    t.draftObjects.clear();
  }

  async function openLive(dbId = "crm"): Promise<MindooDB> {
    const db = await tenant.openDB(dbId);
    db.getSummaryStore!(SUMMARY);
    db.setSummaryAutoUpdateEnabled!(false);
    return db;
  }

  async function seed(db: MindooDB, count: number, rnd: () => number): Promise<string[]> {
    const docs = await db.createDocuments(
      Array.from({ length: count }, (_, i) => ({
        initialValues: {
          title: `Deal ${i}`,
          stage: STAGES[Math.floor(rnd() * STAGES.length)],
          amount: Math.round(rnd() * 1000),
          owner: OWNERS[Math.floor(rnd() * OWNERS.length)],
        },
      })),
    );
    return docs.map((doc) => doc.getId());
  }

  /** A random edit: create, change a field or two, delete or undelete. */
  async function randomEdit(db: MindooDB, ids: string[], rnd: () => number): Promise<void> {
    const r = rnd();
    if (r < 0.15) {
      const doc = await db.createDocument({ initialValues: { title: `New ${ids.length}`, stage: "lead", amount: Math.round(rnd() * 1000), owner: "anna" } });
      ids.push(doc.getId());
      return;
    }
    const id = ids[Math.floor(rnd() * ids.length)];
    let doc;
    try {
      doc = await db.getDocument(id);
    } catch {
      if (rnd() < 0.5) await db.undeleteDocument(id).catch(() => undefined);
      return;
    }
    if (r < 0.25) {
      await db.deleteDocument(id);
      return;
    }
    await db.changeDoc(doc, (d) => {
      const data = d.getData();
      data.stage = STAGES[Math.floor(rnd() * STAGES.length)];
      if (rnd() < 0.5) data.amount = Math.round(rnd() * 1000);
      if (rnd() < 0.2) data.owner = OWNERS[Math.floor(rnd() * OWNERS.length)];
    });
  }

  /** Everything a reader sees of the database: documents, queries, aggregates. */
  async function snapshot(db: MindooDB): Promise<unknown> {
    const ids = [...(await db.getAllDocumentIds())].sort();
    const docs: Record<string, unknown> = {};
    for (const id of ids) {
      const data = (await db.getDocument(id)).getData() as Record<string, unknown>;
      docs[id] = { stage: data.stage, amount: data.amount, owner: data.owner, title: data.title };
    }
    const queries: Array<{ rows: string[]; total: number | undefined }> = [];
    for (const query of QUERIES) {
      const result = await db.query!(query);
      const rows = result.rows.map((row) => row.docId);
      if (!query.sortBy) rows.sort();
      queries.push({ rows, total: result.total });
    }
    const aggregate = await db.aggregate!({ groupBy: ["stage"], totals: { sum: { field: "amount", op: "sum" } } } as any);
    const groups = [...aggregate.groups].sort((a: any, b: any) => JSON.stringify(a.key).localeCompare(JSON.stringify(b.key)));
    return { ids, docs, queries, aggregate: { groups, total: aggregate.total } };
  }

  async function storeIds(db: MindooDB): Promise<string[]> {
    return [...(await db.getStore().getAllIds())].sort();
  }

  it("keeps draft writes out of the live database and shows live writes in the draft", async () => {
    const live = await openLive();
    const ids = await seed(live, 20, random(1));
    const draft = await tenant.startDraft!({ label: "agent run" });
    const inDraft = await draft.openDB("crm");
    expect(inDraft.getDraftId!()).toBe(draft.id);
    const before = await storeIds(live);

    const created = await inDraft.createDocument({ initialValues: { title: "Draft only", stage: "lead", amount: 1, owner: "anna" } });
    await inDraft.changeDoc(await inDraft.getDocument(ids[0]), (d) => {
      d.getData().stage = "won";
    });
    await inDraft.deleteDocument(ids[1]);

    // The live database has none of it.
    expect(await storeIds(live)).toEqual(before);
    await expect(live.getDocument(created.getId())).rejects.toThrow();
    expect((await live.getDocument(ids[1])).getId()).toBe(ids[1]);
    // The draft has all of it.
    expect((await inDraft.getDocument(ids[0])).getData().stage).toBe("won");
    await expect(inDraft.getDocument(ids[1])).rejects.toThrow();
    const wonInDraft = await inDraft.query!({ filter: v.eq(v.field("stage"), "won") });
    expect(wonInDraft.rows.map((row) => row.docId)).toContain(ids[0]);

    // A live change (as from sync) shows in the draft, also merged into a document the draft changed.
    await live.changeDoc(await live.getDocument(ids[0]), (d) => {
      d.getData().owner = "cleo";
    });
    await live.changeDoc(await live.getDocument(ids[2]), (d) => {
      d.getData().amount = 4242;
    });
    await inDraft.syncStoreChanges();
    const merged = (await inDraft.getDocument(ids[0])).getData();
    expect([merged.stage, merged.owner]).toEqual(["won", "cleo"]);
    expect((await inDraft.getDocument(ids[2])).getData().amount).toBe(4242);
    const big = await inDraft.query!({ filter: v.eq(v.field("amount"), 4242) });
    expect(big.rows.map((row) => row.docId)).toEqual([ids[2]]);
    // The live summary never saw the draft.
    const liveWon = await live.query!({ filter: v.eq(v.field("stage"), "won") });
    expect(liveWon.rows.map((row) => row.docId)).not.toContain(ids[0]);
    if (sql) {
      // The draft keeps rows only for what it changed (the created and the changed
      // document; the deleted one has none), and masks those three.
      const key = `%/draft/${draft.id}/summary`;
      const rows = sqlite.prepare("SELECT doc_id FROM summary_row WHERE summary_key LIKE ? ORDER BY doc_id").all(key) as Array<{ doc_id: string }>;
      const mask = sqlite.prepare("SELECT doc_id FROM summary_mask WHERE summary_key LIKE ? ORDER BY doc_id").all(key) as Array<{ doc_id: string }>;
      expect(rows.map((row) => row.doc_id)).toEqual([created.getId(), ids[0]].sort());
      expect(mask.map((row) => row.doc_id)).toEqual([created.getId(), ids[0], ids[1]].sort());
    }
  }, 30000);

  it("sends nothing of the draft with the live database's sync", async () => {
    const live = await openLive();
    const ids = await seed(live, 5, random(2));
    const draft = await tenant.startDraft!();
    const inDraft = await draft.openDB("crm");
    await inDraft.changeDoc(await inDraft.getDocument(ids[0]), (d) => {
      d.getData().stage = "won";
    });
    const remote = new InMemoryContentAddressedStore("crm", StoreKind.docs);
    await live.pushChangesTo(remote);
    const draftIds = await stores.stores.get((tenant as any).constructor.draftOverlayStoreId(draft.id, "crm"))!.docStore.getAllIds();
    expect(draftIds.length).toBeGreaterThan(0);
    const pushed = new Set(await remote.getAllIds());
    expect(draftIds.filter((id) => pushed.has(id))).toEqual([]);
    expect(pushed.size).toBe((await live.getStore().getAllIds()).length);
    await expect(inDraft.pushChangesTo(remote)).rejects.toBeInstanceOf(DraftNotAllowedError);
  }, 30000);

  it("reads like the live database after the commit (property test)", async () => {
    for (const seedValue of [11, 12, 13]) {
      const rnd = random(seedValue);
      const dbId = `crm${seedValue}`;
      const live = await openLive(dbId);
      const ids = await seed(live, 30, rnd);
      const draft = await tenant.startDraft!();
      const inDraft = await draft.openDB(dbId);
      const draftIds = [...ids];
      for (let step = 0; step < 40; step++) {
        if (rnd() < 0.25) {
          // Somebody else's change arrives in the live database meanwhile.
          await randomEdit(live, ids, rnd);
          await inDraft.syncStoreChanges();
        } else {
          await randomEdit(inDraft, draftIds, rnd);
        }
        if (step % 10 === 9) {
          // Queries in between keep the summaries incremental.
          await inDraft.query!({ filter: v.eq(v.field("stage"), "won") });
        }
      }
      await inDraft.syncStoreChanges();
      const expected = await snapshot(inDraft);
      const result = await draft.commit();
      expect(result.finished).toBe(true);
      expect(await tenant.getActiveDraft!()).toBeNull();
      expect(await snapshot(live)).toEqual(expected);
      for (const id of (await live.getAllDocumentIds())) {
        // Not created twice: every draft document id is the live one.
        expect(draftIds.concat(ids)).toContain(id);
      }
    }
  }, 120000);

  it("leaves the live database as it was when discarded (property test)", async () => {
    const rnd = random(21);
    const live = await openLive();
    const ids = await seed(live, 30, rnd);
    const liveBefore = await snapshot(live);
    const storeBefore = await storeIds(live);
    const draft = await tenant.startDraft!();
    const inDraft = await draft.openDB("crm");
    const draftIds = [...ids];
    for (let step = 0; step < 40; step++) await randomEdit(inDraft, draftIds, rnd);
    await inDraft.query!({});
    expect(await snapshot(inDraft)).not.toEqual(liveBefore);
    await draft.discard();
    expect(await tenant.getActiveDraft!()).toBeNull();
    expect(await storeIds(live)).toEqual(storeBefore);
    expect(await snapshot(live)).toEqual(liveBefore);
    // A new draft starts from the live state.
    const next = await tenant.startDraft!();
    expect(next.id).not.toBe(draft.id);
    expect(await snapshot(await next.openDB("crm"))).toEqual(liveBefore);
    if (sql) {
      // Nothing of the old draft is left in the summary table.
      const rows = sqlite.prepare("SELECT count(*) AS n FROM summary_row WHERE summary_key LIKE ?").get(`%/draft/${draft.id}/%`) as { n: number };
      const mask = sqlite.prepare("SELECT count(*) AS n FROM summary_mask WHERE summary_key LIKE ?").get(`%/draft/${draft.id}/%`) as { n: number };
      expect([rows.n, mask.n]).toEqual([0, 0]);
    }
  }, 60000);

  it("commits and discards single documents", async () => {
    const live = await openLive();
    const ids = await seed(live, 10, random(3));
    const draft = await tenant.startDraft!();
    const inDraft = await draft.openDB("crm");
    for (const [index, stage] of [[0, "won-in-draft"], [1, "lost-in-draft"], [2, "proposal-in-draft"]] as const) {
      await inDraft.changeDoc(await inDraft.getDocument(ids[index]), (d) => {
        d.getData().stage = stage;
      });
    }
    const created = await inDraft.createDocument({ initialValues: { title: "New", stage: "lead", amount: 5, owner: "ben" } });

    const changes = await draft.listChanges();
    expect(changes).toHaveLength(1);
    expect(changes[0].docs.map((doc) => [doc.docId, doc.kind])).toEqual([
      [ids[0], "changed"],
      [ids[1], "changed"],
      [ids[2], "changed"],
      [created.getId(), "created"],
    ]);
    expect(await draft.diff("crm", ids[0])).toMatchObject({ kind: "changed", fields: [{ field: "stage", kind: "changed", after: "won-in-draft" }] });

    const result = await draft.commit({ dbId: "crm", docIds: [ids[0]] });
    expect(result.finished).toBe(false);
    expect(result.databases[0].docIds).toEqual([ids[0]]);
    expect((await live.getDocument(ids[0])).getData().stage).toBe("won-in-draft");
    expect((await live.getDocument(ids[1])).getData().stage).not.toBe("lost-in-draft");

    await draft.discard({ dbId: "crm", docIds: [ids[1], created.getId()] });
    const liveStage = (await live.getDocument(ids[1])).getData().stage;
    expect((await inDraft.getDocument(ids[1])).getData().stage).toBe(liveStage);
    await expect(inDraft.getDocument(created.getId())).rejects.toThrow();
    const left = await draft.listChanges("crm");
    expect(left[0].docs.map((doc) => doc.docId)).toEqual([ids[2]]);
    // Queries in the draft follow: ids[0] is live now, ids[1] back to live, ids[2] still the draft's.
    const proposal = await inDraft.query!({ filter: v.eq(v.field("stage"), "proposal-in-draft") });
    expect(proposal.rows.map((row) => row.docId)).toEqual([ids[2]]);
    const won = await inDraft.query!({ filter: v.eq(v.field("stage"), "won-in-draft") });
    expect(won.rows.map((row) => row.docId)).toEqual([ids[0]]);
    const lost = await inDraft.query!({ filter: v.eq(v.field("stage"), "lost-in-draft") });
    expect(lost.rows).toEqual([]);
    const all = await inDraft.query!({});
    expect(new Set(all.rows.map((row) => row.docId)).size).toBe(all.rows.length);
    expect(all.rows.map((row) => row.docId).sort()).toEqual([...ids].sort());

    const finished = await draft.commit();
    expect(finished.finished).toBe(true);
    expect((await live.getDocument(ids[2])).getData().stage).toBe("proposal-in-draft");
  }, 30000);

  it("keeps the draft over a restart", async () => {
    const live = await openLive();
    const ids = await seed(live, 8, random(4));
    const draft = await tenant.startDraft!({ label: "review later" });
    const inDraft = await draft.openDB("crm");
    await inDraft.changeDoc(await inDraft.getDocument(ids[3]), (d) => {
      d.getData().stage = "won";
    });
    await inDraft.query!({});
    const expected = await snapshot(inDraft);

    await restart();
    const again = await tenant.getActiveDraft!();
    expect(again?.id).toBe(draft.id);
    expect(again?.getInfo()).toMatchObject({ label: "review later", databases: ["crm"] });
    // Starting again returns the same draft (one per tenant and device).
    expect((await tenant.startDraft!()).id).toBe(draft.id);
    await openLive();
    const reopened = await again!.openDB("crm");
    expect(await snapshot(reopened)).toEqual(expected);
  }, 30000);

  it.each([
    { how: "discard", open: "nothing" },
    { how: "commit", open: "nothing" },
    { how: "discard", open: "database" },
    { how: "commit", open: "indexes" },
  ] as const)("drops a document from the draft's indexes after a restart ($how, $open opened before)", async ({ how, open }) => {
    const live = await openLive();
    await live.setFulltextSetup!({ enabled: true });
    const ids = await seed(live, 8, random(4));
    const draft = await tenant.startDraft!();
    const inDraft = await draft.openDB("crm");
    for (const index of [1, 2]) {
      await inDraft.changeDoc(await inDraft.getDocument(ids[index]), (d) => {
        const data = d.getData();
        data.stage = "in-draft";
        data.title = "Zebra";
      });
    }
    await inDraft.deleteDocument(ids[3]);
    const rows = async (db: MindooDB, query: MindooQuery) => (await db.query!(query)).rows.map((row) => ids.indexOf(row.docId)).filter((i) => i >= 0).sort();
    const stage = (value: string): MindooQuery => ({ filter: v.eq(v.field("stage"), value) });
    const text = (query: string) => ({ text: { query } }) as MindooQuery;
    const hits = async (db: MindooDB, query: string) => (await db.searchText!(query)).hits.map((hit) => ids.indexOf(hit.docId)).sort();
    expect(await rows(inDraft, stage("in-draft"))).toEqual([1, 2]);
    expect(await rows(inDraft, text("zebra"))).toEqual([1, 2]);

    await restart();
    const again = (await tenant.getActiveDraft!())!;
    const liveAgain = await openLive();
    if (open !== "nothing") {
      const opened = await again.openDB("crm");
      if (open === "indexes") {
        // Created, but nothing read from the cache yet.
        opened.getSummaryStore!();
        opened.getFullTextIndex!();
      }
    }
    const part = { dbId: "crm", docIds: [ids[1], ids[3]] };
    if (how === "commit") await again.commit(part);
    else await again.discard(part);
    await liveAgain.changeDoc(await liveAgain.getDocument(ids[1]), (d) => {
      const data = d.getData();
      data.stage = "live-now";
      data.title = "Giraffe";
    });

    const db = await again.openDB("crm");
    await db.syncStoreChanges();
    const left = how === "commit" ? [0, 1, 2, 4, 5, 6, 7] : [0, 1, 2, 3, 4, 5, 6, 7];
    expect(await rows(db, {})).toEqual(left);
    expect(await rows(db, stage("in-draft"))).toEqual([2]);
    expect(await rows(db, stage("live-now"))).toEqual([1]);
    expect(await rows(db, text("zebra"))).toEqual([2]);
    expect(await rows(db, text("giraffe"))).toEqual([1]);
    expect(await hits(db, "zebra")).toEqual([2]);
    expect(await hits(db, "giraffe")).toEqual([1]);
    expect(await hits(db, "deal")).toEqual(left.filter((i) => i !== 1 && i !== 2));
  }, 30000);

  it("leaves no index tables, rows or masks of ended drafts", async () => {
    if (!sql) return;
    const live = await openLive();
    await live.setFulltextSetup!({ enabled: true });
    const ids = await seed(live, 4, random(5));
    await live.query!({});
    await live.searchText!("deal");
    const count = (query: string) => Number((sqlite.prepare(query).get() as { n: number }).n);
    const tables = () => count("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE 'fts_%'");
    const before = tables();
    for (const how of ["commit", "discard"] as const) {
      const draft = await tenant.createDraft!();
      const db = await draft.openDB("crm");
      await db.changeDoc(await db.getDocument(ids[0]), (d) => {
        d.getData().title = `Deal ${how}`;
      });
      await db.query!({});
      await db.query!({ text: { query: "deal" } } as MindooQuery);
      expect(tables()).toBeGreaterThan(before);
      await draft[how]();
      expect(tables()).toBe(before);
    }
    expect(count("SELECT count(*) AS n FROM summary_mask")).toBe(0);
    expect(count("SELECT count(*) AS n FROM fts_mask")).toBe(0);
    expect(count("SELECT count(DISTINCT summary_key) AS n FROM summary_row")).toBe(1);
    expect((await live.searchText!("deal")).hits).toHaveLength(4);
  }, 30000);

  it("changes many documents in a draft and leaves the live database alone until commit", async () => {
    const live = await openLive();
    const ids = await seed(live, 12, random(4));
    const before = await snapshot(live);
    const draft = await tenant.createDraft!({ label: "bulk" });
    const inDraft = await draft.openDB("crm");
    expect((await inDraft.changeDocs(ids, (d, n) => { d.getData().stage = `bulk-${n}`; }, { batchSize: 5 })).changed).toEqual(ids);
    expect((await inDraft.getDocument(ids[7])).getData().stage).toBe("bulk-7");
    expect((await inDraft.query!({ filter: v.eq(v.field("stage"), "bulk-3") })).rows).toHaveLength(1);
    expect(await snapshot(live)).toEqual(before);
    expect((await draft.commit()).finished).toBe(true);
    for (const [n, id] of ids.entries()) expect((await live.getDocument(id)).getData().stage).toBe(`bulk-${n}`);
  }, 30000);

  it("undeletes many documents in a draft and leaves the live database alone until commit", async () => {
    const live = await openLive();
    const ids = await seed(live, 12, random(5));
    await live.deleteDocuments(ids);
    const draft = await tenant.createDraft!({ label: "bulk undelete" });
    const inDraft = await draft.openDB("crm");
    expect((await inDraft.undeleteDocuments(ids, { batchSize: 5 })).changed).toEqual(ids);
    expect(await inDraft.getAllDocumentIds()).toEqual(expect.arrayContaining(ids));
    expect((await live.getAllDocumentIds()).filter((id) => ids.includes(id))).toEqual([]);
    expect((await draft.commit()).finished).toBe(true);
    expect(await live.getAllDocumentIds()).toEqual(expect.arrayContaining(ids));
  }, 30000);

  it("keeps parallel drafts apart and commits them one after the other", async () => {
    const live = await openLive();
    const ids = await seed(live, 6, random(9));
    const a = await tenant.createDraft!({ label: "agent A" });
    const b = await tenant.createDraft!({ label: "agent B" });
    expect(a.id).not.toBe(b.id);
    const inA = await a.openDB("crm");
    const inB = await b.openDB("crm");
    // Both change the same document (different fields) and one of their own.
    await inA.changeDoc(await inA.getDocument(ids[0]), (d) => {
      d.getData().stage = "won-in-a";
    });
    await inB.changeDoc(await inB.getDocument(ids[0]), (d) => {
      d.getData().owner = "owner-from-b";
    });
    await inB.changeDoc(await inB.getDocument(ids[1]), (d) => {
      d.getData().stage = "lost-in-b";
    });
    const onlyA = await inA.createDocument({ initialValues: { title: "Only A", stage: "lead", amount: 1, owner: "anna" } });

    // Neither sees the other's changes, the live database sees none.
    expect((await inA.getDocument(ids[0])).getData().owner).not.toBe("owner-from-b");
    expect((await inB.getDocument(ids[0])).getData().stage).not.toBe("won-in-a");
    await expect(inB.getDocument(onlyA.getId())).rejects.toThrow();
    expect((await inA.query!({ filter: v.eq(v.field("stage"), "lost-in-b") })).rows).toEqual([]);
    expect((await inB.query!({ filter: v.eq(v.field("stage"), "won-in-a") })).rows).toEqual([]);
    expect((await live.getDocument(ids[0])).getData().stage).not.toBe("won-in-a");
    expect((await tenant.listDrafts!()).map((info) => info.label)).toEqual(["agent A", "agent B"]);

    // Commit A: the live database and draft B get A's changes.
    expect((await a.commit()).finished).toBe(true);
    expect(await tenant.openDraft!(a.id)).toBeNull();
    await inB.syncStoreChanges();
    const merged = (await inB.getDocument(ids[0])).getData();
    expect([merged.stage, merged.owner]).toEqual(["won-in-a", "owner-from-b"]);
    expect((await inB.getDocument(onlyA.getId())).getData().title).toBe("Only A");
    expect((await inB.query!({ filter: v.eq(v.field("stage"), "won-in-a") })).rows.map((row) => row.docId)).toEqual([ids[0]]);

    // Commit B on top: both drafts' changes are live.
    expect((await b.commit()).finished).toBe(true);
    const final = (await live.getDocument(ids[0])).getData();
    expect([final.stage, final.owner]).toEqual(["won-in-a", "owner-from-b"]);
    expect((await live.getDocument(ids[1])).getData().stage).toBe("lost-in-b");
    expect(await tenant.listDrafts!()).toEqual([]);
  }, 30000);

  it("shares the draft list with other objects of the same tenant", async () => {
    const live = await openLive();
    const ids = await seed(live, 2, random(5));
    const a = await tenant.createDraft!({ label: "app's draft" });
    const t = tenant as any;
    // What another object of this tenant still holds in memory: only draft A.
    const stale = [...(await tenant.listDrafts!())];
    const b = await tenant.createDraft!({ label: "made by the other object" });
    t.draftInfos = stale;
    t.draftObjects.delete(b.id);

    // The draft another object made opens (a write never lands live) ...
    const again = await tenant.openDraft!(b.id);
    expect(again?.id).toBe(b.id);
    const inB = await again!.openDB("crm");
    await inB.changeDoc(await inB.getDocument(ids[0]), (d) => {
      d.getData().stage = "only-in-b";
    });
    expect((await live.getDocument(ids[0])).getData().stage).not.toBe("only-in-b");
    // ... and saving the list keeps it.
    t.draftInfos = stale;
    const c = await tenant.createDraft!({ label: "third" });
    expect((await tenant.listDrafts!()).map((info) => info.id)).toEqual([a.id, b.id, c.id]);

    // A draft object made before another object opened a database in it lists that database's changes.
    const listing = await tenant.openDraft!(c.id);
    expect(listing?.getInfo().databases).toEqual([]);
    const other = new (listing!.constructor as any)(t.draftHost(), { ...listing!.getInfo() });
    const inC = await other.openDB("crm");
    await inC.changeDoc(await inC.getDocument(ids[1]), (d: any) => {
      d.getData().stage = "only-in-c";
    });
    const again2 = await tenant.openDraft!(c.id);
    expect(again2).toBe(listing);
    expect(again2!.getInfo().databases).toEqual(["crm"]);
    expect((await again2!.listChanges()).map((db) => db.docs.map((doc) => doc.docId))).toEqual([[ids[1]]]);
  }, 30000);

  it("purges a document from every draft and keeps several drafts over a restart", async () => {
    const live = await openLive();
    const ids = await seed(live, 4, random(10));
    const drafts = [await tenant.createDraft!({ label: "one" }), await tenant.createDraft!({ label: "two" })];
    for (const draft of drafts) {
      const db = await draft.openDB("crm");
      await db.changeDoc(await db.getDocument(ids[0]), (d) => {
        d.getData().stage = `stage-${draft.getInfo().label}`;
      });
      await db.changeDoc(await db.getDocument(ids[1]), (d) => {
        d.getData().stage = `kept-${draft.getInfo().label}`;
      });
    }
    await live.purgeDocumentHistory(ids[0]);
    for (const draft of drafts) {
      await expect((await draft.openDB("crm")).getDocument(ids[0])).rejects.toThrow();
    }
    await restart();
    const listed = await tenant.listDrafts!();
    expect(listed.map((info) => [info.id, info.label, info.databases])).toEqual(
      drafts.map((draft) => [draft.id, draft.getInfo().label, ["crm"]]),
    );
    await openLive();
    for (const draft of drafts) {
      const reopened = await tenant.openDraft!(draft.id);
      const db = await reopened!.openDB("crm");
      expect((await db.getDocument(ids[1])).getData().stage).toBe(`kept-${draft.getInfo().label}`);
      await expect(db.getDocument(ids[0])).rejects.toThrow();
    }
    // startDraft and getActiveDraft give the newest one.
    expect((await tenant.getActiveDraft!())?.id).toBe(drafts[1].id);
    await (await tenant.openDraft!(drafts[0].id))!.discard();
    expect((await tenant.listDrafts!()).map((info) => info.id)).toEqual([drafts[1].id]);
  }, 30000);

  it("refuses what would reach beyond the draft", async () => {
    const live = await openLive();
    const ids = await seed(live, 2, random(5));
    const draft = await tenant.startDraft!();
    const inDraft = await draft.openDB("crm");
    await expect(draft.openDB("directory")).rejects.toBeInstanceOf(DraftNotAllowedError);
    await expect(inDraft.setSummarySetup!({ include: ["stage"] })).rejects.toBeInstanceOf(DraftNotAllowedError);
    await expect(inDraft.createDocument({ id: "dbsetup" })).rejects.toBeInstanceOf(DraftNotAllowedError);
    await expect(inDraft.addRecipients(await inDraft.getDocument(ids[0]), [])).rejects.toBeInstanceOf(DraftNotAllowedError);
    await expect(inDraft.purgeDocumentHistory(ids[0])).rejects.toBeInstanceOf(DraftNotAllowedError);
    await expect(inDraft.copyDocumentTo(ids[0], live)).rejects.toBeInstanceOf(DraftNotAllowedError);
    // History is the live database's.
    expect((await inDraft.getHistoryIndexStatus!()).state).toBe("disabled");
  }, 30000);

  it("searches the draft's text: live documents plus the draft's changes", async () => {
    const live = await openLive();
    await live.setFulltextSetup!({ enabled: true });
    const ids = await seed(live, 20, random(8));
    const titleOf = async (db: MindooDB, id: string) => String((await db.getDocument(id)).getData().title);
    const draft = await tenant.startDraft!();
    const inDraft = await draft.openDB("crm");
    await inDraft.changeDoc(await inDraft.getDocument(ids[0]), (d) => {
      d.getData().title = "Zebra crossing";
    });
    const created = await inDraft.createDocument({ initialValues: { title: "Zebra stripes", stage: "lead", amount: 1, owner: "anna" } });
    const gone = ids[1];
    const goneWord = (await titleOf(live, gone)).split(" ")[1];
    await inDraft.deleteDocument(gone);

    const hits = async (db: MindooDB, text: string) => (await db.searchText!(text)).hits.map((hit) => hit.docId).sort();
    expect(await hits(inDraft, "zebra")).toEqual([created.getId(), ids[0]].sort());
    expect(await hits(live, "zebra")).toEqual([]);
    // The old title of the changed document and the deleted one are gone from the draft only.
    expect(await hits(inDraft, goneWord)).not.toContain(gone);
    expect(await hits(live, goneWord)).toContain(gone);
    expect(await hits(inDraft, "Deal")).not.toContain(ids[0]);
    expect(await hits(live, "Deal")).toContain(ids[0]);
    // A query with a text clause (SQL: FTS5 joined with the summary rows).
    const zebraLeads = await inDraft.query!({ text: { query: "zebra" }, filter: v.eq(v.field("stage"), "lead") } as MindooQuery);
    expect(zebraLeads.rows.map((row) => row.docId)).toContain(created.getId());
    // A live change to a document the draft did not touch is found in the draft too.
    await live.changeDoc(await live.getDocument(ids[2]), (d) => {
      d.getData().title = "Zebra from sync";
    });
    await inDraft.syncStoreChanges();
    expect(await hits(inDraft, "zebra")).toEqual([created.getId(), ids[0], ids[2]].sort());
    const limited = await inDraft.searchText!("zebra", { limit: 2 });
    expect(limited.hits).toHaveLength(2);

    // After the commit the live index answers like the draft did.
    const expected = await hits(inDraft, "zebra");
    await draft.commit();
    expect(await hits(live, "zebra")).toEqual(expected);
    expect(await hits(live, goneWord)).not.toContain(gone);
  }, 30000);

  it("lists the draft's changes as an activity feed with the app's rules", async () => {
    const live = await openLive();
    const ids = (
      await live.createDocuments(
        Array.from({ length: 6 }, (_, i) => ({ initialValues: { type: "deal", title: `Deal ${i}`, stage: "lead", amount: 10 * i, owner: "anna" } })),
      )
    ).map((doc) => doc.getId());
    const draft = await tenant.startDraft!();
    const inDraft = await draft.openDB("crm");
    for (const id of ids.slice(0, 2)) {
      await inDraft.changeDoc(await inDraft.getDocument(id), (d) => {
        d.getData().stage = "won";
      });
    }
    const created = await inDraft.createDocument({ initialValues: { type: "deal", title: "Draft deal", stage: "lead", amount: 1, owner: "ben" } });
    const rules: ActivityRules = {
      subjects: [{ id: "deal", match: { type: "deal" }, fields: ["title", "stage"], events: [{ id: "won", when: { field: "stage", to: "won" }, highlight: true }] }],
    };
    const table = new MemoryActivityTable();
    const feed = new ActivityIndex({
      feedKey: `draft-tenant/crm/draft/${draft.id}`,
      source: createMindooDBActivitySource(inDraft),
      table,
      classifier: createSummaryRuleClassifier(rules, createSummaryFieldReader(inDraft), { prepare: summaryPrepare(inDraft) }),
    });
    await feed.update();
    const page = await table.query({ feedKeys: [`draft-tenant/crm/draft/${draft.id}`] });
    const subjects = new Set(page.events.map((event) => event.subjectDocId));
    // Only what the draft changed, none of the live documents' history.
    expect([...subjects].sort()).toEqual([created.getId(), ids[0], ids[1]].sort());
    const won = page.events.filter((event) => event.verb === "won");
    expect(won.map((event) => event.subjectDocId).sort()).toEqual([ids[0], ids[1]].sort());
    expect(won.every((event) => event.highlight && event.fields?.stage === "won")).toBe(true);
    const create = page.events.find((event) => event.subjectDocId === created.getId());
    expect(create?.verb).toBe("create");
  }, 30000);

  it("drops a document purged in the live database from the draft too", async () => {
    const live = await openLive();
    const ids = await seed(live, 4, random(7));
    const draft = await tenant.startDraft!();
    const inDraft = await draft.openDB("crm");
    await inDraft.changeDoc(await inDraft.getDocument(ids[0]), (d) => {
      d.getData().stage = "won-in-draft";
    });
    expect((await inDraft.query!({ filter: v.eq(v.field("stage"), "won-in-draft") })).rows).toHaveLength(1);
    await live.purgeDocumentHistory(ids[0]);
    await expect(inDraft.getDocument(ids[0])).rejects.toThrow();
    expect((await inDraft.query!({ filter: v.eq(v.field("stage"), "won-in-draft") })).rows).toEqual([]);
    expect((await inDraft.query!({})).rows.map((row) => row.docId).sort()).toEqual(ids.slice(1).sort());
    const overlayIds = await stores.stores.get((tenant as any).constructor.draftOverlayStoreId(draft.id, "crm"))!.docStore.getAllIds();
    expect(overlayIds).toEqual([]);
  }, 30000);

  it("keeps a summary view of the draft up to date", async () => {
    const live = await openLive();
    const ids = await seed(live, 12, random(6));
    const draft: MindooDraft = await tenant.startDraft!();
    const inDraft = await draft.openDB("crm");
    const view = await inDraft.queryView!({ filter: v.eq(v.field("stage"), "won"), columns: [{ name: "title", expression: v.field("title") }] } as any);
    const docIdsOf = async () => {
      await view.update();
      const out: string[] = [];
      const nav = VirtualViewFactory.createNavigator(view.getView()).build().expandAll();
      for await (const entry of nav.entriesForward(SelectedOnly.NO)) {
        if (entry.isDocument()) out.push(entry.docId);
      }
      return out.sort();
    };
    const wonLive = (await live.query!({ filter: v.eq(v.field("stage"), "won") })).rows.map((row) => row.docId).sort();
    expect(await docIdsOf()).toEqual(wonLive);
    const target = ids.find((id) => !wonLive.includes(id))!;
    await inDraft.changeDoc(await inDraft.getDocument(target), (d) => {
      d.getData().stage = "won";
    });
    expect(await docIdsOf()).toEqual([...wonLive, target].sort());
    const removed = wonLive[0];
    if (removed) {
      await inDraft.deleteDocument(removed);
      expect(await docIdsOf()).toEqual([...wonLive.slice(1), target].sort());
    }
    await draft.discard({ dbId: "crm", docIds: [target] });
    expect(await docIdsOf()).toEqual(wonLive.filter((id) => id !== removed).sort());
    view.dispose();
  }, 30000);
});
