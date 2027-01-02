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
import { aclKeyDistributionDocId } from "../core/accesscontrol/types";
import { DEFAULT_TENANT_KEY_ID, USER_DIRECTORY_DB_ID } from "../core/types";
import { MindooValue } from "../core/values";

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

describe("a key handed out on two devices at once", () => {
  let fixture: MultiDeviceFixture;
  let second: DeviceHandle;

  /** People with a published User-Key, and the key for the first `n` of them. */
  async function people(count: number, n: number): Promise<string[]> {
    const names: string[] = [];
    for (let i = 0; i < count; i++) {
      const person = await addPerson(fixture, `person${i}`);
      await person.factory.ensureUserKeyPair!(person.user, person.password);
      names.push(person.username);
    }
    await syncAll(fixture, "directory");
    for (const person of fixture.devices.filter((d) => names.includes(d.username))) {
      person.tenant.noteUserDirectoryFetched!();
      await person.tenant.reconcileUserKeys!({ allowSelfCreate: true });
    }
    await syncAll(fixture, USER_DIRECTORY_DB_ID);
    for (const username of names.slice(0, n)) await share(fixture.host, username);
    await syncAll(fixture, "directory");
    return names;
  }
  async function share(device: DeviceHandle, username: string): Promise<void> {
    const directory = await device.tenant.openDirectory();
    await directory.autoDistributeKeysToUser!(
      username,
      [DEFAULT_TENANT_KEY_ID],
      fixture.adminUser.userSigningKeyPair.privateKey,
      fixture.adminPassword,
    );
  }
  async function expectRecipients(device: DeviceHandle, usernames: string[]): Promise<void> {
    const directory = await device.tenant.openDirectory();
    const view = (await directory.listKeyDistributions!()).find((v) => v.keyId === DEFAULT_TENANT_KEY_ID)!;
    expect([...(view.pushtoUsernames ?? [])].sort()).toEqual([...usernames].sort());
    expect(new Set(view.pushto_users_hashes).size).toBe(usernames.length);
    expect(Object.keys(view.pushto_users_keys)).toHaveLength(usernames.length);
  }
  /** Changes the encrypted names like a client that splices texts instead of replacing them. */
  async function spliceNames(device: DeviceHandle, usernames: string[]): Promise<void> {
    const sealed = await device.tenant.encryptPayload(
      new TextEncoder().encode(JSON.stringify(usernames)),
      DEFAULT_TENANT_KEY_ID,
    );
    const db = await device.tenant.openDB("directory");
    await db.changeDoc(
      await db.getDocument(aclKeyDistributionDocId(DEFAULT_TENANT_KEY_ID)),
      (d) => d.updateText(["pushto_users_encrypted"], Buffer.from(sealed).toString("base64")),
      { signingKeyPair: fixture.adminUser.userSigningKeyPair, signingKeyPassword: fixture.adminPassword },
    );
  }

  beforeEach(async () => {
    fixture = await makeTenant();
    second = await addPerson(fixture, "second");
  }, 60_000);

  test("keeps everybody, also when the next person comes", async () => {
    const names = await people(5, 2);
    await share(fixture.host, names[2]);
    await share(second, names[3]);
    await syncAll(fixture, "directory");
    for (const side of [fixture.host, second]) await expectRecipients(side, names.slice(0, 4));

    await share(second, names[4]);
    await syncAll(fixture, "directory");
    for (const side of [fixture.host, second]) await expectRecipients(side, names);
  }, 120_000);

  test("names that other clients mixed up are found again", async () => {
    const names = await people(4, 3);
    // Such clients also stored the names as text.
    const directoryDb = await fixture.host.tenant.openDB("directory");
    await directoryDb.changeDoc(
      await directoryDb.getDocument(aclKeyDistributionDocId(DEFAULT_TENANT_KEY_ID)),
      (d) => {
        const data = d.getData();
        data.pushto_users_encrypted = MindooValue.text(data.pushto_users_encrypted as string);
      },
      { signingKeyPair: fixture.adminUser.userSigningKeyPair, signingKeyPassword: fixture.adminPassword },
    );
    await syncAll(fixture, "directory");
    await spliceNames(fixture.host, names.slice(0, 3));
    await spliceNames(second, names.slice(0, 2));
    await syncAll(fixture, "directory");
    for (const side of [fixture.host, second]) await expectRecipients(side, names.slice(0, 3));

    await share(second, names[3]);
    await syncAll(fixture, "directory");
    for (const side of [fixture.host, second]) await expectRecipients(side, names);
    // What is stored can be read by clients that do not look anybody up.
    const db = await second.tenant.openDB("directory");
    const data = (await db.getDocument(aclKeyDistributionDocId(DEFAULT_TENANT_KEY_ID))).getData();
    const stored = await second.tenant.decryptPayload(
      new Uint8Array(Buffer.from(data.pushto_users_encrypted as string, "base64")),
      DEFAULT_TENANT_KEY_ID,
    );
    expect(JSON.parse(new TextDecoder().decode(stored)).sort()).toEqual([...names].sort());
  }, 120_000);

  test("somebody added and removed at once does not block the key", async () => {
    const names = await people(4, 2);
    await share(fixture.host, names[2]);
    const directory = await second.tenant.openDirectory();
    const pushto = [];
    for (const username of names.slice(0, 2)) {
      pushto.push((await directory.wrapKeyForUser!(DEFAULT_TENANT_KEY_ID, username))!);
    }
    const removed = (await directory.wrapKeyForUser!(DEFAULT_TENANT_KEY_ID, names[2]))!;
    await directory.publishKeyDistribution!(
      {
        v: 1,
        keyId: DEFAULT_TENANT_KEY_ID,
        keyVersions: await directory.getKeyVersionManifest!(DEFAULT_TENANT_KEY_ID),
        title: DEFAULT_TENANT_KEY_ID,
        preparedByPublicKey: fixture.adminUser.userSigningKeyPair.publicKey,
        pushto,
        pullfrom: [{ username: names[2], username_hash: removed.username_hash }],
      },
      fixture.adminUser.userSigningKeyPair.privateKey,
      fixture.adminPassword,
    );
    await syncAll(fixture, "directory");

    await share(second, names[3]);
    await syncAll(fixture, "directory");
    for (const side of [fixture.host, second]) await expectRecipients(side, [names[0], names[1], names[3]]);
  }, 120_000);

  test("handing a key to one more person leaves the entries of the others", async () => {
    const names = await people(4, 3);
    const directory = await fixture.host.tenant.openDirectory();
    const entries = async () =>
      (await directory.listKeyDistributions!()).find((v) => v.keyId === DEFAULT_TENANT_KEY_ID)!.pushto_users_keys;
    const before = JSON.parse(JSON.stringify(await entries()));
    await share(fixture.host, names[3]);
    expect(await entries()).toMatchObject(before);
  }, 120_000);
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
