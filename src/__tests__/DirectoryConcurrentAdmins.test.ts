/**
 * Directory documents that are changed or read on devices with a different
 * history: groups changed by two administrators at once, and the name behind a
 * device that was removed before the reading device was set up.
 */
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

const name = (fixture: MultiDeviceFixture, cn: string) => `CN=${cn}/O=${fixture.tenantId}`;

async function groupCalls(fixture: MultiDeviceFixture, device: DeviceHandle) {
  const directory = await device.tenant.openDirectory();
  const key = fixture.adminUser.userSigningKeyPair.privateKey;
  return {
    add: (...people: string[]) =>
      directory.addUsersToGroup("team", people.map((p) => name(fixture, p)), key, fixture.adminPassword),
    remove: (...people: string[]) =>
      directory.removeUsersFromGroup("team", people.map((p) => name(fixture, p)), key, fixture.adminPassword),
    members: async () =>
      (await directory.getGroupMembers("team")).map((m) => /CN=([^/]+)/i.exec(m)![1]).sort(),
    data: async () => {
      const db = await device.tenant.openDB("directory");
      for (const id of await db.getAllDocumentIds()) {
        const data = (await db.getDocument(id)).getData();
        if (data.form === "group") return data as { members_hashes: string[]; members_encrypted: string[] };
      }
      throw new Error("no group document");
    },
  };
}

describe("groups changed on two devices at once", () => {
  let fixture: MultiDeviceFixture;
  let second: DeviceHandle;

  beforeEach(async () => {
    fixture = await makeTenant();
    second = await addPerson(fixture, "second");
    await (await groupCalls(fixture, fixture.host)).add("anna", "ben");
    await syncAll(fixture, "directory");
  }, 60_000);

  test("keeps everybody who was added", async () => {
    const a = await groupCalls(fixture, fixture.host);
    const b = await groupCalls(fixture, second);
    await a.add("carla");
    await b.add("dora", "emil");
    await syncAll(fixture, "directory");

    for (const side of [a, b]) {
      expect(await side.members()).toEqual(["anna", "ben", "carla", "dora", "emil"]);
      const data = await side.data();
      expect(data.members_hashes).toHaveLength(5);
      expect(data.members_encrypted).toHaveLength(5);
    }
  }, 60_000);

  test("an addition survives a removal made at the same time", async () => {
    const a = await groupCalls(fixture, fixture.host);
    const b = await groupCalls(fixture, second);
    await a.remove("anna");
    await b.add("carla");
    await syncAll(fixture, "directory");

    for (const side of [a, b]) {
      expect(await side.members()).toEqual(["ben", "carla"]);
      expect((await side.data()).members_hashes).toHaveLength(2);
    }
  }, 60_000);

  test("somebody added twice is removed completely", async () => {
    const a = await groupCalls(fixture, fixture.host);
    const b = await groupCalls(fixture, second);
    await a.add("carla");
    await b.add("carla");
    await syncAll(fixture, "directory");
    expect(await a.members()).toEqual(["anna", "ben", "carla"]);

    await a.remove("carla");
    await syncAll(fixture, "directory");
    for (const side of [a, b]) {
      expect(await side.members()).toEqual(["anna", "ben"]);
      const data = await side.data();
      expect(data.members_hashes).toHaveLength(2);
      expect(data.members_encrypted).toHaveLength(2);
    }
  }, 60_000);

  test("removing takes the right name when the two lists differ in order", async () => {
    const a = await groupCalls(fixture, fixture.host);
    const db = await fixture.host.tenant.openDB("directory");
    for (const id of await db.getAllDocumentIds()) {
      const doc = await db.getDocument(id);
      if (doc.getData().form !== "group") continue;
      await db.changeDoc(
        doc,
        (d) => {
          const list = d.getData().members_encrypted as string[];
          list.push(list.shift()!);
        },
        {
          signingKeyPair: fixture.adminUser.userSigningKeyPair,
          signingKeyPassword: fixture.adminPassword,
        },
      );
    }
    await a.remove("anna");
    expect(await a.members()).toEqual(["ben"]);
  }, 60_000);

  test("adding one person to a large group writes little", async () => {
    const a = await groupCalls(fixture, fixture.host);
    await a.add(...Array.from({ length: 60 }, (_, i) => `person${i}`));
    const store = (await fixture.host.tenant.openDB("directory")).getStore();
    const before = new Set((await store.findNewEntries([])).map((e) => e.id));
    await a.add("last");
    const added = (await store.findNewEntries([])).filter((e) => !before.has(e.id)).map((e) => e.id);
    const size = (await store.getEntries(added)).reduce((sum, e) => sum + e.encryptedData.length, 0);
    expect(size).toBeLessThan(3_000);
  }, 60_000);
});

test("a device set up later knows the name behind a removed device", async () => {
  // With receipts, so that the grant and its revocation have different times.
  const fixture = await makeTenant({ witness: await createTestWitness() });
  const laptop = await addPerson(fixture, "anna");
  const phone = await addDevice(fixture, laptop, "phone");
  await syncAll(fixture, "directory");
  await new Promise((resolve) => setTimeout(resolve, 20));
  const whileActive = Date.now();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const removed = laptop.user.userSigningKeyPair.publicKey;
  await revokeDevice(fixture, laptop.username, removed);
  const late = await addPerson(fixture, "ben");
  await syncAll(fixture, "directory");

  // What rules with ${user.username} compare with.
  const namesAt = async (device: DeviceHandle, trustedTime = Number.MAX_SAFE_INTEGER): Promise<string[]> => {
    const directory = (await device.tenant.openDirectory()) as any;
    const node = await directory.getDirectoryStateAt(trustedTime);
    return (await directory.identitySetForSigningKey(removed, node, { trustedTime })).usernames;
  };
  for (const device of [fixture.host, phone, late]) {
    const names = (await namesAt(device, whileActive)).map((n) => n.toLowerCase());
    expect(names).toContain(name(fixture, "anna").toLowerCase());
    // The removed device itself speaks for nobody any more.
    expect(await namesAt(device)).toEqual([]);
  }
}, 60_000);
