/**
 * The Cloudflare host under `wrangler dev` with clients that go away or
 * never signed in: the transfer budget of the database has to stay usable.
 *
 * Opt-in because it needs wrangler/workerd:
 *   MINDOODB_CLOUDFLARE_TESTS=1 WRANGLER_BIN=/path/to/wrangler pnpm test CloudflareTransferBudget
 */

import http from "http";

import { tokenFor } from "./_helpers/eventStreamScenario";
import { IsolatedInMemoryStoreFactory } from "./_helpers/multiDevice";
import { findWrangler, startCloudflareWorker, type RunningWorker } from "./_helpers/cloudflareWorker";
import { BaseMindooTenantFactory } from "../core/BaseMindooTenantFactory";
import { BINARY_PUT_ENTRIES_FORMAT, encodeBinaryEntryMessage } from "../core/appendonlystores/network/binaryEntryFraming";
import { NodeCryptoAdapter } from "../node/crypto/NodeCryptoAdapter";
import { StoreKind } from "../core/types";

const enabled = process.env.MINDOODB_CLOUDFLARE_TESTS === "1" && findWrangler() !== null;
const describeWorker = enabled ? describe : describe.skip;

const PASSWORD = "cf-pass";
const ATTACHMENT_BYTES = 12 * 1024 * 1024;

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A request whose response is not read until {@link Transfer.read}. */
interface Transfer {
  status?: number;
  read(): Promise<number>;
  drop(): void;
}

const transfers: Transfer[] = [];

function open(url: string, headers: Record<string, string | number>, body: Uint8Array): Transfer {
  let answered!: (response: http.IncomingMessage) => void;
  const response = new Promise<http.IncomingMessage>((resolve) => (answered = resolve));
  const request = http.request(url, { method: "POST", agent: false, headers }, (incoming) => {
    incoming.on("error", () => undefined);
    transfer.status = incoming.statusCode;
    answered(incoming);
  });
  request.on("error", () => undefined);
  request.write(body);
  if (Number(headers["content-length"]) === body.byteLength) request.end();
  const transfer: Transfer = {
    read: async () => {
      let size = 0;
      for await (const chunk of await response) size += (chunk as Buffer).byteLength;
      return size;
    },
    drop: () => request.destroy(),
  };
  transfers.push(transfer);
  return transfer;
}

describeWorker("MindooDB server on Cloudflare: transfer budget", () => {
  jest.setTimeout(180_000);

  let worker: RunningWorker;
  let syncUrl: string;
  let token: string;
  let attachmentIds: string[];
  let docIds: string[];

  beforeAll(async () => {
    const crypto = new NodeCryptoAdapter();
    const factory = new BaseMindooTenantFactory(new IsolatedInMemoryStoreFactory(), crypto);
    const globals = globalThis as { __MINDOODB_PBKDF2_ITERATIONS?: number };
    globals.__MINDOODB_PBKDF2_ITERATIONS = 100_000;
    const serverIdentity = await factory.createUserId("CN=cf-test-server", PASSWORD);
    delete globals.__MINDOODB_PBKDF2_ITERATIONS;
    const sysadmin = await factory.createUserId("cn=sysadmin/o=cf-test", PASSWORD);
    worker = await startCloudflareWorker({ serverIdentity, serverPassword: PASSWORD, systemAdmin: sysadmin });

    const tenantId = `cf-mem-${Date.now().toString(16)}`;
    const adminUser = await factory.createUserId(`cn=admin/o=${tenantId}`, PASSWORD);
    const appUser = await factory.createUserId(`cn=user/o=${tenantId}`, PASSWORD);
    await factory.ensureUserKeyPair(appUser, PASSWORD);
    const { tenant } = await factory.createTenant({
      tenantId,
      adminUser,
      adminPassword: PASSWORD,
      appUser,
      userPassword: PASSWORD,
    });
    tenant.noteUserDirectoryFetched!();
    await tenant.reconcileUserKeys!({ allowSelfCreate: true });
    await tenant.publishToServer(worker.baseUrl, {
      systemAdminUser: sysadmin,
      systemAdminPassword: PASSWORD,
      adminUsername: adminUser.username,
    });
    const directory = await tenant.openDB("directory", { adminOnlyDb: true });
    await directory.pushChangesTo(await tenant.connectToServer(worker.baseUrl, "directory"), {
      networkAuthOverride: { user: adminUser, password: PASSWORD },
    });

    const notes = await tenant.openDB("notes");
    const doc = await notes.createDocument();
    await notes.changeDoc(doc, async (d) => {
      await d.addAttachment(new Uint8Array(ATTACHMENT_BYTES), "photo.jpg", "image/jpeg");
    });
    await notes.pushChangesTo(await tenant.connectToServer(worker.baseUrl, "notes"));
    const local = notes.getAttachmentStore();
    attachmentIds = await local.getAllIds();
    const remote = await tenant.connectToServer(worker.baseUrl, "notes", StoreKind.attachments);
    for (let i = 0; i < attachmentIds.length; i += 12) {
      await remote.putEntries(await local.getEntries(attachmentIds.slice(i, i + 12)));
    }
    docIds = await notes.getStore().getAllIds();

    syncUrl = `${worker.baseUrl}/${tenantId}/sync`;
    token = await tokenFor(worker.baseUrl, tenantId, appUser, PASSWORD);
  });

  afterAll(async () => {
    await worker?.stop();
  });

  afterEach(() => {
    for (const transfer of transfers.splice(0)) transfer.drop();
  });

  const fetchEntries = (kind: "docs" | "attachments", ids: string[]) => {
    const body = new TextEncoder().encode(JSON.stringify({ dbId: "notes", ids }));
    return open(
      `${syncUrl}/${kind}/getEntriesBinary`,
      { authorization: `Bearer ${token}`, "content-type": "application/json", "content-length": body.byteLength },
      body,
    );
  };

  /** Whether documents, which share the budget, are still served. */
  const documentsAnswer = async (ms: number) => {
    const document = fetchEntries("docs", docIds);
    const status = await Promise.race([document.read().then(() => document.status), pause(ms).then(() => "blocked")]);
    document.drop();
    return status;
  };

  test("uploads without a sign-in take no room", async () => {
    const start = encodeBinaryEntryMessage({ header: { format: BINARY_PUT_ENTRIES_FORMAT, dbId: "notes" }, entries: [] });
    const uploads = Array.from({ length: 8 }, () =>
      open(
        `${syncUrl}/docs/putEntriesBinary`,
        { authorization: "Bearer nobody", "content-type": "application/octet-stream", "content-length": 4 * 1024 * 1024 },
        start,
      ),
    );
    await pause(1_500);
    expect(uploads.map((upload) => upload.status)).toEqual(uploads.map(() => 401));
    expect(await documentsAnswer(10_000)).toBe(200);
  });

  test("a complete upload with an invalid token gets its 401", async () => {
    const body = encodeBinaryEntryMessage({
      header: { format: BINARY_PUT_ENTRIES_FORMAT, dbId: "notes" },
      entries: [{ meta: { id: "x" }, payload: new Uint8Array(4 * 1024 * 1024) }],
    });
    const response = await fetch(`${syncUrl}/attachments/putEntriesBinary`, {
      method: "POST",
      headers: { authorization: "Bearer nobody", "content-type": "application/octet-stream" },
      body: body as unknown as BodyInit,
    });
    expect(response.status).toBe(401);
    await response.text();
  });

  test("clients that go away during an answer give their room back", async () => {
    const downloads = Array.from({ length: 120 }, () => fetchEntries("attachments", attachmentIds));
    await pause(8_000);
    downloads.forEach((download) => download.drop());
    expect(await documentsAnswer(45_000)).toBe(200);
  });

  test("clients that stop taking in an answer hold the others up for half a minute at most", async () => {
    const downloads = Array.from({ length: 120 }, () => fetchEntries("attachments", attachmentIds));
    await pause(8_000);
    expect(await documentsAnswer(45_000)).toBe(200);
  });
});
