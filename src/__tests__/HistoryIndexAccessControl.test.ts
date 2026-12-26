/**
 * The history index in a database with access control (docs/history-index.md,
 * "Access control"): it only knows entries the access rules accept, so for
 * every point in time it answers like a time-travel instance, and it follows
 * changes of the rules, grants, groups and receipts.
 */
import { BaseMindooTenantFactory } from "../core/BaseMindooTenantFactory";
import { InMemoryContentAddressedStoreFactory } from "../appendonlystores/InMemoryContentAddressedStoreFactory";
import type { InMemoryContentAddressedStore } from "../core/appendonlystores/InMemoryContentAddressedStore";
import { PUBLIC_INFOS_KEY_ID, type MindooDB, type StoreEntryMetadata } from "../core/types";
import { KeyBag } from "../core/keys/KeyBag";
import { NodeCryptoAdapter } from "../node/crypto/NodeCryptoAdapter";
import { stampEntryReceipt, type WitnessSigner } from "../core/crypto/WitnessReceipt";
import { setHistoryBatchEntriesForTesting } from "../core/history/HistoryIndex";
import type { HistoryTable } from "../core/history/HistoryTable";
import type { HistoryDocument } from "../core/history/types";
import type { TimeBasis } from "../core/query/types";
import { installManualSemanticClock, type ManualSemanticClock } from "./_helpers/manualSemanticClock";
import { createTestWitness } from "./_helpers/witnessingStore";

const T0 = Date.UTC(2026, 0, 1);
const MIN = 60_000;
const FIELDS = ["stage", "amount", "editors"];

function random(seed: number): () => number {
  let state = seed;
  return () => (state = (state * 1103515245 + 12345) % 2147483648) / 2147483648;
}

interface Person {
  name: string;
  id: any;
  password: string;
  /** Write options of this person, without the client-side check (a tampered client). */
  as: any;
}

interface Setup {
  tenant: any;
  dir: any;
  db: MindooDB;
  admin: [any, string];
  anna: Person;
  ben: Person;
  bot: Person;
  /** Registers a person who is not granted yet. */
  grant(person: Person, at?: number | null): Promise<void>;
  /** A directory change, witnessed at `at` (default now; `null`: not yet). */
  directory(change: () => Promise<unknown>, at?: number | null): Promise<void>;
  /** Gives entries of `deals` a receipt. */
  witness(at?: number, which?: (meta: StoreEntryMetadata) => boolean): Promise<void>;
}

const opened: any[] = [];

async function setup(clock: ManualSemanticClock, options: { timeBasis: TimeBasis; grantBot?: boolean }): Promise<Setup> {
  const crypto = new NodeCryptoAdapter();
  const factory = new BaseMindooTenantFactory(new InMemoryContentAddressedStoreFactory(), crypto);
  const admin = await factory.createUserId("CN=admin/O=acl", "adminpass");
  const person = async (name: string): Promise<Person> => {
    const password = `${name}pass`;
    const id = await factory.createUserId(`CN=${name}/O=acl`, password);
    return {
      name: `CN=${name}/O=acl`,
      id,
      password,
      as: { signingKeyPair: id.userSigningKeyPair, signingKeyPassword: password, bypassAccessControlPrecheck: true },
    };
  };
  const [anna, ben, bot] = [await person("anna"), await person("ben"), await person("bot")];
  const keyBag = new KeyBag(anna.id.userEncryptionKeyPair.privateKey, anna.password, crypto);
  await keyBag.createDocKey("acl", PUBLIC_INFOS_KEY_ID);
  await keyBag.createTenantKey("acl");
  const tenant: any = await factory.openTenant("acl", admin.userSigningKeyPair.publicKey, admin.userEncryptionKeyPair.publicKey, anna.id, anna.password, keyBag);
  opened.push(tenant);
  const dir: any = await tenant.openDirectory();
  const witness: WitnessSigner = await createTestWitness();
  const adminKey: [any, string] = [admin.userSigningKeyPair.privateKey, "adminpass"];

  const stamp = async (db: MindooDB, at: number, which: (meta: StoreEntryMetadata) => boolean = () => true): Promise<void> => {
    const store = db.getStore() as InMemoryContentAddressedStore;
    const metas = (await store.scanEntriesSince!(null, 100_000)).entries.filter((meta) => meta.receivedAt === undefined && which(meta));
    const receipts: StoreEntryMetadata[] = [];
    for (const meta of metas) receipts.push({ ...meta, ...(await stampEntryReceipt(meta as any, { dbid: store.getId(), receivedAt: at }, witness)) });
    await store.applyWitnessReceipts(receipts);
    await db.syncStoreChanges();
  };
  const directoryDB: MindooDB = await tenant.openDB("directory");
  const directory = async (change: () => Promise<unknown>, at: number | null = clock.now()): Promise<void> => {
    await change();
    if (at !== null) await stamp(directoryDB, at);
  };
  const grant = (who: Person, at?: number | null) => directory(() => dir.registerUser(factory.toPublicUserId(who.id), ...adminKey), at);

  await directory(() => dir.addTrustedWitness({ witnessPublicKey: witness.publicKeyPem }, ...adminKey));
  await grant(anna);
  await grant(ben);
  if (options.grantBot !== false) await grant(bot);
  await directory(() => dir.setDefaultAccessPolicy({}, ...adminKey));
  clock.advance(MIN);
  const db: MindooDB = await tenant.openDB("deals");
  db.setSummaryAutoUpdateEnabled!(false);
  await db.setHistorySetup!({ enabled: true, fields: FIELDS, timeBasis: options.timeBasis, coalesceSeconds: 0 });
  // The setup document follows the write rules too: witnessed, it stays valid when they change.
  await stamp(db, clock.now());
  clock.advance(MIN);
  return {
    tenant, dir, db, admin: adminKey, anna, ben, bot, grant, directory,
    witness: (at = clock.now(), which) => stamp(db, at, which),
  };
}

async function indexDocs(db: MindooDB): Promise<HistoryDocument[]> {
  const { host } = (db as any).getHistoryIndex();
  return (host.getTable() as HistoryTable).readDocuments(host.historyKey, null, 1_000_000);
}

/** Field values per document at `t`, from the index. */
function stateFromIndex(docs: HistoryDocument[], t: number): Record<string, unknown[]> {
  const out: Record<string, unknown[]> = {};
  for (const doc of docs) {
    const version = doc.versions.find((v) => v.from < t && (v.to === null || v.to >= t));
    if (version) out[doc.docId] = version.values.map((value) => value ?? null);
  }
  return out;
}

/** Field values per document at `t`, from the documents of a time-travel instance. */
async function stateFromTimeTravel(s: Setup, t: number, timeBasis: TimeBasis, ids: string[]): Promise<Record<string, unknown[]>> {
  const snapshot: MindooDB = await s.tenant.openDB("deals", { timeTravelDate: t, timeBasis });
  const out: Record<string, unknown[]> = {};
  for (const id of ids) {
    try {
      const data: any = (await snapshot.getDocument(id)).getData();
      out[id] = FIELDS.map((field) => data[field] ?? null);
    } catch {
      // not there at t
    }
  }
  await s.tenant.closeDB("deals", { timeTravelDate: t, timeBasis });
  return out;
}

/** Changes fields as `person` (applyDocumentUpdate always signs as the current user). */
async function update(db: MindooDB, doc: any, fields: Record<string, unknown>, as: any): Promise<void> {
  await db.changeDoc(
    doc,
    (d) => {
      Object.assign(d.getData(), fields);
    },
    as,
  );
}

/** Drops the index and builds it again. */
async function rebuilt(db: MindooDB): Promise<HistoryDocument[]> {
  await (db as any).getHistoryIndex().clear();
  await db.updateHistoryIndex!();
  return indexDocs(db);
}

const stages = (doc: HistoryDocument | undefined) => doc?.versions.map((v) => v.values[0]) ?? [];
const plain = (docs: HistoryDocument[]) => JSON.parse(JSON.stringify([...docs].sort((a, b) => (a.docId < b.docId ? -1 : 1))));

describe("history index with access control", () => {
  let clock: ManualSemanticClock;
  beforeEach(() => {
    clock = installManualSemanticClock(T0);
  });
  afterEach(async () => {
    clock.restore();
    jest.restoreAllMocks();
    for (const tenant of opened.splice(0)) await tenant.disposeCacheManager?.();
  });

  const denyChangesOf = (s: Setup, person: Person, type = "doc_change", ruleId = `no-${type}`) =>
    s.directory(() =>
      s.dir.createAccessRule({ ruleId, type, dbid: "deals", action: "deny", usernames: [person.name] }, ...s.admin),
    );

  // With a content rule every entry is judged from its contents; without one
  // the index judges by metadata and leaves the rest to the workers.
  for (const [timeBasis, rules] of [["trusted", "content"], ["author", "content"], ["trusted", "identity"], ["author", "identity"]] as const) {
    it(`answers like a time-travel instance at random points in time (${timeBasis} clock, ${rules} rules)`, async () => {
      const s = await setup(clock, { timeBasis });
      const rnd = random((timeBasis === "author" ? 5 : 17) + (rules === "content" ? 0 : 100));
      const people = [s.anna, s.ben, s.bot];
      const ids: string[] = [];
      const times: number[] = [];
      // Only editors may change a deal once its amount is set; the bot may not delete.
      if (rules === "content") {
        await s.directory(() => s.dir.setDatabaseAccessPolicy("deals", { denyDocChange: true }, ...s.admin));
        await s.directory(() =>
          s.dir.createAccessRule(
            {
              ruleId: "editors", type: "doc_change", dbid: "deals", action: "allow", users_hashes: ["$everyone"],
              withfields: [{ key: "editors", op: "contains", value: "${user.username}", when: "before" }],
            },
            ...s.admin,
          ),
        );
      }
      await denyChangesOf(s, s.bot, "doc_delete");

      for (let step = 0; step < 110; step++) {
        clock.advance(Math.floor(rnd() * 20 * MIN) + 1);
        times.push(clock.now());
        const who = people[Math.floor(rnd() * 3)];
        const r = rnd();
        // Now and then a device with a clock that is behind.
        const now = clock.now();
        const behind = rnd() < 0.15;
        if (behind) clock.set(now - Math.floor(rnd() * 60 * MIN));
        try {
          if (ids.length < 4 || r < 0.12) {
            const editors = people.filter(() => rnd() < 0.6).map((p) => p.name);
            ids.push((await s.db.createDocument({ ...who.as, initialValues: { stage: "lead", amount: step, editors } })).getId());
          } else {
            const id = ids[Math.floor(rnd() * ids.length)];
            const doc = await s.db.getDocument(id);
            if (r < 0.2) await s.db.deleteDocument(id, who.as);
            else if (r < 0.65) await update(s.db, doc, { stage: `s${step}` }, who.as);
            else if (r < 0.85) await update(s.db, doc, { amount: step }, who.as);
            else await update(s.db, doc, { editors: people.filter(() => rnd() < 0.6).map((p) => p.name) }, who.as);
          }
        } catch {
          // deleted or not visible
        }
        clock.set(now);
        // The server gets the entries in another order than they were written.
        if (rnd() < 0.7) await s.witness(clock.now() + Math.floor(rnd() * MIN), () => rnd() < 0.6);
        if (step === 50) await denyChangesOf(s, s.ben, "doc_create");
        if (step === 30 && rules === "identity") await denyChangesOf(s, s.bot);
        if (step === 80) await s.directory(() => s.dir.createAccessRule({ ruleId: "editors", type: "doc_change", dbid: "deals", action: "allow", users_hashes: ["$everyone"] }, ...s.admin));
        if (step % 20 === 0) await s.db.updateHistoryIndex!();
      }
      clock.advance(5 * MIN);
      if (timeBasis === "trusted") await s.witness();
      const status = await s.db.updateHistoryIndex!();
      expect(status).toMatchObject({ state: "ready", undecidedDocs: 0 });
      const docs = await indexDocs(s.db);

      let nonEmpty = 0;
      const cutoffs = [T0 - 1, times[3] + 1, times[50], times[81] + 1, times[109] + 1, clock.now()];
      for (let i = 0; i < 14; i++) cutoffs.push(T0 + Math.floor(rnd() * (clock.now() - T0)));
      for (const t of cutoffs) {
        const expected = await stateFromTimeTravel(s, t, timeBasis, ids);
        if (Object.keys(expected).length > 1) nonEmpty++;
        expect({ t, state: stateFromIndex(docs, t) }).toEqual({ t, state: expected });
      }
      expect(nonEmpty).toBeGreaterThan(cutoffs.length / 2);
      expect(s.db.getQuarantineLog!().length + (await quarantinedEntries(s, ids))).toBeGreaterThan(5);
      expect(plain(await rebuilt(s.db))).toEqual(plain(docs));
    }, 300_000);
  }

  /** How many entries the live database quarantines after reading all documents. */
  async function quarantinedEntries(s: Setup, ids: string[]): Promise<number> {
    const fresh: MindooDB = await s.tenant.openDB("deals", { timeTravelDate: clock.now() + 1, timeBasis: "author" });
    for (const id of ids) await fresh.getDocument(id).catch(() => undefined);
    return fresh.getQuarantineLog!().length;
  }

  it("leaves out entries a rule denies, what builds on them, and a denied deletion", async () => {
    const s = await setup(clock, { timeBasis: "trusted" });
    await denyChangesOf(s, s.ben);
    await denyChangesOf(s, s.ben, "doc_delete");
    const step = async (write: () => Promise<unknown>): Promise<number> => {
      clock.advance(MIN);
      await write();
      await s.witness();
      return clock.now();
    };
    let doc: any;
    let kept: any;
    await step(async () => (doc = await s.db.createDocument({ ...s.anna.as, initialValues: { stage: "lead" } })));
    await step(async () => (kept = await s.db.createDocument({ ...s.anna.as, initialValues: { stage: "kept" } })));
    const won = await step(() => update(s.db, doc, { stage: "won" }, s.anna.as));
    // Both written before the server has seen the first one, so the second builds on it.
    clock.advance(MIN);
    await update(s.db, doc, { stage: "denied" }, s.ben.as);
    const deniedAt = clock.now();
    clock.advance(MIN);
    await update(s.db, doc, { stage: "on top" }, s.anna.as);
    await s.witness(deniedAt, (meta) => meta.createdAt === deniedAt);
    await s.witness();
    const deleted = await step(() => s.db.deleteDocument(kept.getId(), s.ben.as));
    clock.advance(MIN);
    await s.db.updateHistoryIndex!();
    const docs = await indexDocs(s.db);
    const of = (id: string) => docs.find((d) => d.docId === id);
    expect(stages(of(doc.getId()))).toEqual(["lead", "won"]);
    expect(of(doc.getId())!.versions[1]).toMatchObject({ from: won, to: null });
    // Ben may not delete: the document goes on.
    expect(of(kept.getId())!.versions).toEqual([expect.objectContaining({ to: null })]);

    // asOf is answered by the index, with the documents an instance shows.
    const openAsOf = jest.spyOn(s.db as any, "openAsOfInstance");
    const request = { groupBy: ["stage"], totals: { n: { op: "count", field: "stage" } } } as any;
    const asOf = await s.db.aggregate!({ ...request, asOf: deleted + 1, timeBasis: "trusted" });
    expect(openAsOf).not.toHaveBeenCalled();
    expect(asOf.groups.map((g) => g.key[0]).sort()).toEqual(["kept", "won"]);
    expect(await stateFromTimeTravel(s, deleted + 1, "trusted", [doc.getId(), kept.getId()])).toEqual(stateFromIndex(docs, deleted + 1));
  }, 60_000);

  it("judges contents where a content rule applies", async () => {
    const s = await setup(clock, { timeBasis: "trusted" });
    await s.directory(() =>
      s.dir.createAccessRule(
        {
          ruleId: "won-is-final", type: "doc_change", dbid: "deals", action: "deny", users_hashes: ["$everyone"],
          withfields: [{ key: "stage", op: "equals", value: "won", when: "before" }],
        },
        ...s.admin,
      ),
    );
    clock.advance(MIN);
    const doc = await s.db.createDocument({ ...s.anna.as, initialValues: { stage: "lead" } });
    clock.advance(MIN);
    await update(s.db, doc, { stage: "won" }, s.anna.as);
    await s.witness();
    clock.advance(MIN);
    await update(s.db, doc, { stage: "lost" }, s.anna.as);
    await s.witness();
    clock.advance(MIN);
    await s.db.updateHistoryIndex!();
    expect(stages((await indexDocs(s.db))[0])).toEqual(["won"]);
  }, 60_000);

  it("takes in entries of an author who is trusted later", async () => {
    const s = await setup(clock, { timeBasis: "author", grantBot: false });
    clock.advance(MIN);
    const early = await s.db.createDocument({ ...s.anna.as, initialValues: { stage: "lead" } });
    const beforeWrite = clock.now();
    clock.advance(MIN);
    await update(s.db, early, { stage: "by bot" }, s.bot.as);
    await s.witness(); // accepted while the bot had no grant
    clock.advance(MIN);
    const late = await s.db.createDocument({ ...s.bot.as, initialValues: { stage: "bot deal" } });
    clock.advance(MIN);
    await s.db.updateHistoryIndex!();
    const at = async (id: string) => stages((await indexDocs(s.db)).find((d) => d.docId === id));
    expect(await at(early.getId())).toEqual(["lead"]);
    expect(await at(late.getId())).toEqual([]);

    // The grant arrives, itself without a receipt yet: it counts from now on.
    await s.grant(s.bot, null);
    clock.advance(MIN);
    const status = await s.db.updateHistoryIndex!();
    // The entry without a receipt counts from now on, the other one keeps the verdict of its time.
    expect(await at(late.getId())).toEqual(["bot deal"]);
    expect(await at(early.getId())).toEqual(["lead"]);
    expect(status.docs).toBe(2);

    // Its receipt says that it was in force before the bot wrote.
    await s.directory(async () => undefined, beforeWrite);
    await s.db.updateHistoryIndex!();
    expect(await at(early.getId())).toEqual(["lead", "by bot"]);
  }, 60_000);

  it("follows changes of the rules, and only judges documents they can affect", async () => {
    const s = await setup(clock, { timeBasis: "trusted" });
    const deals: any[] = [];
    for (let i = 0; i < 6; i++) {
      clock.advance(MIN);
      const deal = await s.db.createDocument({ ...s.anna.as, initialValues: { stage: "lead" } });
      clock.advance(MIN);
      await update(s.db, deal, { stage: `ben ${i}` }, s.ben.as);
      await s.witness();
      deals.push(deal);
    }
    const third = clock.now() - 6 * MIN + 1; // after the third deal
    clock.advance(MIN);
    await s.db.updateHistoryIndex!();
    const lastStages = async () => {
      const docs = await indexDocs(s.db);
      return deals.map((deal) => stages(docs.find((d) => d.docId === deal.getId())).pop());
    };
    const all = ["ben 0", "ben 1", "ben 2", "ben 3", "ben 4", "ben 5"];
    expect(await lastStages()).toEqual(all);

    // Nothing to do for a rule of another database, or for a group and a rule that count from now on.
    await s.directory(() => s.dir.addUsersToGroup("editors", [s.ben.name], ...s.admin));
    await s.directory(() => s.dir.createAccessRule({ ruleId: "other", type: "doc_change", dbid: "other", action: "deny", users_hashes: ["$everyone"] }, ...s.admin));
    await s.directory(() => s.dir.createAccessRule({ ruleId: "no-create", type: "doc_create", dbid: "deals", action: "deny", usernames: [s.ben.name] }, ...s.admin));
    clock.advance(MIN);
    expect((await s.db.updateHistoryIndex!()).docsTotal).toBe(0);

    // A rule that arrives late, but was in force since the third deal.
    const at = clock.now();
    clock.set(third);
    await denyChangesOf(s, s.ben);
    clock.set(at + MIN);
    expect((await s.db.updateHistoryIndex!()).docsTotal).toBe(3);
    expect(await lastStages()).toEqual(["ben 0", "ben 1", "ben 2", "lead", "lead", "lead"]);
    expect(plain(await indexDocs(s.db))).toEqual(plain(await rebuilt(s.db)));
  }, 60_000);

  it("follows group membership", async () => {
    const s = await setup(clock, { timeBasis: "trusted" });
    await s.directory(() => s.dir.addUsersToGroup("sales", [s.ben.name], ...s.admin));
    await s.directory(() => s.dir.setDatabaseAccessPolicy("deals", { denyDocChange: true }, ...s.admin));
    await s.directory(() => s.dir.createAccessRule({ ruleId: "sales", type: "doc_change", dbid: "deals", action: "allow", groups: ["sales"] }, ...s.admin));
    clock.advance(MIN);
    const deal = await s.db.createDocument({ ...s.anna.as, initialValues: { stage: "lead" } });
    clock.advance(MIN);
    await update(s.db, deal, { stage: "won" }, s.ben.as);
    await s.witness();
    clock.advance(MIN);
    await s.db.updateHistoryIndex!();
    expect(stages((await indexDocs(s.db))[0])).toEqual(["won"]);
    await s.directory(() => s.dir.removeUsersFromGroup("sales", [s.ben.name], ...s.admin));
    clock.advance(MIN);
    // Leaving the group counts from now on: the older change stays, and nothing is judged again.
    expect((await s.db.updateHistoryIndex!()).docsTotal).toBe(0);
    await update(s.db, deal, { stage: "refused" }, s.ben.as);
    await s.witness();
    clock.advance(MIN);
    await s.db.updateHistoryIndex!();
    const docs = await indexDocs(s.db);
    expect(stages(docs[0])).toEqual(["won"]);
    expect(stateFromIndex(docs, clock.now())).toEqual(await stateFromTimeTravel(s, clock.now(), "trusted", [deal.getId()]));
    expect(plain(docs)).toEqual(plain(await rebuilt(s.db)));
  }, 60_000);

  it("judges again when a group change arrives late", async () => {
    const s = await setup(clock, { timeBasis: "trusted" });
    await s.directory(() => s.dir.setDatabaseAccessPolicy("deals", { denyDocChange: true }, ...s.admin));
    await s.directory(() => s.dir.createAccessRule({ ruleId: "sales", type: "doc_change", dbid: "deals", action: "allow", groups: ["sales"] }, ...s.admin));
    clock.advance(MIN);
    const joined = clock.now();
    clock.advance(MIN);
    const deal = await s.db.createDocument({ ...s.anna.as, initialValues: { stage: "lead" } });
    await s.witness();
    clock.advance(MIN);
    await update(s.db, deal, { stage: "won" }, s.ben.as);
    await s.witness();
    clock.advance(MIN);
    await s.db.updateHistoryIndex!();
    expect(stages((await indexDocs(s.db))[0])).toEqual(["lead"]);
    // Ben was in the group before, and has left it by now: today's members say nothing about it.
    await s.directory(() => s.dir.addUsersToGroup("sales", [s.ben.name], ...s.admin), joined);
    await s.directory(() => s.dir.removeUsersFromGroup("sales", [s.ben.name], ...s.admin));
    clock.advance(MIN);
    expect((await s.db.updateHistoryIndex!()).docsTotal).toBe(1);
    const docs = await indexDocs(s.db);
    expect(stages(docs[0])).toEqual(["lead", "won"]);
    expect(stateFromIndex(docs, clock.now())).toEqual(await stateFromTimeTravel(s, clock.now(), "trusted", [deal.getId()]));
    expect(plain(docs)).toEqual(plain(await rebuilt(s.db)));
  }, 60_000);

  it("rebuilds when access control is switched off and on", async () => {
    const s = await setup(clock, { timeBasis: "trusted" });
    await denyChangesOf(s, s.ben);
    clock.advance(MIN);
    const deal = await s.db.createDocument({ ...s.anna.as, initialValues: { stage: "lead" } });
    await s.witness();
    clock.advance(MIN);
    await update(s.db, deal, { stage: "denied" }, s.ben.as);
    await s.witness();
    const current = async () => {
      clock.advance(MIN);
      await s.db.updateHistoryIndex!();
      return stages((await indexDocs(s.db))[0]);
    };
    expect(await current()).toEqual(["lead"]);
    await s.directory(() => s.dir.setDefaultAccessPolicy({ disableAllAccessChecksAndPolicies: true }, ...s.admin));
    expect(await current()).toEqual(["lead", "denied"]);
    await s.directory(() => s.dir.setDefaultAccessPolicy({ disableAllAccessChecksAndPolicies: false }, ...s.admin));
    expect(await current()).toEqual(["lead"]);
  }, 60_000);

  it("does not take a missing verdict for a final one", async () => {
    const s = await setup(clock, { timeBasis: "trusted" });
    clock.advance(MIN);
    const a = await s.db.createDocument({ ...s.anna.as, initialValues: { stage: "a" } });
    const b = await s.db.createDocument({ ...s.anna.as, initialValues: { stage: "b" } });
    clock.advance(MIN);
    await update(s.db, b, { stage: "b2" }, s.ben.as);
    await s.witness();
    clock.advance(MIN);

    // The directory cannot judge Ben's entries for a while.
    const evaluate = s.dir.evaluateClientAccess;
    s.dir.evaluateClientAccess = function (input: any) {
      if (input.signingKey === s.ben.id.userSigningKeyPair.publicKey) throw new Error("directory offline");
      return evaluate.call(this, input);
    };
    const openAsOf = jest.spyOn(s.db as any, "openAsOfInstance");
    const count = () => s.db.aggregate!({ groupBy: ["stage"], totals: { n: { op: "count", field: "stage" } }, asOf: clock.now(), timeBasis: "trusted" } as any);
    let status = await s.db.updateHistoryIndex!();
    expect(status).toMatchObject({ state: "ready", undecidedDocs: 1 });
    expect((await indexDocs(s.db)).flatMap((d) => stages(d))).not.toContain("b2");
    await count();
    expect(openAsOf).toHaveBeenCalled(); // the index does not claim to be complete
    status = await s.db.updateHistoryIndex!();
    expect(status).toMatchObject({ docsTotal: 1, undecidedDocs: 1 });

    s.dir.evaluateClientAccess = evaluate;
    status = await s.db.updateHistoryIndex!();
    expect(status).toMatchObject({ docsTotal: 1, undecidedDocs: 0 });
    const docs = await indexDocs(s.db);
    expect(stages(docs.find((d) => d.docId === b.getId()))).toEqual(["b2"]);
    expect(stages(docs.find((d) => d.docId === a.getId()))).toEqual(["a"]);
    openAsOf.mockClear();
    expect((await count()).total).toBe(2);
    expect(openAsOf).not.toHaveBeenCalled();

    // The directory cannot be read at all: the update fails, the index stays, queries still answer.
    const stamp = s.dir.getWriteVerdictStamp;
    s.dir.getWriteVerdictStamp = async () => {
      throw new Error("directory offline");
    };
    await expect(s.db.updateHistoryIndex!()).rejects.toThrow("directory offline");
    expect(await s.db.getHistoryIndexStatus!()).toMatchObject({ state: "error" });
    expect(plain(await indexDocs(s.db))).toEqual(plain(docs));
    expect((await count()).total).toBe(2);
    expect(openAsOf).toHaveBeenCalled();
    s.dir.getWriteVerdictStamp = stamp;
    expect((await s.db.updateHistoryIndex!()).state).toBe("ready");
  }, 60_000);

  it("quarantines a forged entry the worker finds, and what builds on it", async () => {
    const s = await setup(clock, { timeBasis: "trusted" });
    clock.advance(MIN);
    const deal = await s.db.createDocument({ ...s.anna.as, initialValues: { stage: "lead" } });
    clock.advance(MIN);
    await update(s.db, deal, { stage: "forged" }, s.anna.as);
    const forgedAt = clock.now();
    clock.advance(MIN);
    await update(s.db, deal, { stage: "on top" }, s.anna.as);
    const store = s.db.getStore() as any;
    for (const [id, meta] of store.entries as Map<string, any>) {
      if (meta.docId === deal.getId() && meta.createdAt === forgedAt) store.entries.set(id, { ...meta, signature: new Uint8Array(64), metadataSignature: new Uint8Array(64) });
    }
    store.sortedEntriesCache = null;
    await s.witness();
    clock.advance(MIN);
    await s.db.updateHistoryIndex!();
    expect((await indexDocs(s.db)).flatMap((d) => stages(d))).toEqual(["lead"]);
  }, 60_000);

  it("lists only accepted agent changes, and entries without a receipt once they have one", async () => {
    const s = await setup(clock, { timeBasis: "trusted" });
    await denyChangesOf(s, s.bot);
    clock.advance(MIN);
    const deal = await s.db.createDocument({ ...s.anna.as, initialValues: { stage: "lead" } });
    const agent = (runId: string, who: Person) => ({ ...who.as, attribution: { kind: "agent", via: "webmcp", app: "crm", tool: "update", runId } });
    clock.advance(MIN);
    await update(s.db, deal, { stage: "good" }, agent("run-good", s.ben));
    await s.witness();
    clock.advance(MIN);
    await update(s.db, deal, { stage: "bad" }, agent("run-denied", s.bot));
    await s.witness();
    const other = await s.db.createDocument({ ...agent("run-new", s.bot), initialValues: { stage: "new" } });
    clock.advance(MIN);
    const runs = async () => {
      await s.db.updateHistoryIndex!();
      return (await s.db.agentRuns!({ limit: 10 })).runs.map((run: any) => run.runId).sort();
    };
    expect(await runs()).toEqual(["run-good"]);
    expect(stages((await indexDocs(s.db)).find((d) => d.docId === other.getId()))).toEqual([]);
    await s.witness();
    clock.advance(MIN);
    expect(await runs()).toEqual(["run-good", "run-new"]);
    expect(stages((await indexDocs(s.db)).find((d) => d.docId === other.getId()))).toEqual(["new"]);
  }, 60_000);

  it("judges again after an interrupted update", async () => {
    const s = await setup(clock, { timeBasis: "trusted" });
    for (let i = 0; i < 8; i++) {
      clock.advance(MIN);
      const deal = await s.db.createDocument({ ...s.anna.as, initialValues: { stage: "lead" } });
      clock.advance(MIN);
      await update(s.db, deal, { stage: "ben" }, s.ben.as);
      await s.witness();
    }
    const previous = setHistoryBatchEntriesForTesting(4);
    try {
      const interrupted = async (): Promise<void> => {
        const controller = new AbortController();
        const off = s.db.onHistoryIndexProgress!((status) => {
          if (status.docsDone > 0) controller.abort();
        });
        expect((await s.db.updateHistoryIndex!({ signal: controller.signal })).state).toBe("paused");
        off();
      };
      await interrupted(); // the first build
      const at = clock.now();
      clock.set(T0 + 8 * MIN);
      await denyChangesOf(s, s.ben);
      clock.set(at + MIN);
      await interrupted(); // the first build again, with documents written under the old rules
      await s.db.updateHistoryIndex!();
      expect((await indexDocs(s.db)).filter((d) => stages(d).includes("ben")).length).toBeLessThan(8);
      expect(plain(await indexDocs(s.db))).toEqual(plain(await rebuilt(s.db)));

      clock.set(T0 + 4 * MIN);
      await s.directory(() => s.dir.createAccessRule({ ruleId: "no-create", type: "doc_create", dbid: "deals", action: "deny", usernames: [s.anna.name] }, ...s.admin));
      clock.set(at + 2 * MIN);
      await interrupted(); // a later update that judges documents again
      await s.db.updateHistoryIndex!();
      expect(plain(await indexDocs(s.db))).toEqual(plain(await rebuilt(s.db)));
    } finally {
      setHistoryBatchEntriesForTesting(previous);
    }
  }, 60_000);
});
