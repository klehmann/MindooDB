/**
 * What a stolen device of a person can do to the administrator key in parts
 * and to rescue devices (docs/userkeys.md §12.8, §13.4). The host stamps
 * receipts like a server, because they date what the device wrote.
 */
import type { BaseMindooTenantDirectory } from "../core/BaseMindooTenantDirectory";
import { KeyBag } from "../core/keys/KeyBag";
import { BaseMindooTenantFactory } from "../core/BaseMindooTenantFactory";
import { DEFAULT_TENANT_KEY_ID, PUBLIC_INFOS_KEY_ID, USER_DIRECTORY_DB_ID } from "../core/types";
import {
  addDevice,
  addPerson,
  IsolatedInMemoryStoreFactory,
  makeTenant,
  revokeDevice,
  syncAll,
  type DeviceHandle,
  type MultiDeviceFixture,
} from "./_helpers/multiDevice";
import { createTestWitness } from "./_helpers/witnessingStore";

describe("a stolen device of a person", () => {
  let fixture: MultiDeviceFixture;
  let phone: DeviceHandle;
  jest.setTimeout(240000);

  const sync = async () => {
    for (const db of ["directory", USER_DIRECTORY_DB_ID]) {
      for (const device of [...fixture.devices, ...fixture.devices]) await syncAll(fixture, db, [fixture.host, device]);
    }
  };
  const share = (devices?: string[]) =>
    phone.tenant.shareAdminKey!({ admin: fixture.adminUser, adminPassword: fixture.adminPassword, ...(devices ? { devices } : {}) });

  /** Certified by `by`, as somebody does who has that device. */
  async function certified(by: DeviceHandle, label: string): Promise<DeviceHandle> {
    const storeFactory = new IsolatedInMemoryStoreFactory();
    const factory = new BaseMindooTenantFactory(storeFactory, fixture.crypto);
    const password = `${label}-pass-123`;
    const user = await factory.createUserId(by.user.username, password);
    const keyBag = new KeyBag(user.userEncryptionKeyPair.privateKey, password, fixture.crypto);
    for (const keyId of [PUBLIC_INFOS_KEY_ID, DEFAULT_TENANT_KEY_ID]) {
      await keyBag.set("doc", fixture.tenantId, keyId, (await fixture.host.keyBag.get("doc", fixture.tenantId, keyId))!);
    }
    const { publicKey: signing } = fixture.adminUser.userSigningKeyPair;
    const { publicKey: encryption } = fixture.adminUser.userEncryptionKeyPair;
    const tenant = await factory.openTenant(fixture.tenantId, signing, encryption, user, password, keyBag);
    const device: DeviceHandle = { label, username: by.username, user, password, tenant, factory, storeFactory, keyBag };
    fixture.devices.push(device);
    const keys = {
      signingPublicKey: user.userSigningKeyPair.publicKey,
      encryptionPublicKey: user.userEncryptionKeyPair.publicKey,
    };
    await by.tenant.issueDeviceCertificate!(keys, label);
    await sync();
    tenant.noteUserDirectoryFetched!();
    await tenant.reconcileUserKeys!();
    await sync();
    return device;
  }

  beforeEach(async () => {
    const witness = await createTestWitness();
    fixture = await makeTenant({ tenantId: "tenant-stolen-device", witness });
    const directory = (await fixture.host.tenant.openDirectory()) as BaseMindooTenantDirectory;
    const { privateKey } = fixture.adminUser.userSigningKeyPair;
    await directory.addTrustedWitness!({ witnessPublicKey: witness.publicKeyPem }, privateKey, fixture.adminPassword);
    phone = await addPerson(fixture, "carol", "phone");
    await phone.factory.ensureUserKeyPair!(phone.user, phone.password);
    await sync();
    phone.tenant.noteUserDirectoryFetched!();
    await phone.tenant.reconcileUserKeys!({ allowSelfCreate: true });
    const selfGrant = await phone.tenant.getDeviceSelfGrantPublicKey!();
    await directory.setDeviceSelfGrant(phone.username, selfGrant, privateKey, fixture.adminPassword);
    await sync();
  });

  test("cannot redirect the answer to a request of another device", async () => {
    const [stolen, laptop] = [await certified(phone, "tablet"), await certified(phone, "laptop")];
    const { docId } = await share();
    await sync();
    const asked = await phone.tenant.requestAdminKeyPart!(docId, "Let Ben in");
    await sync();
    expect(await laptop.tenant.listAdminKeyPartRequests!()).toHaveLength(1);
    const db = await stolen.tenant.openDB(USER_DIRECTORY_DB_ID);
    await db.changeDoc(await db.getDocument(asked.id), (doc) => {
      doc.getData().answerTo = stolen.user.userEncryptionKeyPair.publicKey;
    });
    await sync();
    expect(await laptop.tenant.listAdminKeyPartRequests!()).toEqual([]);
    await expect(laptop.tenant.answerAdminKeyPartRequest!(asked.id, true)).rejects.toMatchObject({ code: "no-request" });
  });

  test("gets no part for devices it has added", async () => {
    const [stolen, laptop] = [await certified(phone, "tablet"), await certified(phone, "laptop")];
    const one = await certified(stolen, "phone 1");
    await certified(one, "phone 2");
    expect((await share()).holders).toHaveLength(5);
    await sync();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await revokeDevice(fixture, phone.username, stolen.user.userSigningKeyPair.publicKey);
    await sync();
    const error = await share().catch((e) => e);
    expect(error).toMatchObject({ code: "doubtful-devices" });
    expect(error.devices.map((d: { label: string }) => d.label).sort()).toEqual(["phone 1", "phone 2"]);
    const own = await phone.tenant.getUserKeyManager().listOwnDevicesHoldingUserKey();
    const known = own.filter((d) => ["phone", "laptop"].includes(d.label ?? "") || d.signingPublicKey === phone.user.userSigningKeyPair.publicKey);
    const { holders, docId } = await share(known.map((d) => d.fingerprint));
    expect(holders).toHaveLength(2);
    await sync();
    expect(await laptop.tenant.getOwnAdminKeyPart!(docId)).not.toBeNull();
    expect(await one.tenant.getOwnAdminKeyPart!(docId)).toBeNull();
  });

  test.each(["admin", "person"])("a sheet it had printed is withdrawn with the next one (removed by the %s)", async (by) => {
    const lost = await certified(phone, "tablet");
    // It has the receipts of everything. A device does not get those for what it wrote itself here.
    const { tenant: laptop } = await certified(phone, "laptop");
    const old = await lost.tenant.createPaperRescueDevice!({ label: "sheet" });
    await sync();
    await new Promise((resolve) => setTimeout(resolve, 20));
    if (by === "admin") await revokeDevice(fixture, phone.username, lost.user.userSigningKeyPair.publicKey);
    else {
      const certificate = (await phone.tenant.listOwnDeviceCertificates!()).find((c) => c.certificate.label === "tablet");
      await phone.tenant.revokeOwnDeviceCertificate!(certificate!.fingerprint);
    }
    await sync();
    expect((await laptop.listPaperRescueDevices!()).map((r) => r.docId)).toEqual([old.docId]);
    expect(await laptop.listRescueDeviceSigningKeys!()).toHaveLength(1);
    const next = await laptop.createPaperRescueDevice!({ label: "sheet" });
    const prints = (await laptop.listOwnDeviceCertificates!()).map((c) => c.fingerprint);
    expect(prints).toContain(next.rescueSigningKeyFingerprint);
    expect(prints).not.toContain(old.rescueSigningKeyFingerprint);
    expect(await laptop.removePaperRescueDevices!()).toBe(1);
  });

  test("devices it has added can be removed after it", async () => {
    // An admin let both the phone and the laptop in, so that the person has one left on the grant.
    const laptop = await addDevice(fixture, phone, "laptop");
    await sync();
    const pending = await phone.tenant.listPendingUserKeyDevices!();
    for (const { fingerprint } of pending) await phone.tenant.approveUserKeyDevice!(fingerprint);
    await sync();
    laptop.tenant.noteUserDirectoryFetched!();
    await laptop.tenant.reconcileUserKeys!();
    const added = await certified(phone, "unknown");
    await new Promise((resolve) => setTimeout(resolve, 20));
    await revokeDevice(fixture, phone.username, phone.user.userSigningKeyPair.publicKey);
    await sync();
    const labels = async () => (await laptop.tenant.listOwnDeviceCertificates!()).map((c) => c.certificate.label).sort();
    expect(await labels()).toEqual(["unknown"]);
    const { fingerprint } = (await laptop.tenant.listOwnDeviceCertificates!()).find((c) => c.certificate.label === "unknown")!;
    await laptop.tenant.revokeOwnDeviceCertificate!(fingerprint);
    await sync();
    expect(await labels()).toEqual([]);
    const directory = (await fixture.host.tenant.openDirectory()) as BaseMindooTenantDirectory;
    expect(await directory.resolveSignerToGrant(added.user.userSigningKeyPair.publicKey, Number.MAX_SAFE_INTEGER)).toBeFalsy();
  });
});
