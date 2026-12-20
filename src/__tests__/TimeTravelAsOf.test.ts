/**
 * Stage 1 of the time-travel analytics: `asOf` on query/aggregate/queryView,
 * `timeBasis` ("author" | "trusted") for time-travel instances, and
 * `db.compareAt()`.
 */
import { BaseMindooTenantFactory } from "../core/BaseMindooTenantFactory";
import { InMemoryContentAddressedStoreFactory } from "../appendonlystores/InMemoryContentAddressedStoreFactory";
import type { InMemoryContentAddressedStore } from "../core/appendonlystores/InMemoryContentAddressedStore";
import { PUBLIC_INFOS_KEY_ID, type MindooDB, type MindooDoc, type StoreEntryMetadata } from "../core/types";
import { KeyBag } from "../core/keys/KeyBag";
import { NodeCryptoAdapter } from "../node/crypto/NodeCryptoAdapter";
import { createViewLanguage } from "../core/expressions";
import { ColumnSorting, SelectedOnly, VirtualViewColumn, VirtualViewFactory } from "../core/indexing/virtualviews";
import { installManualSemanticClock, type ManualSemanticClock } from "./_helpers/manualSemanticClock";

const v = createViewLanguage<Record<string, unknown>>();
const T0 = Date.UTC(2026, 0, 1);
const HOUR = 3_600_000;

describe("time travel: asOf, timeBasis, compareAt", () => {
  let clock: ManualSemanticClock;
  let tenant: any;
  let db: MindooDB;

  beforeEach(async () => {
    clock = installManualSemanticClock(T0);
    const storeFactory = new InMemoryContentAddressedStoreFactory();
    const cryptoAdapter = new NodeCryptoAdapter();
    const factory = new BaseMindooTenantFactory(storeFactory, cryptoAdapter);
    const user = await factory.createUserId("CN=user/O=asof", "userpass123");
    const keyBag = new KeyBag(user.userEncryptionKeyPair.privateKey, "userpass123", cryptoAdapter);
    const admin = await factory.createUserId("CN=admin/O=asof", "adminpass123");
    await keyBag.createDocKey("asof-tenant", PUBLIC_INFOS_KEY_ID);
    await keyBag.createTenantKey("asof-tenant");
    tenant = await factory.openTenant(
      "asof-tenant",
      admin.userSigningKeyPair.publicKey,
      admin.userEncryptionKeyPair.publicKey,
      user,
      "userpass123",
      keyBag,
    );
    const directory = await tenant.openDirectory();
    await directory.registerUser(factory.toPublicUserId(user), admin.userSigningKeyPair.privateKey, "adminpass123");
    db = await tenant.openDB("deals");
  }, 30000);

  afterEach(() => clock.restore());

  /** Three deals over three hours: a created at 1h, b at 2h, a changed and c created at 3h, b deleted at 4h. */
  async function seed(): Promise<{ a: MindooDoc; b: MindooDoc; c: MindooDoc }> {
    clock.set(T0 + 1 * HOUR);
    const a = await db.createDocument({ initialValues: { type: "deal", stage: "lead", amount: 100 } });
    clock.set(T0 + 2 * HOUR);
    const b = await db.createDocument({ initialValues: { type: "deal", stage: "lead", amount: 50 } });
    clock.set(T0 + 3 * HOUR);
    await db.applyDocumentUpdate!(a, { set: { stage: "won", amount: 120 } });
    const c = await db.createDocument({ initialValues: { type: "deal", stage: "open", amount: 10 } });
    clock.set(T0 + 4 * HOUR);
    await db.deleteDocument(b.getId());
    clock.set(T0 + 5 * HOUR);
    return { a, b, c };
  }

  it("asOf answers query, aggregate and queryView like the time-travel instance", async () => {
    await seed();
    const cutoff = T0 + 2.5 * HOUR;
    const snapshot = await tenant.openDB("deals", { timeTravelDate: cutoff });
    const request = { groupBy: ["stage"], totals: { amount: { op: "sum" as const, field: "amount" } } };

    const viaAsOf = await db.aggregate!({ ...request, asOf: cutoff });
    const viaInstance = await snapshot.aggregate!(request);
    expect(viaAsOf.groups).toEqual(viaInstance.groups);
    expect(viaAsOf.groups).toEqual([{ key: ["lead"], count: 2, totals: { amount: 150 } }]);

    const rows = await db.query!({ filter: v.eq(v.field("stage"), "lead"), asOf: new Date(cutoff), sortBy: [{ field: "amount" }] });
    expect(rows.rows.map((row) => row.fields.amount)).toEqual([50, 100]);
    // The live state is untouched by an asOf query.
    const live = await db.query!({ filter: v.eq(v.field("stage"), "lead") });
    expect(live.rows).toHaveLength(0);

    const view = await db.queryView!({
      asOf: new Date(cutoff).toISOString(),
      filter: v.eq(v.field("type"), "deal"),
      columns: [VirtualViewColumn.sorted("amount", ColumnSorting.ASCENDING)],
    });
    try {
      const nav = VirtualViewFactory.createNavigator(view.getView()).build().expandAll();
      const amounts: unknown[] = [];
      for await (const entry of nav.entriesForward(SelectedOnly.NO)) {
        if (entry.isDocument()) amounts.push(entry.getColumnValues().amount);
      }
      expect(amounts).toEqual([50, 100]);
    } finally {
      view.dispose();
    }
  });

  it("rejects asOf in queryLive and invalid points in time", async () => {
    expect(() => db.queryLive!({ asOf: T0 }, () => undefined)).toThrow(/asOf/);
    await expect(db.query!({ asOf: "not a date" })).rejects.toThrow(/Invalid asOf/);
    await expect(db.query!({ asOf: T0, timeBasis: "wall" as any })).rejects.toThrow(/timeBasis/);
  });

  it("keeps the last three asOf instances open and closes older ones it opened", async () => {
    await seed();
    const cutoffs = [1.5, 2.5, 3.5, 4.5].map((h) => T0 + h * HOUR);
    // An instance the caller opened itself is never closed by the LRU.
    const own = await tenant.openDB("deals", { timeTravelDate: cutoffs[1] });
    for (const cutoff of cutoffs) await db.query!({ asOf: cutoff });
    expect(tenant.hasOpenTimeTravelInstance("deals", cutoffs[0], "author")).toBe(false);
    for (const cutoff of cutoffs.slice(1)) expect(tenant.hasOpenTimeTravelInstance("deals", cutoff, "author")).toBe(true);
    await db.query!({ asOf: T0 + 0.5 * HOUR });
    // cutoffs[1] dropped out of the LRU but stays open: the caller owns it.
    expect(tenant.hasOpenTimeTravelInstance("deals", cutoffs[1], "author")).toBe(true);
    expect((await own.query!({})).rows).toHaveLength(2);
    expect(await tenant.closeDB("deals", { timeTravelDate: cutoffs[1] })).toBe(true);
    expect(tenant.hasOpenTimeTravelInstance("deals", cutoffs[1], "author")).toBe(false);
  });

  it("compareAt reports added, removed, changed and totals", async () => {
    const { a, b, c } = await seed();
    const from = T0 + 2.5 * HOUR;
    const diff = await db.compareAt!({
      from,
      to: T0 + 4.5 * HOUR,
      filter: v.eq(v.field("type"), "deal"),
      fields: ["stage", "amount"],
      totals: { amount: { op: "sum", field: "amount" }, n: { op: "count", field: "stage" } },
    });
    expect(diff.from).toBe(from);
    expect(diff.added.map((row) => row.docId)).toEqual([c.getId()]);
    expect(diff.removed.map((row) => row.docId)).toEqual([b.getId()]);
    expect(diff.changed).toEqual([
      { docId: a.getId(), before: { stage: "lead", amount: 100 }, after: { stage: "won", amount: 120 }, changedFields: ["stage", "amount"] },
    ]);
    expect(diff.unchanged).toBe(0);
    expect(diff.totals).toEqual({ amount: { before: 150, after: 130 }, n: { before: 2, after: 2 } });

    // `to` omitted: the live state; only the compared fields count.
    const sinceThree = await db.compareAt!({ from: T0 + 3.5 * HOUR, fields: ["amount"] });
    expect(sinceThree.to).toBeNull();
    expect(sinceThree.removed.map((row) => row.docId)).toEqual([b.getId()]);
    expect(sinceThree.added).toEqual([]);
    expect(sinceThree.changed).toEqual([]);
    expect(sinceThree.unchanged).toBe(2);

    // A document that leaves the filter counts as removed.
    const leads = await db.compareAt!({ from: T0 + 1.5 * HOUR, to: T0 + 3.5 * HOUR, filter: v.eq(v.field("stage"), "lead") });
    expect(leads.removed.map((row) => row.docId)).toEqual([a.getId()]);
    expect(leads.added.map((row) => row.docId)).toEqual([b.getId()]);

    await expect(db.compareAt!({ from: T0 + 2 * HOUR, to: T0 })).rejects.toThrow(/from <= to/);
  });

  describe("timeBasis", () => {
    function store(): InMemoryContentAddressedStore {
      return db.getStore() as InMemoryContentAddressedStore;
    }
    async function witness(match: (meta: StoreEntryMetadata) => boolean, receivedAt: number): Promise<void> {
      const metas = (await store().scanEntriesSince!(null, 10_000)).entries.filter(match);
      await store().applyWitnessReceipts(metas.map((meta) => ({ ...meta, receivedAt, receivedByPublicKey: "test-witness" })));
    }

    it("trusted uses the witness time, author the writer's clock", async () => {
      // An offline device writes at 1h; the server sees the entry only at 3h.
      clock.set(T0 + 1 * HOUR);
      const late = await db.createDocument({ initialValues: { type: "deal", stage: "lead", amount: 7 } });
      await witness((meta) => meta.docId === late.getId(), T0 + 3 * HOUR);
      // Online device: written and witnessed at 2h.
      clock.set(T0 + 2 * HOUR);
      const online = await db.createDocument({ initialValues: { type: "deal", stage: "lead", amount: 5 } });
      await witness((meta) => meta.docId === online.getId(), T0 + 2 * HOUR);
      // Not witnessed yet: counts as "now" under the trusted clock.
      clock.set(T0 + 2.2 * HOUR);
      const pending = await db.createDocument({ initialValues: { type: "deal", stage: "lead", amount: 1 } });
      clock.set(T0 + 6 * HOUR);

      const at = T0 + 2.5 * HOUR;
      const ids = async (timeBasis: "author" | "trusted") =>
        (await db.query!({ asOf: at, timeBasis })).rows.map((row) => row.docId).sort();
      expect(await ids("author")).toEqual([late.getId(), online.getId(), pending.getId()].sort());
      expect(await ids("trusted")).toEqual([online.getId()]);

      const trusted = await tenant.openDB("deals", { timeTravelDate: at, timeBasis: "trusted" });
      expect(trusted.getTimeBasis()).toBe("trusted");
      expect((await trusted.getAllDocumentIdsAtTimestamp(at)).sort()).toEqual([online.getId()]);
      const author = await tenant.openDB("deals", { timeTravelDate: at });
      expect(author).not.toBe(trusted);
      expect(author.getTimeBasis()).toBe("author");

      // Later the late entry and the pending one are witnessed after the cutoff: unchanged past.
      const diff = await db.compareAt!({ from: at, to: T0 + 3.5 * HOUR, timeBasis: "trusted" });
      expect(diff.added.map((row) => row.docId)).toEqual([late.getId()]);
    });

    it("rejects persistTimeTravelCache with the trusted clock", async () => {
      await expect(
        tenant.openDB("deals", { timeTravelDate: T0, timeBasis: "trusted", persistTimeTravelCache: true }),
      ).rejects.toThrow(/persistTimeTravelCache/);
      await expect(tenant.openDB("deals", { timeTravelDate: T0, timeBasis: "server" })).rejects.toThrow(/timeBasis/);
    });
  });
});
