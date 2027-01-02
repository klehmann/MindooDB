/**
 * Hashes and encrypted values of the directory are atomic strings: two that are
 * written at the same time are never merged letter by letter.
 */
import { randomBytes } from "crypto";
import { MindooValue } from "../core/values";
import { DEFAULT_TENANT_KEY_ID, USER_DIRECTORY_DB_ID, type MindooDB, type MindooDoc } from "../core/types";
import { addPerson, makeTenant, syncAll, type DeviceHandle, type MultiDeviceFixture } from "./_helpers/multiDevice";

describe("atomic fields of the directory", () => {
  let fixture: MultiDeviceFixture;
  let second: DeviceHandle;
  const key = () => fixture.adminUser.userSigningKeyPair.privateKey;
  const as = () => ({
    signingKeyPair: fixture.adminUser.userSigningKeyPair,
    signingKeyPassword: fixture.adminPassword,
  });
  const find = async (db: MindooDB, is: (data: Record<string, any>) => boolean): Promise<MindooDoc> => {
    for (const id of await db.getAllDocumentIds()) {
      const doc = await db.getDocument(id);
      if (is(doc.getData())) return doc;
    }
    throw new Error("no such document");
  };
  const isDistribution = (data: Record<string, any>) => data.type === "keydistribution";

  beforeEach(async () => {
    fixture = await makeTenant();
    second = await addPerson(fixture, "second");
    const directory = await fixture.host.tenant.openDirectory();
    await second.factory.ensureUserKeyPair!(second.user, second.password);
    await syncAll(fixture, "directory");
    second.tenant.noteUserDirectoryFetched!();
    await second.tenant.reconcileUserKeys!({ allowSelfCreate: true });
    await syncAll(fixture, USER_DIRECTORY_DB_ID);
    await directory.autoDistributeKeysToUser!(second.username, [DEFAULT_TENANT_KEY_ID], key(), fixture.adminPassword);
    await syncAll(fixture, "directory");
  }, 60_000);

  test("hashes, names and wrapped keys are atomic, other fields stay text", async () => {
    const db = await fixture.host.tenant.openDB("directory");
    const directory = await fixture.host.tenant.openDirectory();
    await directory.addUsersToGroup("team", ["CN=anna/O=t", "CN=ben/O=t"], key(), fixture.adminPassword);

    const group = await find(db, (data) => data.form === "group");
    expect(await db.getFieldType(group, ["members_hashes", 1])).toBe("atomic");
    expect(await db.getFieldType(group, ["members_encrypted", 1])).toBe("atomic");
    expect(await db.getFieldType(group, "groupName")).toBe("text");

    const grant = await find(db, (data) => data.type === "grantaccess");
    expect(await db.getFieldType(grant, "username_hash")).toBe("atomic");
    expect(await db.getFieldType(grant, "user_details_encrypted")).toBe("atomic");

    const distribution = await find(db, isDistribution);
    const [recipient, wraps] = Object.entries(distribution.getData().pushto_users_keys as Record<string, object>)[0];
    const version = Object.keys(wraps)[0];
    expect(await db.getFieldType(distribution, ["pushto_users_keys", recipient, version])).toBe("atomic");
    expect(await db.getFieldType(distribution, "pushto_users_encrypted")).toBe("atomic");
    // Reading gives plain strings.
    expect(typeof distribution.getData().pushto_users_encrypted).toBe("string");
  }, 60_000);

  test("of two long encrypted texts written at once one wins", async () => {
    const sealed = () => randomBytes(2250).toString("base64");
    const set = async (device: DeviceHandle, value: unknown) => {
      const db = await device.tenant.openDB("directory");
      await db.changeDoc(
        await find(db, isDistribution),
        (d) => {
          d.getData().pushto_users_encrypted = value;
        },
        as(),
      );
    };
    const read = async (device: DeviceHandle) =>
      (await find(await device.tenant.openDB("directory"), isDistribution)).getData().pushto_users_encrypted;

    // The field was written as text by an earlier version.
    await set(fixture.host, MindooValue.text(sealed()));
    await syncAll(fixture, "directory");
    const both = [sealed(), sealed()];
    await set(fixture.host, both[0]);
    await set(second, both[1]);
    await syncAll(fixture, "directory");
    expect(both).toContain(await read(fixture.host));
    expect(await read(second)).toBe(await read(fixture.host));
  }, 60_000);

  test("a list with text from an earlier version is read and changed like before", async () => {
    const db = await fixture.host.tenant.openDB("directory");
    const directory = await fixture.host.tenant.openDirectory();
    const names = async () =>
      (await directory.getGroupMembers("team")).map((m) => /CN=([^/]+)/i.exec(m)![1]).sort();
    await directory.addUsersToGroup("team", ["CN=anna/O=t", "CN=ben/O=t"], key(), fixture.adminPassword);
    await db.changeDoc(
      await find(db, (data) => data.form === "group"),
      (d) => {
        const data = d.getData();
        for (const field of ["members_hashes", "members_encrypted"]) {
          data[field] = (data[field] as string[]).map((entry) => MindooValue.text(entry));
        }
      },
      as(),
    );
    const group = () => find(db, (data) => data.form === "group");
    expect(await db.getFieldType(await group(), ["members_hashes", 0])).toBe("text");

    await directory.addUsersToGroup("team", ["CN=anna/O=t", "CN=carla/O=t"], key(), fixture.adminPassword);
    expect(await names()).toEqual(["anna", "ben", "carla"]);
    expect(await db.getFieldType(await group(), ["members_hashes", 0])).toBe("text");
    expect(await db.getFieldType(await group(), ["members_hashes", 2])).toBe("atomic");
    await directory.removeUsersFromGroup("team", ["CN=anna/O=t"], key(), fixture.adminPassword);
    expect(await names()).toEqual(["ben", "carla"]);
  }, 60_000);

  test("other databases are not affected", async () => {
    const db = await fixture.host.tenant.openDB("notes");
    const doc = await db.createDocument({ initialValues: { note_hash: "abc", text_encrypted: "def" } });
    expect(await db.getFieldType(doc, "note_hash")).toBe("text");
    expect(await db.getFieldType(doc, "text_encrypted")).toBe("text");
  }, 60_000);
});
