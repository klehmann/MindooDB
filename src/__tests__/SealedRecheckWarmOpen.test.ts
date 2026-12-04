import { BaseMindooTenantFactory } from "../core/BaseMindooTenantFactory";
import { CacheManager } from "../core/cache/CacheManager";
import { InMemoryLocalCacheStore } from "../core/cache/LocalCacheStore";
import { USER_DIRECTORY_DB_ID, type MindooTenant } from "../core/types";
import {
  addPerson,
  makeTenant,
  syncAll,
  type DeviceHandle,
  type MultiDeviceFixture,
} from "./_helpers/multiDevice";

async function publishUserKey(device: DeviceHandle): Promise<void> {
  await device.factory.ensureUserKeyPair!(device.user, device.password);
  device.tenant.noteUserDirectoryFetched!();
  await device.tenant.reconcileUserKeys!({ allowSelfCreate: true });
}

/**
 * A warm open of `userdirectory` whose cache holds unreadable sealed documents
 * (here: another person's personal document). The re-check of those documents
 * resolves the User-Key, which opens `userdirectory`: run from the open-time
 * sync it waited for the very open that waited for it, and the database never
 * opened (Haven's database browser and sync hung on an iPhone).
 */
describe("re-check of unreadable sealed documents on a warm open", () => {
  jest.setTimeout(120000);

  let fixture: MultiDeviceFixture;
  let alice: DeviceHandle;
  let bob: DeviceHandle;
  const bobCache = new InMemoryLocalCacheStore();

  beforeAll(async () => {
    fixture = await makeTenant({ tenantId: "tenant-sealed-recheck-warm-open" });
    alice = await addPerson(fixture, "alice", "laptop");
    bob = await addPerson(fixture, "bob", "desk");
    await syncAll(fixture, "directory");
    await publishUserKey(alice);
    await publishUserKey(bob);
    await syncAll(fixture, USER_DIRECTORY_DB_ID);
  });

  async function bobSession(): Promise<MindooTenant> {
    const factory = new BaseMindooTenantFactory(bob.storeFactory, fixture.crypto, undefined, bobCache);
    return factory.openTenant(
      fixture.tenantId,
      fixture.adminUser.userSigningKeyPair.publicKey,
      fixture.adminUser.userEncryptionKeyPair.publicKey,
      bob.user,
      bob.password,
      bob.keyBag,
    );
  }

  async function endSession(tenant: MindooTenant): Promise<void> {
    const cm = (tenant as unknown as { cacheManager: CacheManager | null }).cacheManager;
    if (cm) await cm.dispose();
  }

  function withinSeconds<T>(promise: Promise<T>, seconds: number, what: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what} did not finish within ${seconds} s`)), seconds * 1000);
      }),
    ]).finally(() => clearTimeout(timer));
  }

  it("opens userdirectory from a cache that counts unreadable sealed documents", async () => {
    // Alice's personal document reaches Bob's store; Bob can never open it.
    const aliceDb = await alice.tenant.openDB(USER_DIRECTORY_DB_ID);
    const alices = await aliceDb.createDocument({
      idPrefix: "wks",
      recipients: [],
      initialValues: { form: "userdata", type: "mailaccounts", schemaVersion: 1 },
    });
    await syncAll(fixture, USER_DIRECTORY_DB_ID);

    // First session: the document is counted as unreadable, the cache keeps the count.
    const first = await bobSession();
    const firstDb = await first.openDB(USER_DIRECTORY_DB_ID);
    await firstDb.syncStoreChanges();
    expect((await firstDb.listInaccessibleDocuments()).map((info) => info.docId)).toContain(alices.getId());
    await endSession(first);

    // Second session opens from that cache.
    // As in Haven, the session already counts userdirectory as fetched (it
    // was pulled before this open), so resolving the User-Key opens it.
    const second = await bobSession();
    second.noteUserDirectoryFetched!();
    const secondDb = await withinSeconds(second.openDB(USER_DIRECTORY_DB_ID), 20, "openDB(userdirectory)");
    await withinSeconds(second.reconcileUserKeys!(), 20, "reconcileUserKeys");
    await withinSeconds(secondDb.syncStoreChanges(), 20, "syncStoreChanges");
    expect((await secondDb.listInaccessibleDocuments()).map((info) => info.docId)).toContain(alices.getId());
    await endSession(second);
  });
});
