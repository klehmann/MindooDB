/**
 * The other consumers of the change feed after the author-trust heal of a
 * document sealed to its recipient in a cold session (see
 * AuthorTrustSealedSummary.test.ts): views built from the summary, views built
 * from documents, views kept in SQLite, and the full-text index.
 */
import { DatabaseSync } from "node:sqlite";

import { addPerson, makeTenant, syncAll, type DeviceHandle, type MultiDeviceFixture } from "./_helpers/multiDevice";
import { USER_DIRECTORY_DB_ID, type MindooDB } from "../core/types";
import { ColumnSorting, SelectedOnly, VirtualViewFactory, type VirtualView } from "../core/indexing/virtualviews";
import { createViewLanguage } from "../core/expressions";
import { createNodeSqliteExecutor } from "../node/appendonlystores/sqlite/NodeSqliteStore";

const v = createViewLanguage<Record<string, unknown>>();

async function publishUserKey(device: DeviceHandle): Promise<void> {
  await device.factory.ensureUserKeyPair!(device.user, device.password);
  device.tenant.noteUserDirectoryFetched!();
  await device.tenant.reconcileUserKeys!({ allowSelfCreate: true });
}

async function subjects(view: VirtualView): Promise<unknown[]> {
  const nav = VirtualViewFactory.createNavigator(view).buildNavigator();
  nav.expandAll();
  const out: unknown[] = [];
  for await (const entry of nav.entriesForward(SelectedOnly.NO)) {
    if (entry.isDocument()) out.push(entry.getColumnValues().subject);
  }
  return out;
}

function messageView(db: MindooDB, useFullDocuments: boolean) {
  return VirtualViewFactory.createView()
    .addSortedColumn("subject", ColumnSorting.ASCENDING)
    .withDB("mbox", db, v.eq(v.field("type"), "message"), { useFullDocuments })
    .build();
}

describe("author-trust heal of a sealed document: views and full-text", () => {
  jest.setTimeout(240000);

  let fixture: MultiDeviceFixture;
  let anna: DeviceHandle;
  let ben: DeviceHandle;

  beforeEach(async () => {
    fixture = await makeTenant({ tenantId: `tenant-trust-consumers-${Math.random().toString(16).slice(2, 8)}` });
    anna = await addPerson(fixture, "anna", "laptop");
    await syncAll(fixture, "directory");
    await publishUserKey(anna);
    await syncAll(fixture, USER_DIRECTORY_DB_ID);
    ben = await addPerson(fixture, "ben", "desk");
    await syncAll(fixture, "directory", [fixture.host, ben]);
    await syncAll(fixture, USER_DIRECTORY_DB_ID, [fixture.host, ben]);
  });

  it("keeps the document in every view and in the full-text index", async () => {
    const mailboxBen = await ben.tenant.openDB("mbox");
    const created = await mailboxBen.createDocument({
      idPrefix: "memo",
      recipients: [anna.username],
      recipientOptions: { includeSelf: false, strict: true },
      initialValues: { type: "message", subject: "From Ben", body: "quarterly invoice" },
    } as never);
    const docId = created.getId();

    const mailboxAnna = await anna.tenant.openDB("mbox");
    await mailboxAnna.setFulltextSetup!({ enabled: true });
    await mailboxAnna.pullChangesFrom(mailboxBen.getStore());
    await mailboxAnna.syncStoreChanges();

    const fromSummary = await messageView(mailboxAnna, false);
    const fromDocuments = await messageView(mailboxAnna, true);
    const inSqlite = await messageView(mailboxAnna, false);
    await inSqlite.useSqlStorage(createNodeSqliteExecutor(new DatabaseSync(":memory:")), "mbox-messages", "v1");
    for (const view of [fromSummary, fromDocuments, inSqlite]) await view.update();
    await inSqlite.sqlSettled();
    // Built while Ben is not trusted on Anna's device yet (his entries are pending).

    // A cold session: the sealed key is known only after reading the wraps again.
    const sealed = (anna.tenant as unknown as { sealedGenerations: Map<string, unknown> }).sealedGenerations;
    for (const id of [...sealed.keys()].filter((key) => key.startsWith(`$sealed:${docId}`))) sealed.delete(id);

    // The directory sync makes Ben trusted: the heal runs.
    const directoryAnna = await anna.tenant.openDB("directory");
    await directoryAnna.pullChangesFrom((await fixture.host.tenant.openDB("directory")).getStore());
    await directoryAnna.syncStoreChanges();
    await (mailboxAnna as unknown as { reconcileAuthorTrust(): Promise<void> }).reconcileAuthorTrust();
    expect((await mailboxAnna.getDocument(docId)).getData().subject).toBe("From Ben");

    for (const view of [fromSummary, fromDocuments, inSqlite]) await view.update();
    await inSqlite.sqlSettled();
    const result = {
      summaryView: await subjects(fromSummary),
      documentsView: await subjects(fromDocuments),
      sqliteView: await subjects(inSqlite),
      fulltext: (await mailboxAnna.searchText!("quarterly")).hits.map((hit) => hit.docId),
      freshSummaryView: await subjects(await (async () => {
        const view = await messageView(mailboxAnna, false);
        await view.update();
        return view;
      })()),
    };
    expect(result).toEqual({
      summaryView: ["From Ben"],
      documentsView: ["From Ben"],
      sqliteView: ["From Ben"],
      fulltext: [docId],
      freshSummaryView: ["From Ben"],
    });
  });
  it("re-emits documents lost by the old heal once, when the checkpoint predates the fix", async () => {
    const mailboxBen = await ben.tenant.openDB("mbox");
    const created = await mailboxBen.createDocument({
      idPrefix: "memo",
      recipients: [anna.username],
      recipientOptions: { includeSelf: false, strict: true },
      initialValues: { type: "message", subject: "From Ben", body: "quarterly invoice" },
    } as never);
    const docId = created.getId();
    const mailboxAnna = await anna.tenant.openDB("mbox");
    await mailboxAnna.setFulltextSetup!({ enabled: true });
    await mailboxAnna.pullChangesFrom(mailboxBen.getStore());
    await mailboxAnna.syncStoreChanges();
    const fromSummary = await messageView(mailboxAnna, false);
    const fromDocuments = await messageView(mailboxAnna, true);
    for (const view of [fromSummary, fromDocuments]) await view.update();

    // The heal as it ran before the fix in a cold session: no key for the sealed document.
    const tenant = anna.tenant as unknown as { hasDecryptionKey(id: string): Promise<boolean> };
    const hasKey = tenant.hasDecryptionKey.bind(anna.tenant);
    tenant.hasDecryptionKey = async (id: string) => (id.startsWith(`$sealed:${docId}`) ? false : hasKey(id));
    const directoryAnna = await anna.tenant.openDB("directory");
    await directoryAnna.pullChangesFrom((await fixture.host.tenant.openDB("directory")).getStore());
    await directoryAnna.syncStoreChanges();
    await (mailboxAnna as unknown as { reconcileAuthorTrust(): Promise<void> }).reconcileAuthorTrust();
    tenant.hasDecryptionKey = hasKey;
    for (const view of [fromSummary, fromDocuments]) await view.update();
    const lost = async () => ({
      summaryView: await subjects(fromSummary),
      documentsView: await subjects(fromDocuments),
      fulltext: (await mailboxAnna.searchText!("quarterly")).hits.map((hit) => hit.docId),
    });
    expect(await lost()).toEqual({ summaryView: [], documentsView: [], fulltext: [] });

    // The next start restores a checkpoint written before the fix: the documents come back.
    const internals = mailboxAnna as unknown as {
      sealedTrustHealReemitPending: boolean;
      reconcileAuthorTrustAtOpen(): Promise<void>;
      buildMetadataCheckpoint(docStateRows: boolean): Record<string, unknown>;
    };
    internals.sealedTrustHealReemitPending = true;
    expect(internals.buildMetadataCheckpoint(false).sealedTrustHealReemitted).toBeUndefined();
    await internals.reconcileAuthorTrustAtOpen();
    expect(internals.buildMetadataCheckpoint(false).sealedTrustHealReemitted).toBe(true);
    for (const view of [fromSummary, fromDocuments]) await view.update();
    expect(await lost()).toEqual({ summaryView: ["From Ben"], documentsView: ["From Ben"], fulltext: [docId] });
  });
});
