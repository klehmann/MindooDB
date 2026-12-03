import {
  addDevice,
  addPerson,
  makeTenant,
  syncAll,
  type DeviceHandle,
  type MultiDeviceFixture,
} from "./_helpers/multiDevice";
import { USER_DIRECTORY_DB_ID } from "../core/types";

/**
 * A device that receives a person's sealed documents before it holds the
 * User-Key counts them as unreadable. Once the User-Key arrives (the device is
 * approved, or the userkey document comes in the same pull), the documents must
 * appear: before, they stayed in the unreadable tally for good, because the
 * reconcile on open only follows the KeyBag fingerprint (tenant keys) and the
 * sync had already moved past their entries. In Haven this hid the roamed
 * workspaces and mail accounts of a person's other devices on a newly set up
 * phone.
 */
describe("sealed documents after the User-Key arrives", () => {
  jest.setTimeout(240000);

  let fixture: MultiDeviceFixture;
  let desktop: DeviceHandle;
  let phone: DeviceHandle;
  let dave: DeviceHandle;

  async function publishUserKey(device: DeviceHandle): Promise<void> {
    await device.factory.ensureUserKeyPair!(device.user, device.password);
    device.tenant.noteUserDirectoryFetched!();
    await device.tenant.reconcileUserKeys!({ allowSelfCreate: true });
  }

  beforeAll(async () => {
    fixture = await makeTenant({ tenantId: "tenant-sealed-after-userkey" });
    desktop = await addPerson(fixture, "carol", "desktop");
    dave = await addPerson(fixture, "dave", "laptop");
    await syncAll(fixture, "directory");
    await publishUserKey(desktop);
    await publishUserKey(dave);
    await syncAll(fixture, USER_DIRECTORY_DB_ID);
  });

  it("shows the person's sealed documents once the device can open them", async () => {
    const desktopDb = await desktop.tenant.openDB(USER_DIRECTORY_DB_ID);
    const accounts = await desktopDb.createDocument({
      idPrefix: "wks",
      recipients: [],
      initialValues: { form: "userdata", type: "mailaccounts", schemaVersion: 1 },
    });
    const docId = accounts.getId();
    // Somebody else's personal document: every member syncs it, nobody else opens it.
    const daveDb = await dave.tenant.openDB(USER_DIRECTORY_DB_ID);
    const daves = await daveDb.createDocument({
      idPrefix: "wks",
      recipients: [],
      initialValues: { form: "userdata", type: "mailaccounts", schemaVersion: 1 },
    });

    // The phone joins and syncs userdirectory while it is still waiting for
    // approval: the document arrives, but nothing can open it yet.
    phone = await addDevice(fixture, desktop, "phone");
    await syncAll(fixture, "directory");
    await phone.factory.ensureUserKeyPair!(phone.user, phone.password);
    await syncAll(fixture, USER_DIRECTORY_DB_ID);
    const phoneDb = await phone.tenant.openDB(USER_DIRECTORY_DB_ID);
    await phoneDb.syncStoreChanges();
    expect(await phoneDb.getAllDocumentIds({ idPrefix: "wks" })).not.toContain(docId);
    expect(phoneDb.getInaccessibleDocumentCount()).toBeGreaterThan(0);

    // The desktop approves the phone; the phone takes the User-Key over.
    // From here on Dave's document must be ruled out by its wrap fingerprints,
    // without an unwrap try.
    const ingest = jest.spyOn(phoneDb as unknown as { ingestSealed: (keyId: string) => Promise<void> }, "ingestSealed");
    desktop.tenant.noteUserDirectoryFetched!();
    await desktop.tenant.reconcileUserKeys!();
    const pending = (await desktop.tenant.listPendingUserKeyDevices!()).find(
      (candidate) => candidate.label === "phone",
    );
    await desktop.tenant.approveUserKeyDevice!(pending!.fingerprint);
    await syncAll(fixture, USER_DIRECTORY_DB_ID);
    phone.tenant.noteUserDirectoryFetched!();
    await phone.tenant.reconcileUserKeys!();

    // No new entry for the document itself: only the key changed.
    await phoneDb.syncStoreChanges();
    expect(ingest.mock.calls.map(([keyId]) => keyId)).not.toContain(`$sealed:${daves.getId()}`);
    ingest.mockRestore();
    expect(await phoneDb.getAllDocumentIds({ idPrefix: "wks" })).toContain(docId);
    expect((await phoneDb.getDocument(docId)).getData().type).toBe("mailaccounts");
    const stillHidden = (await phoneDb.listInaccessibleDocuments()).map((info) => info.docId);
    expect(stillHidden).not.toContain(docId);
    expect(stillHidden).toContain(daves.getId());
  });
});
