import {
  addDevice,
  addPerson,
  makeTenant,
  revokeDevice,
  syncAll,
  type DeviceHandle,
  type MultiDeviceFixture,
} from "./_helpers/multiDevice";
import { createTestWitness } from "./_helpers/witnessingStore";
import { USER_DIRECTORY_DB_ID } from "../core/types";

/**
 * docs/userkeys.md §9.3: a User-Key document stays the person's when the admin
 * later revokes the device that created it, as long as a trusted witness
 * received the create before.
 */

const pause = () => new Promise((resolve) => setTimeout(resolve, 20));

async function setup(tenantId: string, trustWitness = true) {
  const witness = await createTestWitness();
  const fixture = await makeTenant({ tenantId, witness });
  if (trustWitness) {
    const directory = await fixture.host.tenant.openDirectory();
    await directory.addTrustedWitness!(
      { witnessPublicKey: witness.publicKeyPem },
      fixture.adminUser.userSigningKeyPair.privateKey,
      fixture.adminPassword,
    );
  }
  const laptop = await addPerson(fixture, "alice", "laptop");
  const phone = await addDevice(fixture, laptop, "phone");
  await pause();
  return { fixture, laptop, phone };
}

/** Everything goes through the host, so every other device gets the receipts. */
async function syncWith(fixture: MultiDeviceFixture, device: DeviceHandle): Promise<void> {
  await syncAll(fixture, "directory", [fixture.host, device]);
  await syncAll(fixture, USER_DIRECTORY_DB_ID, [fixture.host, device]);
}

async function createUserKey(fixture: MultiDeviceFixture, device: DeviceHandle): Promise<void> {
  await device.factory.ensureUserKeyPair!(device.user, device.password);
  await syncWith(fixture, device);
  device.tenant.noteUserDirectoryFetched!();
  await device.tenant.reconcileUserKeys!({ allowSelfCreate: true });
}

const published = async (device: DeviceHandle, username: string) =>
  (await device.tenant.getUserKeyManager().publishedUserKeyFor(username))?.publicKey;

describe("User-Key document of a revoked device", () => {
  jest.setTimeout(180000);

  it("is still found by others and by the person's remaining devices", async () => {
    const { fixture, laptop, phone } = await setup("tenant-creator-revoked");
    await createUserKey(fixture, laptop);
    await syncWith(fixture, laptop);
    await syncWith(fixture, phone);
    const key = laptop.user.userKeyPair!.publicKey;
    expect(await published(fixture.host, laptop.username)).toBe(key);
    expect(await published(phone, laptop.username)).toBe(key);

    await pause();
    await revokeDevice(fixture, laptop.username, laptop.user.userSigningKeyPair.publicKey);
    await syncWith(fixture, phone);
    expect(await published(fixture.host, laptop.username)).toBe(key);
    expect(await published(phone, laptop.username)).toBe(key);
  });

  it("is also found by a device that is set up after the revocation", async () => {
    const { fixture, laptop } = await setup("tenant-creator-revoked-fresh");
    await createUserKey(fixture, laptop);
    await laptop.tenant.rotateUserKey!();
    await syncWith(fixture, laptop);
    await pause();
    await revokeDevice(fixture, laptop.username, laptop.user.userSigningKeyPair.publicKey);
    const bob = await addPerson(fixture, "bob", "desk");
    await syncWith(fixture, bob);
    const key = await published(laptop, laptop.username);
    expect(key).toBeDefined();
    expect(await published(bob, laptop.username)).toBe(key);
  });

  it("is not found by a new device when the create reached the server after the revocation", async () => {
    const { fixture, laptop } = await setup("tenant-creator-revoked-late-fresh");
    await createUserKey(fixture, laptop);
    await revokeDevice(fixture, laptop.username, laptop.user.userSigningKeyPair.publicKey);
    await pause();
    await syncAll(fixture, USER_DIRECTORY_DB_ID, [laptop, fixture.host]);
    const bob = await addPerson(fixture, "bob", "desk");
    await syncWith(fixture, bob);
    expect(await published(bob, laptop.username)).toBeUndefined();
  });

  it("does not count when the create reached the server after the revocation", async () => {
    const { fixture, laptop } = await setup("tenant-creator-revoked-late");
    await createUserKey(fixture, laptop);
    await revokeDevice(fixture, laptop.username, laptop.user.userSigningKeyPair.publicKey);
    await pause();
    await syncAll(fixture, USER_DIRECTORY_DB_ID, [laptop, fixture.host]);
    expect(await published(fixture.host, laptop.username)).toBeUndefined();
  });

  it("does not count with a receipt of a witness nobody trusts", async () => {
    const { fixture, laptop } = await setup("tenant-creator-revoked-untrusted", false);
    await createUserKey(fixture, laptop);
    await syncWith(fixture, laptop);
    await pause();
    await revokeDevice(fixture, laptop.username, laptop.user.userSigningKeyPair.publicKey);
    expect(await published(fixture.host, laptop.username)).toBeUndefined();
  });
});
