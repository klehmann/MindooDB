import {
  addPerson,
  makeTenant,
  syncAll,
  type DeviceHandle,
  type MultiDeviceFixture,
} from "./_helpers/multiDevice";
import { USER_DIRECTORY_DB_ID } from "../core/types";
import { formatCanonicalUsernameLabel } from "../core/userid/canonicalUsername";

async function publishUserKey(device: DeviceHandle): Promise<void> {
  await device.factory.ensureUserKeyPair!(device.user, device.password);
  device.tenant.noteUserDirectoryFetched!();
  await device.tenant.reconcileUserKeys!({ allowSelfCreate: true });
}

describe("recipient changes on one device at the same time", () => {
  jest.setTimeout(240000);

  let fixture: MultiDeviceFixture;
  let alice: DeviceHandle;
  let bob: DeviceHandle;
  let carol: DeviceHandle;

  beforeAll(async () => {
    fixture = await makeTenant({ tenantId: "tenant-sealed-same" });
    alice = await addPerson(fixture, "alice", "laptop");
    bob = await addPerson(fixture, "bob", "desk");
    carol = await addPerson(fixture, "carol", "phone");
    await syncAll(fixture, "directory");
    await publishUserKey(alice);
    await publishUserKey(bob);
    await publishUserKey(carol);
    await syncAll(fixture, USER_DIRECTORY_DB_ID);
  });

  it("two addRecipients on the same document, started together, both land", async () => {
    const db = await alice.tenant.openDB("same");
    const doc = await db.createDocument({ id: "group_doc", assumeUniqueId: true, recipients: [alice.username], initialValues: { title: "team" } });
    // Two parts of an app add people at once (the owner adds a colleague while the app
    // adds its gateway), each with the document it read.
    const first = await db.getDocument("group_doc");
    const second = await db.getDocument("group_doc");
    await Promise.all([db.addRecipients!(first!, [bob.username]), db.addRecipients!(second!, [carol.username])]);
    const after = await db.getDocument("group_doc");
    const labels = after!.getRecipients().map((r) => r.label);
    expect(labels).toEqual(expect.arrayContaining([formatCanonicalUsernameLabel(bob.username), formatCanonicalUsernameLabel(carol.username)]));
    void doc;
  });

  it("a recipient change and a field change, started together, both land", async () => {
    const db = await alice.tenant.openDB("same2");
    await db.createDocument({ id: "group_doc", assumeUniqueId: true, recipients: [alice.username], initialValues: { title: "team" } });
    const first = await db.getDocument("group_doc");
    const second = await db.getDocument("group_doc");
    await Promise.all([
      db.addRecipients!(first!, [bob.username]),
      db.changeDoc(second!, (draft) => {
        (draft.getData() as Record<string, unknown>).title = "operations";
      }),
    ]);
    const after = await db.getDocument("group_doc");
    expect((after!.getData() as Record<string, unknown>).title).toBe("operations");
    expect(after!.getRecipients().map((r) => r.label)).toContain(formatCanonicalUsernameLabel(bob.username));
  });
});
