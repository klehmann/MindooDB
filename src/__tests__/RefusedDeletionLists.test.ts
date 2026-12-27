/**
 * Lists (ids, queries, totals, the changefeed, full text) agree with
 * `getDocument` about what is deleted: a deletion or undeletion the access
 * rules refuse has no effect on them, in time travel and in the live database.
 */
import { BaseMindooTenantFactory } from "../core/BaseMindooTenantFactory";
import { InMemoryContentAddressedStoreFactory } from "../appendonlystores/InMemoryContentAddressedStoreFactory";
import type { InMemoryContentAddressedStore } from "../core/appendonlystores/InMemoryContentAddressedStore";
import { InMemoryLocalCacheStore } from "../core/cache/LocalCacheStore";
import { PUBLIC_INFOS_KEY_ID, type ContentAddressedStoreFactory, type CreateStoreResult, type MindooDB, type StoreEntryMetadata } from "../core/types";
import { KeyBag } from "../core/keys/KeyBag";
import { NodeCryptoAdapter } from "../node/crypto/NodeCryptoAdapter";
import { stampEntryReceipt, type WitnessSigner } from "../core/crypto/WitnessReceipt";
import { installManualSemanticClock, type ManualSemanticClock } from "./_helpers/manualSemanticClock";
import { createTestWitness } from "./_helpers/witnessingStore";

const T0 = Date.UTC(2026, 0, 1);
const MIN = 60_000;
const TIMEOUT = 60_000;

describe("lists and refused deletions", () => {
  let clock: ManualSemanticClock;
  let factory: BaseMindooTenantFactory;
  let admin: any;
  let adminKey: [any, string];
  let anna: any;
  let ben: any;
  let keyBag: KeyBag;
  let witness: WitnessSigner;
  let tenant: any;
  let dir: any;
  let db: MindooDB;
  const opened: any[] = [];
  const BEN = "CN=ben/OU=sales/O=acl";

  const openTenant = async (tenantFactory: BaseMindooTenantFactory): Promise<any> => {
    const t = await tenantFactory.openTenant("acl", admin.userSigningKeyPair.publicKey, admin.userEncryptionKeyPair.publicKey, anna, "annapass", keyBag);
    opened.push(t);
    return t;
  };

  /** Gives every entry of `target` without a receipt one at `at`. */
  const stamp = async (target: MindooDB, at: number): Promise<void> => {
    const store = target.getStore() as InMemoryContentAddressedStore;
    const metas = (await store.scanEntriesSince!(null, 100_000)).entries.filter((meta) => meta.receivedAt === undefined);
    const receipts: StoreEntryMetadata[] = [];
    for (const meta of metas) receipts.push({ ...meta, ...(await stampEntryReceipt(meta as any, { dbid: store.getId(), receivedAt: at }, witness)) });
    await store.applyWitnessReceipts(receipts);
    await target.syncStoreChanges();
  };

  /** A directory change, witnessed at `at`; time moves on afterwards. */
  const directory = async (change: () => Promise<unknown>, at = clock.now()): Promise<void> => {
    await change();
    await stamp(await tenant.openDB("directory"), at);
    clock.advance(MIN);
  };

  const createDeal = async (stage: string): Promise<string> => {
    const doc = await db.createDocument({ initialValues: { stage } } as any);
    await witnessed();
    return doc.getId();
  };

  const witnessed = async (): Promise<void> => {
    await stamp(db, clock.now());
    clock.advance(MIN);
  };

  /** Ben deletes or restores with a client that skips the check before writing. */
  const asBen = () => ({ signingKeyPair: ben.userSigningKeyPair, signingKeyPassword: "benpass", bypassAccessControlPrecheck: true }) as any;

  const names = (ids: string[]) => ids.filter((id) => id in stages).map((id) => stages[id]).sort();

  /** What every list of a database says exists. */
  const lists = async (target: MindooDB) => {
    const rows = (await target.query!({ fields: ["stage"], sortBy: [{ field: "stage" }] } as any)).rows;
    const scanned = (await target.query!({ fields: ["stage"], allowFullScan: true } as any)).rows;
    const totals = await target.aggregate!({ groupBy: ["stage"], totals: { n: { op: "count", field: "stage" } } } as any);
    const feed: string[] = [];
    for await (const { docId, isDeleted } of target.iterateChangeMetadataSince(null)) if (!isDeleted) feed.push(docId);
    const loaded: string[] = [];
    for await (const { doc } of target.iterateChangesSince(null)) if (!doc.isDeleted()) loaded.push(doc.getId());
    return {
      ids: names(await target.getAllDocumentIds()),
      deletedIds: names(await target.getDeletedDocumentIds()),
      dates: names((await target.listDocumentCreationDates!()).map((entry) => entry.docId)),
      query: names(rows.map((row: any) => row.docId)),
      scan: names(scanned.map((row: any) => row.docId)),
      aggregate: totals.groups.map((group: any) => group.key[0]).filter((key: unknown) => typeof key === "string").sort(),
      feed: names(feed),
      loaded: names(loaded),
    };
  };
  const agree = (existing: string[], deleted: string[]) => ({
    ids: existing, deletedIds: deleted, dates: existing, query: existing, scan: existing, aggregate: existing, feed: existing, loaded: existing,
  });
  let stages: Record<string, string>;
  let cutoff: number;

  beforeEach(async () => {
    clock = installManualSemanticClock(T0);
    const crypto = new NodeCryptoAdapter();
    factory = new BaseMindooTenantFactory(new InMemoryContentAddressedStoreFactory(), crypto);
    admin = await factory.createUserId("CN=admin/O=acl", "adminpass");
    adminKey = [admin.userSigningKeyPair.privateKey, "adminpass"];
    anna = await factory.createUserId("CN=anna/O=acl", "annapass");
    ben = await factory.createUserId(BEN, "benpass");
    keyBag = new KeyBag(anna.userEncryptionKeyPair.privateKey, "annapass", crypto);
    await keyBag.createDocKey("acl", PUBLIC_INFOS_KEY_ID);
    await keyBag.createTenantKey("acl");
    witness = await createTestWitness();
    tenant = await openTenant(factory);
    dir = await tenant.openDirectory();
    await directory(() => dir.addTrustedWitness({ witnessPublicKey: witness.publicKeyPem }, ...adminKey));
    await directory(() => dir.registerUser(factory.toPublicUserId(anna), ...adminKey));
    await directory(() => dir.registerUser(factory.toPublicUserId(ben), ...adminKey));
    await directory(() => dir.setDefaultAccessPolicy({}, ...adminKey));
    await directory(() => dir.setDatabaseAccessPolicy("deals", { denyDocDelete: true, denyDocUndelete: true }, ...adminKey));
    for (const type of ["doc_delete", "doc_undelete"]) {
      await directory(() => dir.createAccessRule({ ruleId: `author-${type}`, type, dbid: "deals", action: "allow", users_hashes: ["$author"] }, ...adminKey));
    }
    db = await tenant.openDB("deals");

    const kept = await createDeal("kept");
    const refused = await createDeal("refused");
    const deleted = await createDeal("deleted");
    const restoreRefused = await createDeal("restore refused");
    stages = { [kept]: "kept", [refused]: "refused", [deleted]: "deleted", [restoreRefused]: "restore refused" };
    await db.deleteDocument(refused, asBen());
    await db.deleteDocument(deleted);
    await db.deleteDocument(restoreRefused);
    await witnessed();
    await db.undeleteDocument(restoreRefused, asBen());
    await witnessed();
    cutoff = clock.now();
    clock.advance(MIN);
  }, TIMEOUT);

  afterEach(async () => {
    clock.restore();
    for (const t of opened.splice(0)) await t.disposeCacheManager?.();
  });

  const existing = ["kept", "refused"];
  const gone = ["deleted", "restore refused"];

  it.each(["trusted", "author"] as const)("agree with the documents in time travel (%s clock)", async (timeBasis) => {
    const past = await tenant.openDB("deals", { timeTravelDate: cutoff, timeBasis });
    expect(await lists(past)).toEqual(agree(existing, gone));
  }, TIMEOUT);

  it("agree with the documents on another device", async () => {
    const device = await openTenant(new BaseMindooTenantFactory(new InMemoryContentAddressedStoreFactory(), new NodeCryptoAdapter()));
    for (const id of ["directory", "deals"]) {
      const target = await device.openDB(id);
      await target.pullChangesFrom((await tenant.openDB(id)).getStore());
      await target.syncStoreChanges();
    }
    const deals = await device.openDB("deals");
    expect(await lists(deals)).toEqual(agree(existing, gone));
    expect(deals.getQuarantineLog!().map((record: any) => stages[record.docId]).sort()).toEqual(["refused", "restore refused"]);
  }, TIMEOUT);

  it("are repaired at the next start when an older version cached them", async () => {
    const stores = new Map<string, CreateStoreResult>();
    const memory = new InMemoryContentAddressedStoreFactory();
    const persistent: ContentAddressedStoreFactory = {
      createStore: (dbId, options) => {
        if (!stores.has(dbId)) stores.set(dbId, memory.createStore(dbId, options));
        return stores.get(dbId)!;
      },
    };
    const cache = new InMemoryLocalCacheStore();
    const start = () => openTenant(new BaseMindooTenantFactory(persistent, new NodeCryptoAdapter(), undefined, cache));
    const past = { timeTravelDate: cutoff, persistTimeTravelCache: true };

    const older = await start();
    for (const id of ["directory", "deals"]) {
      const target = await older.openDB(id);
      // The older version looks at the metadata only.
      (target as any).isDeletedForIndex = async (_id: string, metadata: StoreEntryMetadata[]) => (target as any).computeIsDeletedFromMetadata(metadata);
      await target.pullChangesFrom((await tenant.openDB(id)).getStore());
      await target.syncStoreChanges();
    }
    const live: any = await older.openDB("deals");
    await live.setFulltextSetup({ enabled: true });
    expect(names(await live.getAllDocumentIds())).toEqual(["kept", "restore refused"]);
    expect((await live.searchText("refused")).hits.map((hit: any) => stages[hit.docId])).not.toContain("refused");
    await lists(live);
    const snapshot: any = await older.openDB("deals", past);
    for (const instance of [live, snapshot]) {
      // Put the lists of the snapshot into the older state, too, and leave out the mark in both checkpoints.
      for (const [id, name] of Object.entries(stages)) {
        const entry = instance.index.get(id);
        instance.updateIndex(id, entry.lastModified, name === "refused" || name === "deleted", entry.decryptionKeyId);
      }
      instance.refusedDeletionRepairPending = true;
      instance.cacheMetaDirty = true;
    }
    older.getCacheManager().markDirty();
    await older.disposeCacheManager();

    const updated = await start();
    const deals: any = await updated.openDB("deals");
    expect(await lists(deals)).toEqual(agree(existing, gone));
    expect((await deals.searchText("refused")).hits.map((hit: any) => stages[hit.docId])).toEqual(["refused"]);
    expect(await lists(await updated.openDB("deals", past))).toEqual(agree(existing, gone));
    expect(deals.buildMetadataCheckpoint(false).deletionsJudged).toBe(true);
  }, TIMEOUT);

  it("judge only documents that were deleted or restored", async () => {
    const device: any = await openTenant(new BaseMindooTenantFactory(new InMemoryContentAddressedStoreFactory(), new NodeCryptoAdapter()));
    const directoryDB = await device.openDB("directory");
    await directoryDB.pullChangesFrom((await tenant.openDB("directory")).getStore());
    await directoryDB.syncStoreChanges();
    const deals = await device.openDB("deals");
    const judged: string[] = [];
    const judge = deals.materializeWithAccessControl.bind(deals);
    deals.materializeWithAccessControl = (id: string, metadata: StoreEntryMetadata[]) => {
      judged.push(id);
      return judge(id, metadata);
    };
    await deals.pullChangesFrom(db.getStore());
    await deals.syncStoreChanges();
    expect(names([...new Set(judged)])).toEqual(["deleted", "refused", "restore refused"]);
  }, TIMEOUT);
});
