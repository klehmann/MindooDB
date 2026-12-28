/**
 * docs/recovery.md §7: `getRecoveryProtectionState()` tells whether losing
 * this device would lose the User-Key — counting own devices (without rescue
 * devices), recovery contacts and the paper rescue device.
 */
import {
  addPerson,
  IsolatedInMemoryStoreFactory,
  makeTenant,
  syncAll,
  type DeviceHandle,
  type MultiDeviceFixture,
} from "./_helpers/multiDevice";
import { BaseMindooTenantFactory } from "../core/BaseMindooTenantFactory";
import type { BaseMindooTenantDirectory } from "../core/BaseMindooTenantDirectory";
import { KeyBag } from "../core/keys/KeyBag";
import { DEFAULT_TENANT_KEY_ID, PUBLIC_INFOS_KEY_ID, USER_DIRECTORY_DB_ID } from "../core/types";
import { computeRecoveryProtectionState } from "../core/recovery/recoveryProtection";

async function enrol(fixture: MultiDeviceFixture, person: DeviceHandle): Promise<void> {
  await person.factory.ensureUserKeyPair!(person.user, person.password);
  await syncAll(fixture, "directory");
  person.tenant.noteUserDirectoryFetched!();
  await person.tenant.reconcileUserKeys!({ allowSelfCreate: true });
  await syncAll(fixture, USER_DIRECTORY_DB_ID);
}

/** A second device of `existing`'s person, not yet on the grant or certified. */
async function newDevice(fixture: MultiDeviceFixture, existing: DeviceHandle, label: string): Promise<DeviceHandle> {
  const storeFactory = new IsolatedInMemoryStoreFactory();
  const factory = new BaseMindooTenantFactory(storeFactory, fixture.crypto);
  const password = `${label}-pass-123`;
  const user = await factory.createUserId(existing.user.username, password);
  const keyBag = new KeyBag(user.userEncryptionKeyPair.privateKey, password, fixture.crypto);
  for (const keyId of [PUBLIC_INFOS_KEY_ID, DEFAULT_TENANT_KEY_ID]) {
    await keyBag.set("doc", fixture.tenantId, keyId, (await fixture.host.keyBag.get("doc", fixture.tenantId, keyId))!);
  }
  const tenant = await factory.openTenant(
    fixture.tenantId,
    fixture.adminUser.userSigningKeyPair.publicKey,
    fixture.adminUser.userEncryptionKeyPair.publicKey,
    user,
    password,
    keyBag,
  );
  const handle: DeviceHandle = { label, username: existing.username, user, password, tenant, factory, storeFactory, keyBag };
  fixture.devices.push(handle);
  return handle;
}

describe("recovery protection state", () => {
  jest.setTimeout(240000);

  it("counts own devices, contacts and paper; rescue devices are no own devices", async () => {
    const fixture = await makeTenant({ tenantId: "tenant-protection-state" });
    const alice = await addPerson(fixture, "alice", "laptop");
    const bob = await addPerson(fixture, "bob", "phone");
    const carol = await addPerson(fixture, "carol", "phone");
    for (const person of [alice, bob, carol]) await enrol(fixture, person);

    const directory = (await fixture.host.tenant.openDirectory()) as BaseMindooTenantDirectory;
    await directory.setDeviceSelfGrant(
      alice.username,
      await alice.tenant.getDeviceSelfGrantPublicKey!(),
      fixture.adminUser.userSigningKeyPair.privateKey,
      fixture.adminPassword,
    );
    await syncAll(fixture, "directory");

    // One device, nothing prepared: unprotected.
    let state = await alice.tenant.getRecoveryProtectionState!();
    expect(state).toMatchObject({
      ownDevices: 1,
      selfGrant: true,
      recoveryContacts: null,
      paperRescue: null,
      protected: false,
    });

    // A paper rescue device protects, but is not counted as a device.
    await alice.tenant.createPaperRescueDevice!({ label: "sheet" });
    state = await alice.tenant.getRecoveryProtectionState!();
    expect(state).toMatchObject({ ownDevices: 1, paperRescue: "active", protected: true });
    await alice.tenant.removePaperRescueDevices!();
    state = await alice.tenant.getRecoveryProtectionState!();
    expect(state).toMatchObject({ ownDevices: 1, paperRescue: null, protected: false });

    // Recovery contacts protect while two contacts are reachable.
    await alice.tenant.setupRecoveryContacts!([bob.username, carol.username]);
    state = await alice.tenant.getRecoveryProtectionState!();
    expect(state.ownDevices).toBe(1);
    expect(state.recoveryContacts).toEqual({ status: "active", contacts: 2, reachableContacts: 2 });
    expect(state.protected).toBe(true);
    await alice.tenant.removeRecoveryContacts!();
    state = await alice.tenant.getRecoveryProtectionState!();
    expect(state).toMatchObject({ ownDevices: 1, recoveryContacts: null, protected: false });

    // A second, certified device protects.
    const tablet = await newDevice(fixture, alice, "tablet");
    await alice.tenant.issueDeviceCertificate!(
      {
        signingPublicKey: tablet.user.userSigningKeyPair.publicKey,
        encryptionPublicKey: tablet.user.userEncryptionKeyPair.publicKey,
      },
      "tablet",
    );
    await syncAll(fixture, USER_DIRECTORY_DB_ID);
    state = await alice.tenant.getRecoveryProtectionState!();
    expect(state).toMatchObject({ ownDevices: 2, protected: true });

    // Withdrawing the certificate takes the tablet out again.
    const fingerprint = (await alice.tenant.listOwnDeviceCertificates!())[0].fingerprint;
    await alice.tenant.revokeOwnDeviceCertificate!(fingerprint);
    state = await alice.tenant.getRecoveryProtectionState!();
    expect(state).toMatchObject({ ownDevices: 1, protected: false });
  });

  it("needs enough reachable contacts and an active rescue device", async () => {
    const base = {
      userKeys: { listOwnDevicesHoldingUserKey: async () => [{ fingerprint: "a", signingPublicKey: "KEY-A", encryptionPublicKey: "ENC-A" }] },
      selfGrant: async () => true,
      paperRecords: async () => [],
      paperStatus: async () => null,
    };
    const setup = {
      docId: "rcv_x",
      payload: {
        threshold: 2,
        contacts: [{ username: "bob" }, { username: "carol" }, { username: "dave" }],
        rescueDevice: { signingPublicKey: "RESCUE" },
      },
    } as never;
    const directory = (active: string[]) => ({
      getUserGrantOverview: async (username: string) =>
        ({ details: null, activeDevices: active.includes(username) ? [{}] : [], revokedDevices: [] }) as never,
    });

    let state = await computeRecoveryProtectionState({
      ...base,
      directory: directory(["bob"]),
      contactsSetup: async () => setup,
      contactsStatus: async () => "active",
    });
    expect(state.recoveryContacts).toEqual({ status: "active", contacts: 3, reachableContacts: 1 });
    expect(state.protected).toBe(false);

    state = await computeRecoveryProtectionState({
      ...base,
      directory: directory(["bob", "dave"]),
      contactsSetup: async () => setup,
      contactsStatus: async () => "waiting-for-admin",
    });
    expect(state.protected).toBe(false);

    state = await computeRecoveryProtectionState({
      ...base,
      directory: directory(["bob", "dave"]),
      contactsSetup: async () => setup,
      contactsStatus: async () => "active",
    });
    expect(state.protected).toBe(true);
  });
});
