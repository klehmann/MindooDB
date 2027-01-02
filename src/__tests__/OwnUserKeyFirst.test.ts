import {
  addPerson,
  IsolatedInMemoryStoreFactory,
  makeTenant,
  syncAll,
  type DeviceHandle,
  type MultiDeviceFixture,
} from "./_helpers/multiDevice";
import { BaseMindooTenantFactory } from "../core/BaseMindooTenantFactory";
import type { BaseMindooTenant } from "../core/BaseMindooTenant";
import type { BaseMindooTenantDirectory } from "../core/BaseMindooTenantDirectory";
import { DEFAULT_TENANT_KEY_ID, USER_DIRECTORY_DB_ID } from "../core/types";

describe("a person without a User-Key approves another device of their own", () => {
  jest.setTimeout(240000);

  let fixture: MultiDeviceFixture;
  let laptop: DeviceHandle;

  const syncBoth = async () => {
    await syncAll(fixture, "directory");
    await syncAll(fixture, USER_DIRECTORY_DB_ID);
  };
  /** What a device does after it pulled `userdirectory`. */
  const catchUp = async (device: DeviceHandle) => {
    device.tenant.noteUserDirectoryFetched!();
    await device.tenant.reconcileUserKeys!();
    await device.tenant.reconcileKeyDistributionsForCurrentUser!();
  };
  const join = async (label: string): Promise<DeviceHandle> => {
    const storeFactory = new IsolatedInMemoryStoreFactory();
    const factory = new BaseMindooTenantFactory(storeFactory, fixture.crypto);
    const password = `${label}-pass-123`;
    const user = await factory.createUserId("", password);
    await factory.ensureUserKeyPair!(user, password);
    const response = await laptop.tenant.approveJoinRequest(factory.createJoinRequest(user, { label }), {
      adminSigningKey: fixture.adminUser.userSigningKeyPair.privateKey,
      adminPassword: fixture.adminPassword,
      username: laptop.username,
      allowDeviceSelfGrant: true,
    });
    await (laptop.tenant as BaseMindooTenant).whenBackgroundIdle();
    const { tenant, keyBag } = await factory.joinTenant(response, { user, password });
    const device = { label, username: laptop.username, user, password, tenant, factory, storeFactory, keyBag };
    fixture.devices.push(device);
    await syncBoth();
    await catchUp(device);
    return device;
  };
  const versions = async (device: DeviceHandle) =>
    (await device.keyBag.getAllKeyVersions("doc", fixture.tenantId, DEFAULT_TENANT_KEY_ID)).length;
  const rotateDefault = async () => {
    await laptop.keyBag.createDocKey(fixture.tenantId, DEFAULT_TENANT_KEY_ID, Date.now());
    const directory = (await laptop.tenant.openDirectory()) as BaseMindooTenantDirectory;
    await directory.autoDistributeKeysToUser(
      laptop.username,
      [DEFAULT_TENANT_KEY_ID],
      fixture.adminUser.userSigningKeyPair.privateKey,
      fixture.adminPassword,
    );
    await syncBoth();
  };

  beforeEach(async () => {
    fixture = await makeTenant({ tenantId: "tenant-own-user-key-first" });
    laptop = await addPerson(fixture, "alice", "laptop");
    await syncAll(fixture, "directory");
  });

  it("lets the new device open the tenant key", async () => {
    const phone = await join("phone");
    expect(await versions(phone)).toBe(1);
  });

  it("lets a further device and both after a rotation open it, too", async () => {
    const phone = await join("phone");
    const tablet = await join("tablet");
    expect(await versions(tablet)).toBe(1);
    await catchUp(phone);
    expect(await versions(phone)).toBe(1);
    await rotateDefault();
    for (const device of [phone, tablet]) {
      await catchUp(device);
      expect(await versions(device)).toBe(2);
    }
  });
});
