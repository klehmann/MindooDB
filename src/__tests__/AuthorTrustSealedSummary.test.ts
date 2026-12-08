/**
 * A document sealed to one recipient (`$sealed:<docId>`, e.g. internal mail or
 * a gateway draft deposited into a person's mailbox) whose author was not yet
 * trusted on the recipient's device when it arrived: once the directory sync
 * makes the author trusted, the document must reach the summary buffer (and
 * every other changefeed consumer) like any other healed document.
 *
 * Before the fix the heal purged the summary entry, then found no key for the
 * per-document sealed key id (it is only known after ingesting the entries'
 * wraps) and skipped the changeSeq bump: the document decrypted fine on
 * `getDocument`, but lists, views and queries never showed it.
 */
import {
  addPerson,
  makeTenant,
  syncAll,
  type DeviceHandle,
  type MultiDeviceFixture,
} from "./_helpers/multiDevice";
import { USER_DIRECTORY_DB_ID } from "../core/types";

async function publishUserKey(device: DeviceHandle): Promise<void> {
  await device.factory.ensureUserKeyPair!(device.user, device.password);
  device.tenant.noteUserDirectoryFetched!();
  await device.tenant.reconcileUserKeys!({ allowSelfCreate: true });
}

describe("author-trust heal of a document sealed to its recipient", () => {
  jest.setTimeout(240000);

  let fixture: MultiDeviceFixture;
  let anna: DeviceHandle;
  let ben: DeviceHandle;

  beforeEach(async () => {
    fixture = await makeTenant({ tenantId: `tenant-trust-sealed-${Math.random().toString(16).slice(2, 8)}` });
    anna = await addPerson(fixture, "anna", "laptop");
    await syncAll(fixture, "directory");
    await publishUserKey(anna);
    await syncAll(fixture, USER_DIRECTORY_DB_ID);
    // Ben joins later: his device knows the whole directory, Anna's does not know him yet.
    ben = await addPerson(fixture, "ben", "desk");
    await syncAll(fixture, "directory", [fixture.host, ben]);
    await syncAll(fixture, USER_DIRECTORY_DB_ID, [fixture.host, ben]);
  });

  it("shows the document in the summary once its author becomes trusted", async () => {
    const mailboxBen = await ben.tenant.openDB("mbox");
    const created = await mailboxBen.createDocument({
      idPrefix: "memo",
      recipients: [anna.username],
      recipientOptions: { includeSelf: false, strict: true },
      initialValues: { type: "message", subject: "From Ben", isRead: false },
    } as never);
    const docId = created.getId();

    const mailboxAnna = await anna.tenant.openDB("mbox");
    const summary = mailboxAnna.getSummaryStore!();
    await mailboxAnna.pullChangesFrom(mailboxBen.getStore());
    await mailboxAnna.syncStoreChanges();
    await summary.update();
    // Ben is not trusted on Anna's device yet: his entries are recorded as pending.
    const pending = (mailboxAnna as unknown as { pendingUntrustedAuthors: Map<string, Set<string>> }).pendingUntrustedAuthors;
    expect(pending.get(ben.user.userSigningKeyPair.publicKey as string)?.has(docId)).toBe(true);

    // A later session (Haven reloaded, the app restarted): the document's sealed key is
    // known only once its entries' wraps are read again.
    const sealed = (anna.tenant as unknown as { sealedGenerations: Map<string, unknown> }).sealedGenerations;
    const sealedIds = [...sealed.keys()].filter((id) => id.startsWith(`$sealed:${docId}`));
    expect(sealedIds.length).toBeGreaterThan(0);
    for (const id of sealedIds) sealed.delete(id);

    // The directory sync brings Ben's grant: the heal runs.
    const directoryAnna = await anna.tenant.openDB("directory");
    await directoryAnna.pullChangesFrom((await fixture.host.tenant.openDB("directory")).getStore());
    await directoryAnna.syncStoreChanges();
    await (mailboxAnna as unknown as { reconcileAuthorTrust(): Promise<void> }).reconcileAuthorTrust();

    await summary.update();
    expect((await mailboxAnna.getDocument(docId)).getData().subject).toBe("From Ben");
    await summary.update();
    const entry = (await summary.getEntries([docId])).get(docId);
    expect(entry?.fields).toMatchObject({ type: "message", subject: "From Ben" });
  });
});
