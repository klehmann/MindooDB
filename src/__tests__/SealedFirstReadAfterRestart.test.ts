import { BaseMindooTenantFactory } from "../core/BaseMindooTenantFactory";
import { CacheManager } from "../core/cache/CacheManager";
import { InMemoryLocalCacheStore } from "../core/cache/LocalCacheStore";
import { USER_DIRECTORY_DB_ID, type MindooDB, type MindooTenant } from "../core/types";
import {
  addPerson,
  makeTenant,
  syncAll,
  type DeviceHandle,
  type MultiDeviceFixture,
} from "./_helpers/multiDevice";

/** Documents are read from the cache on first use (as Haven does), not all at open. */
const OPTIONS = { documentCacheConfig: { restoreToL2: true } };

async function publishUserKey(device: DeviceHandle): Promise<void> {
  await device.factory.ensureUserKeyPair!(device.user, device.password);
  device.tenant.noteUserDirectoryFetched!();
  await device.tenant.reconcileUserKeys!({ allowSelfCreate: true });
}

/**
 * Reading a cached document of a sealed key series in a fresh session, before its
 * key was unwrapped: the cached copy is still good and must be used. It used to be
 * dropped as if the access had been revoked, together with the document's entry in
 * the summary and the full-text index. Nothing brought those back: the document
 * opened fine, but queries, views and searches never showed it again.
 */
describe("first read of cached sealed documents after a restart", () => {
  jest.setTimeout(240000);

  let fixture: MultiDeviceFixture;
  let bob: DeviceHandle;
  let bobCache: InMemoryLocalCacheStore;

  beforeEach(async () => {
    bobCache = new InMemoryLocalCacheStore();
    fixture = await makeTenant({ tenantId: `tenant-sealed-first-read-${Math.random().toString(16).slice(2, 8)}` });
    bob = await addPerson(fixture, "bob", "desk");
    await syncAll(fixture, "directory");
    await publishUserKey(bob);
    await syncAll(fixture, USER_DIRECTORY_DB_ID);
  });

  async function bobSession(): Promise<MindooTenant> {
    const factory = new BaseMindooTenantFactory(bob.storeFactory, fixture.crypto, undefined, bobCache);
    const tenant = await factory.openTenant(
      fixture.tenantId,
      fixture.adminUser.userSigningKeyPair.publicKey,
      fixture.adminUser.userEncryptionKeyPair.publicKey,
      bob.user,
      bob.password,
      bob.keyBag,
    );
    await tenant.openDB(USER_DIRECTORY_DB_ID);
    await tenant.reconcileUserKeys!();
    return tenant;
  }

  async function endSession(tenant: MindooTenant): Promise<void> {
    const cm = (tenant as any).cacheManager as CacheManager | null;
    if (cm) await cm.dispose();
  }

  function abandonSession(tenant: MindooTenant): void {
    const cm = (tenant as any).cacheManager as any;
    if (!cm) return;
    cm.disposed = true;
    if (cm.timer !== null) clearTimeout(cm.timer);
    cm.timer = null;
  }

  async function listed(db: MindooDB): Promise<string[]> {
    const summary = db.getSummaryStore!();
    await summary.update();
    const ids = await db.getAllDocumentIds();
    return [...(await summary.getEntries(ids)).keys()].sort();
  }

  async function setUp() {
    const first = await bobSession();
    const db = await first.openDB("booking", OPTIONS);
    await db.setFulltextSetup!({ enabled: true });
    const group = await db.createDocument({ recipients: [bob.username], initialValues: { type: "group" } });
    const ids: string[] = [];
    for (const name of ["cut", "colour", "styling"]) {
      const doc = await db.createDocument({ groupKeyDocId: group.getId(), initialValues: { type: "service", text: `salon ${name}` } });
      ids.push(doc.getId());
    }
    const own = await db.createDocument({ recipients: [bob.username], initialValues: { type: "note", text: "salon note" } });
    ids.push(own.getId());
    ids.sort();
    expect(await listed(db)).toEqual([group.getId(), ...ids].sort());
    expect((await db.searchText!("salon")).hits.map((hit) => hit.docId).sort()).toEqual(ids);
    await endSession(first);
    return { groupId: group.getId(), ids };
  }

  it("keeps them in the summary and the full-text index", async () => {
    const { groupId, ids } = await setUp();
    for (let restart = 1; restart <= 2; restart++) {
      const tenant = await bobSession();
      const db = await tenant.openDB("booking", OPTIONS);
      // The app's lists are there first, then it reads its documents, in parallel.
      expect(await listed(db)).toEqual([groupId, ...ids].sort());
      await Promise.all(ids.map((id) => db.getDocument(id)));
      expect(await listed(db)).toEqual([groupId, ...ids].sort());
      expect((await db.searchText!("salon")).hits.map((hit) => hit.docId).sort()).toEqual(ids);
      await endSession(tenant);
    }
  });

  it("brings back once what an earlier version lost", async () => {
    const { groupId, ids } = await setUp();
    const broken = await bobSession();
    const db = await broken.openDB("booking", OPTIONS);
    await listed(db);
    const internals = db as unknown as {
      purgeMaterializedDocument(docId: string): Promise<void>;
      sealedFirstReadReemitPending: boolean;
      cacheMetaDirty: boolean;
      cacheManager: CacheManager;
    };
    for (const id of ids) await internals.purgeMaterializedDocument(id);
    expect(await listed(db)).toEqual([groupId]);
    // What the earlier version wrote: a checkpoint without the marker of the repair.
    internals.sealedFirstReadReemitPending = true;
    internals.cacheMetaDirty = true;
    internals.cacheManager.markDirty();
    await endSession(broken);

    const fixed = await bobSession();
    const again = await fixed.openDB("booking", OPTIONS);
    expect(await listed(again)).toEqual([groupId, ...ids].sort());
    expect((await again.searchText!("salon")).hits.map((hit) => hit.docId).sort()).toEqual(ids);
    const cursor = again.getLatestChangeCursor?.();
    await endSession(fixed);

    // Only once.
    const next = await bobSession();
    const db3 = await next.openDB("booking", OPTIONS);
    expect(db3.getLatestChangeCursor?.()).toEqual(cursor);
    await endSession(next);
  });
});
