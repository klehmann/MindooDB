/**
 * Group rules judge an entry with the memberships of the directory state at
 * the entry's trusted time (docs/accesscontrol.md §8, §10): leaving or joining
 * a group later never changes the verdict on what was witnessed before.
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

describe("group membership at the trusted time of an entry", () => {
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
  /** Directory entries before any group exists. */
  let setupEntries: number;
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

  /** Ben sets `stage` with a client that skips the check before writing. */
  const benWrites = async (docId: string, stage: string): Promise<void> => {
    await db.changeDoc(
      await db.getDocument(docId),
      (d) => {
        d.getData().stage = stage;
      },
      { signingKeyPair: ben.userSigningKeyPair, signingKeyPassword: "benpass", bypassAccessControlPrecheck: true } as any,
    );
  };

  /** The document judged from scratch, as a device without caches does. */
  const freshStage = async (docId: string): Promise<unknown> => {
    (db as any).docCache.delete(docId);
    return ((await db.getDocument(docId)).getData() as any).stage;
  };

  const createDeal = async (): Promise<string> => {
    const doc = await db.createDocument({ initialValues: { stage: "lead", region: "north" } } as any);
    await stamp(db, clock.now());
    clock.advance(MIN);
    return doc.getId();
  };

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
    await directory(() => dir.setDatabaseAccessPolicy("deals", { denyDocChange: true }, ...adminKey));
    await directory(() => dir.createAccessRule({ ruleId: "sales", type: "doc_change", dbid: "deals", action: "allow", groups: ["sales"] }, ...adminKey));
    setupEntries = (await (await tenant.openDB("directory")).getStore().scanEntriesSince!(null, 100_000)).entries.length;
    db = await tenant.openDB("deals");
  }, TIMEOUT);

  afterEach(async () => {
    clock.restore();
    for (const t of opened.splice(0)) await t.disposeCacheManager?.();
  });

  it("keeps an accepted change when its author leaves the group later", async () => {
    await directory(() => dir.addUsersToGroup("sales", [BEN], ...adminKey));
    const id = await createDeal();
    await benWrites(id, "won");
    await stamp(db, clock.now());
    clock.advance(MIN);
    expect(await freshStage(id)).toBe("won");
    await directory(() => dir.removeUsersFromGroup("sales", [BEN], ...adminKey));
    expect(await freshStage(id)).toBe("won");
    expect(db.getQuarantineLog!()).toEqual([]);
  }, TIMEOUT);

  it("keeps a change rejected when its author joins the group later", async () => {
    const id = await createDeal();
    await benWrites(id, "won");
    await stamp(db, clock.now());
    clock.advance(MIN);
    expect(await freshStage(id)).toBe("lead");
    await directory(() => dir.addUsersToGroup("sales", [BEN], ...adminKey));
    expect(await freshStage(id)).toBe("lead");
  }, TIMEOUT);

  it("rejects what is witnessed after the author left, and what is not witnessed yet", async () => {
    await directory(() => dir.addUsersToGroup("sales", [BEN], ...adminKey));
    const id = await createDeal();
    await benWrites(id, "won");
    // Written before the removal, but no server has seen it: the local clock proves nothing.
    await directory(() => dir.removeUsersFromGroup("sales", [BEN], ...adminKey));
    expect(await freshStage(id)).toBe("lead");
    await stamp(db, clock.now());
    clock.advance(MIN);
    expect(await freshStage(id)).toBe("lead");
    expect(db.getQuarantineLog!().map((record) => record.reason)).toEqual(["tier1_recheck_denied"]);
  }, TIMEOUT);

  it("resolves nested groups, wildcard members and deleted groups at the time of the entry", async () => {
    const verdictAt = async (trustedTime: number): Promise<boolean> =>
      (
        await dir.evaluateClientAccess({
          op: "doc_change", dbid: "deals", signingKey: ben.userSigningKeyPair.publicKey, trustedTime,
          isAuthor: false, beforeDoc: null, afterDoc: null,
        })
      ).allowed;
    const steps: Array<[time: number, allowed: boolean]> = [];
    const step = async (change: () => Promise<unknown>, allowed: boolean) => {
      steps.push([clock.now(), allowed]);
      await directory(change);
    };
    await step(() => dir.addUsersToGroup("sales", ["north"], ...adminKey), false);
    await step(() => dir.addUsersToGroup("north", ["*/OU=sales/O=acl"], ...adminKey), true);
    await step(() => dir.removeUsersFromGroup("north", ["*/OU=sales/O=acl"], ...adminKey), false);
    await step(() => dir.addUsersToGroup("north", [BEN], ...adminKey), true);
    await step(() => dir.removeUsersFromGroup("sales", ["north"], ...adminKey), false);
    await step(() => dir.addUsersToGroup("sales", [BEN], ...adminKey), true);
    await step(() => dir.deleteGroup("sales", ...adminKey), false);
    const check = async () => {
      for (const [time, allowed] of steps) {
        expect([time, await verdictAt(time)]).toEqual([time, allowed]);
        expect([time, await verdictAt(time + MIN / 2)]).toEqual([time, allowed]);
        expect((await dir.wasAllowedAt("doc_change", BEN, "deals", time)).allowed).toBe(allowed);
      }
    };
    await check();
    expect(await verdictAt(Number.MAX_SAFE_INTEGER)).toBe(false);
  }, TIMEOUT);

  it("uses the same memberships for memberOfFieldGroup and the user placeholders", async () => {
    const rules: Array<[db: string, clause: object, doc: Record<string, unknown>]> = [
      ["byfield", { key: "region", op: "memberOfFieldGroup", value: "sales-{value}" }, { region: "north" }],
      ["bygroups", { key: "editors", op: "containsAny", value: "${user.groups}" }, { editors: ["sales-north"] }],
      ["bynames", { key: "editors", op: "containsAny", value: "${user.usernames}" }, { editors: ["sales-north"] }],
    ];
    for (const [dbid, clause] of rules) {
      await directory(() => dir.setDatabaseAccessPolicy(dbid, { denyDocChange: true }, ...adminKey));
      await directory(() => dir.createAccessRule({ ruleId: dbid, type: "doc_change", dbid, action: "allow", users_hashes: ["$everyone"], withfields: [clause] }, ...adminKey));
    }
    const before = clock.now();
    clock.advance(MIN);
    await directory(() => dir.addUsersToGroup("sales-north", [BEN], ...adminKey));
    const member = clock.now();
    clock.advance(MIN);
    await directory(() => dir.removeUsersFromGroup("sales-north", [BEN], ...adminKey));
    for (const [dbid, , doc] of rules) {
      const allowed: boolean[] = [];
      for (const trustedTime of [before, member, clock.now(), Number.MAX_SAFE_INTEGER]) {
        allowed.push(
          (await dir.evaluateClientAccess({ op: "doc_change", dbid, signingKey: ben.userSigningKeyPair.publicKey, trustedTime, isAuthor: false, beforeDoc: doc, afterDoc: doc })).allowed,
        );
      }
      expect([dbid, allowed]).toEqual([dbid, [false, true, false, false]]);
    }
  }, TIMEOUT);

  it("decides pushes and reads by the current members", async () => {
    await directory(() => dir.setDatabaseAccessPolicy("deals", { denyDocChange: true, denyDocRead: true }, ...adminKey));
    await directory(() => dir.createAccessRule({ ruleId: "read", type: "doc_read", dbid: "deals", action: "allow", groups: ["sales"] }, ...adminKey));
    const signingKey = ben.userSigningKeyPair.publicKey;
    const may = async (trustedTime: number) => [
      (await dir.evaluateAccessForSigningKey({ op: "doc_change", dbid: "deals", signingKey, trustedTime })).allowed,
      (await dir.evaluateAccessForSigningKey({ op: "doc_read", dbid: "deals", signingKey, trustedTime })).allowed,
    ];
    await directory(() => dir.addUsersToGroup("sales", [BEN], ...adminKey));
    const member = clock.now();
    clock.advance(MIN);
    expect(await may(clock.now())).toEqual([true, true]);
    await directory(() => dir.removeUsersFromGroup("sales", [BEN], ...adminKey));
    expect(await may(clock.now())).toEqual([false, false]);
    expect(await may(member)).toEqual([false, false]);
  }, TIMEOUT);

  it("reaches the same verdict on every device, whatever order the entries arrive in", async () => {
    await directory(() => dir.addUsersToGroup("sales", [BEN], ...adminKey));
    const id = await createDeal();
    await benWrites(id, "won");
    await stamp(db, clock.now());
    clock.advance(MIN);
    await directory(() => dir.removeUsersFromGroup("sales", [BEN], ...adminKey));
    await benWrites(id, "after");
    await stamp(db, clock.now());
    clock.advance(MIN);
    await directory(() => dir.addUsersToGroup("sales", [BEN], ...adminKey));

    const entriesOf = async (source: MindooDB) => {
      const store = source.getStore();
      return store.getEntries((await store.scanEntriesSince!(null, 100_000)).entries.map((meta) => meta.id));
    };
    const fromDirectory = await entriesOf(await tenant.openDB("directory"));
    const fromDeals = await entriesOf(db);
    const beforeGroups = fromDirectory.slice(0, setupEntries);
    const groups = fromDirectory.slice(setupEntries);
    expect(groups.length).toBeGreaterThanOrEqual(3);
    const results: unknown[] = [];
    for (const order of ["directory first", "data first", "backwards"]) {
      const device = await openTenant(new BaseMindooTenantFactory(new InMemoryContentAddressedStoreFactory(), new NodeCryptoAdapter()));
      const put = async (target: MindooDB, entries: typeof fromDeals) => {
        for (const entry of order === "backwards" ? [...entries].reverse() : entries) {
          await target.getStore().putEntries([entry]);
          await target.syncStoreChanges();
        }
      };
      const directoryDB: MindooDB = await device.openDB("directory");
      await put(directoryDB, beforeGroups);
      const deals: MindooDB = await device.openDB("deals");
      if (order === "directory first") await put(directoryDB, groups);
      else for (const entry of fromDeals) await deals.getStore().putEntries([entry]);
      if (order === "directory first") await put(deals, fromDeals);
      else await put(directoryDB, groups);
      await deals.syncStoreChanges();
      results.push([((await deals.getDocument(id)).getData() as any).stage, deals.getQuarantineLog!().length]);
    }
    expect(results).toEqual([["won", 1], ["won", 1], ["won", 1]]);
  }, TIMEOUT);

  it("judges documents again once after the update, only those that can be affected", async () => {
    const id = await createDeal();
    await directory(() => dir.addUsersToGroup("sales", [BEN], ...adminKey));
    await benWrites(id, "won");
    await stamp(db, clock.now());
    clock.advance(MIN);
    const other = await createDeal();
    await directory(() => dir.removeUsersFromGroup("sales", [BEN], ...adminKey));

    // What a version with the old rule left behind: the change refused, in every cache.
    const internals = db as any;
    const evaluate = dir.evaluateClientAccess;
    dir.evaluateClientAccess = (input: any) => evaluate.call(dir, { ...input, trustedTime: Number.MAX_SAFE_INTEGER });
    expect(await freshStage(id)).toBe("lead");
    dir.evaluateClientAccess = evaluate;
    expect(((await db.getDocument(id)).getData() as any).stage).toBe("lead");
    expect(db.getQuarantineLog!()).toHaveLength(1);
    const cursor = db.getLatestChangeCursor!();

    internals.groupVerdictRejudgePending = true;
    expect(internals.buildMetadataCheckpoint(false).groupVerdictsAtTrustedTime).toBeUndefined();
    // While the directory cannot be read nothing is lost: the next open tries again.
    const stable = dir.getGroupMembershipStableSince;
    dir.getGroupMembershipStableSince = () => Promise.reject(new Error("unavailable"));
    await internals.rejudgeGroupVerdictsOnce();
    expect(internals.groupVerdictRejudgePending).toBe(true);
    dir.getGroupMembershipStableSince = stable;
    await internals.rejudgeGroupVerdictsOnce();
    expect(internals.buildMetadataCheckpoint(false).groupVerdictsAtTrustedTime).toBe(true);

    const emitted: string[] = [];
    for await (const { doc } of db.iterateChangesSince(cursor)) emitted.push(doc.getId());
    expect(emitted).toEqual([id]);
    expect(emitted).not.toContain(other);
    expect(((await db.getDocument(id)).getData() as any).stage).toBe("won");
    expect(db.getQuarantineLog!()).toEqual([]);
  }, TIMEOUT);

  it("repairs a database cached by an older version at its next start", async () => {
    await directory(() => dir.addUsersToGroup("sales", ["CN=anna/O=acl"], ...adminKey));
    const joinedLater = await createDeal();
    await benWrites(joinedLater, "early");
    await stamp(db, clock.now());
    clock.advance(MIN);
    await directory(() => dir.addUsersToGroup("sales", [BEN], ...adminKey));
    const leftLater = await createDeal();
    await benWrites(leftLater, "won");
    await stamp(db, clock.now());
    clock.advance(MIN);
    const cutoff = clock.now();
    clock.advance(MIN);
    const untouched = await createDeal();

    // A device with a persistent cache.
    const stores = new Map<string, CreateStoreResult>();
    const memory = new InMemoryContentAddressedStoreFactory();
    const persistent: ContentAddressedStoreFactory = {
      createStore: (dbId, options) => {
        if (!stores.has(dbId)) stores.set(dbId, memory.createStore(dbId, options));
        return stores.get(dbId)!;
      },
    };
    const cache = new InMemoryLocalCacheStore();
    const start = async () => {
      const device = await openTenant(new BaseMindooTenantFactory(persistent, new NodeCryptoAdapter(), undefined, cache));
      const directoryDB: MindooDB = await device.openDB("directory");
      await directoryDB.pullChangesFrom((await tenant.openDB("directory")).getStore());
      await directoryDB.syncStoreChanges();
      return device;
    };
    const state = async (device: any, deals: MindooDB) => {
      const past: MindooDB = await device.openDB("deals", { timeTravelDate: cutoff, persistTimeTravelCache: true });
      const stageOf = async (from: MindooDB, id: string) => ((await from.getDocument(id)).getData() as any).stage;
      const found = async (text: string) => (await deals.searchText!(text)).hits.map((hit) => hit.docId);
      const summary = await deals.aggregate!({ groupBy: ["stage"], totals: { n: { op: "count", field: "stage" } } } as any);
      return {
        documents: [await stageOf(deals, leftLater), await stageOf(deals, joinedLater), await stageOf(deals, untouched)],
        past: [await stageOf(past, leftLater), await stageOf(past, joinedLater)],
        summary: summary.groups.map((group: any) => group.key[0]).filter((stage: unknown) => typeof stage === "string").sort(),
        won: await found("won"),
        early: await found("early"),
        quarantined: deals.getQuarantineLog!().map((record) => record.docId),
      };
    };

    await directory(() => dir.removeUsersFromGroup("sales", [BEN], ...adminKey));
    await directory(() => dir.addUsersToGroup("sales", [BEN], ...adminKey));
    const older = await start();
    const olderDirectory = await older.openDirectory();
    const evaluate = olderDirectory.evaluateClientAccess.bind(olderDirectory);
    // The older version refuses the change made as a member and accepts the one made before joining.
    olderDirectory.evaluateClientAccess = async (input: any) => {
      const decision = await evaluate({ ...input, trustedTime: Number.MAX_SAFE_INTEGER });
      if (input.op !== "doc_change" || input.signingKey !== ben.userSigningKeyPair.publicKey) return decision;
      return { ...decision, allowed: input.afterDoc?.stage === "early", tier: "tier1" };
    };
    let deals: MindooDB = await older.openDB("deals");
    await deals.setFulltextSetup!({ enabled: true });
    await deals.pullChangesFrom(db.getStore());
    await deals.syncStoreChanges();
    expect(await state(older, deals)).toEqual({
      documents: ["lead", "early", "lead"],
      past: ["lead", "early"],
      summary: ["early", "lead"],
      won: [],
      early: [joinedLater],
      quarantined: [leftLater],
    });
    // Its checkpoints do not carry the mark of the new rule.
    const snapshot = await older.openDB("deals", { timeTravelDate: cutoff, persistTimeTravelCache: true });
    for (const instance of [deals, snapshot] as any[]) {
      instance.groupVerdictRejudgePending = true;
      instance.cacheMetaDirty = true;
    }
    older.getCacheManager().markDirty();
    await older.disposeCacheManager();

    const updated = await start();
    deals = await updated.openDB("deals");
    expect(await state(updated, deals)).toEqual({
      documents: ["won", "lead", "lead"],
      past: ["won", "lead"],
      summary: ["lead", "won"],
      won: [leftLater],
      early: [],
      quarantined: [joinedLater],
    });
    expect((deals as any).groupVerdictRejudgePending).toBe(false);
  }, TIMEOUT);
});
