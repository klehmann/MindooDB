/**
 * Guest tickets (docs/accesscontrol.md §6.14) on a real server over HTTP.
 *
 * Jane issues a `ptkt_` ticket in `userdirectory`. A guest outside the tenant
 * signs in with the ticket key and the PIN and then either deposits a sealed
 * message into Jane's mailbox (`mmail_<grant>`), within the ticket's
 * quotas, or reads exactly one document of hers. The server checks the PIN
 * (Argon2id), locks the ticket after five wrong ones, and refuses everything
 * the ticket does not cover.
 *
 * The guest builds its sealed documents in a scratch tenant of its own, as the
 * founder of it, with the ticket key as its signing key; only the resulting
 * entries travel, through the guest session's store.
 */
import fs from "fs";
import { Server } from "http";

import { IsolatedInMemoryStoreFactory } from "./_helpers/multiDevice";
import { BaseMindooTenantFactory } from "../core/BaseMindooTenantFactory";
import { NodeCryptoAdapter } from "../node/crypto/NodeCryptoAdapter";
import { MindooDBServer } from "../node/server/MindooDBServer";
import { GuestTicketSession, GuestTicketSignInError } from "../appendonlystores/network/GuestTicketClient";
import type { ClientNetworkContentAddressedStore } from "../appendonlystores/network/ClientNetworkContentAddressedStore";
import { GUEST_TICKET_MAX_FAILED_PINS, guestTicketDepositPrefix } from "../core/guestTickets";
import { createGuestDeviceKey, depositGuestDocument, depositGuestMessage, readGuestDocument, GUEST_DELIVERY_BY } from "../guest";
import {
  type ContentAddressedStore,
  PUBLIC_INFOS_KEY_ID,
  StoreKind,
  USER_DIRECTORY_DB_ID,
  type MindooTenant,
  type MindooTenantDirectory,
  type PrivateUserId,
} from "../core/types";
import type { ServerConfig } from "../server/types";

const PASSWORD = "member-pass";
const SYSTEM_ADMIN_PASSWORD = "sysadmin-pass";
const SERVER_PASSWORD = "server-guest-pass";
const PIN = "4711 abc";
/** Small Argon2id parameters keep the tests fast; the server accepts them (bounds). */
const PIN_PARAMS = { memoryKiB: 1024, iterations: 1 };
const DENIED = /denied|ACCESS_DENIED|not available|may only/i;

async function startServer(server: MindooDBServer): Promise<{ httpServer: Server; baseUrl: string }> {
  return new Promise((resolve, reject) => {
    const httpServer = server.getApp().listen(0, "127.0.0.1", () => {
      const address = httpServer.address();
      if (!address || typeof address === "string") {
        reject(new Error("Failed to determine test server port"));
        return;
      }
      resolve({ httpServer, baseUrl: `http://127.0.0.1:${address.port}` });
    });
    httpServer.on("error", reject);
  });
}

function toBase64Url(buffer: ArrayBuffer): string {
  return Buffer.from(new Uint8Array(buffer)).toString("base64url");
}

describe("guest tickets on a real server (HTTP)", () => {
  jest.setTimeout(240000);
  const crypto = new NodeCryptoAdapter();
  let httpServer: Server;
  let baseUrl: string;
  let dataDir: string;
  let systemAdmin: PrivateUserId;

  beforeEach(async () => {
    const factory = new BaseMindooTenantFactory(new IsolatedInMemoryStoreFactory(), crypto);
    dataDir = `/tmp/mindoodb-guest-http-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    fs.mkdirSync(dataDir, { recursive: true });
    const serverIdentity = await factory.createUserId("CN=guest-http-server", SERVER_PASSWORD);
    fs.writeFileSync(`${dataDir}/server.identity.json`, JSON.stringify(serverIdentity, null, 2), "utf-8");
    fs.writeFileSync(`${dataDir}/trusted-servers.json`, "[]", "utf-8");
    systemAdmin = await factory.createUserId("cn=sysadmin/o=guest-http", SYSTEM_ADMIN_PASSWORD);
    const config: ServerConfig = {
      capabilities: {
        "ALL:/system/*": [{ username: systemAdmin.username, publicsignkey: systemAdmin.userSigningKeyPair.publicKey as string }],
      },
    };
    ({ httpServer, baseUrl } = await startServer(new MindooDBServer(dataDir, SERVER_PASSWORD, undefined, config)));
  }, 60000);

  afterEach(async () => {
    if (httpServer) await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    if (dataDir && fs.existsSync(dataDir)) fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const openDb = (tenant: MindooTenant, dbId: string) =>
    tenant.openDB(dbId, dbId === "directory" ? { adminOnlyDb: true } : undefined);

  async function pull(tenant: MindooTenant, dbId: string, withAttachments = false) {
    const local = await openDb(tenant, dbId);
    await local.pullChangesFrom(await tenant.connectToServer(baseUrl, dbId, StoreKind.docs));
    if (withAttachments) {
      await local.pullChangesFrom(await tenant.connectToServer(baseUrl, dbId, StoreKind.attachments), {
        storeKind: StoreKind.attachments,
      });
    }
    await local.syncStoreChanges();
    return local;
  }

  async function push(tenant: MindooTenant, dbId: string, auth?: { user: PrivateUserId; password: string }) {
    const local = await openDb(tenant, dbId);
    return local.pushChangesTo(
      await tenant.connectToServer(baseUrl, dbId, StoreKind.docs),
      auth ? { networkAuthOverride: auth } : undefined,
    );
  }

  async function setup(
    policy: {
      guestTickets?: "off" | "members" | "rules";
      guestTicketLimits?: { maxLifetimeMs?: number; maxBytes?: number };
      disableAllAccessChecksAndPolicies?: boolean;
    } = { guestTickets: "members" },
  ) {
    const tenantId = `guest-${Date.now().toString(16)}`;
    const founderFactory = new BaseMindooTenantFactory(new IsolatedInMemoryStoreFactory(), crypto);
    const admin = await founderFactory.createUserId(`cn=admin/o=${tenantId}`, PASSWORD);
    const karstenUser = await founderFactory.createUserId(`cn=karsten/o=${tenantId}`, PASSWORD);
    await founderFactory.ensureUserKeyPair(karstenUser, PASSWORD);
    const { tenant: karsten } = await founderFactory.createTenant({
      tenantId,
      adminUser: admin,
      adminPassword: PASSWORD,
      appUser: karstenUser,
      userPassword: PASSWORD,
    });
    karsten.noteUserDirectoryFetched!();
    await karsten.reconcileUserKeys!({ allowSelfCreate: true });
    await karsten.publishToServer(baseUrl, {
      systemAdminUser: systemAdmin,
      systemAdminPassword: SYSTEM_ADMIN_PASSWORD,
      adminUsername: admin.username,
      adminSigningKey: admin.userSigningKeyPair.privateKey,
      adminPassword: PASSWORD,
    });
    const adminAuth = { user: admin, password: PASSWORD };
    const pushDirectory = async () => {
      await push(karsten, "directory", adminAuth);
      await push(karsten, USER_DIRECTORY_DB_ID);
    };
    await pushDirectory();

    const janeFactory = new BaseMindooTenantFactory(new IsolatedInMemoryStoreFactory(), crypto);
    const janeUser = await janeFactory.createUserId(`cn=jane/o=${tenantId}`, PASSWORD);
    await janeFactory.ensureUserKeyPair(janeUser, PASSWORD);
    await karsten.approveJoinRequest(janeFactory.createJoinRequest(janeUser, { label: "Jane" }), {
      adminSigningKey: admin.userSigningKeyPair.privateKey,
      adminPassword: PASSWORD,
      adminUsername: admin.username,
      label: "Jane",
      username: janeUser.username,
      serverUrl: baseUrl,
    });
    await pushDirectory();
    const janeDelivery = (await janeFactory.discoverTenantsOnServer(baseUrl, { user: janeUser, password: PASSWORD })).find(
      (d) => d.tenantId === tenantId,
    )!;
    const jane = (await janeFactory.bootstrapTenantFromDelivery(janeDelivery, { user: janeUser, password: PASSWORD, serverUrl: baseUrl }))
      .tenant;
    await push(jane, USER_DIRECTORY_DB_ID);

    const directory = (await karsten.openDirectory()) as MindooTenantDirectory;
    const adminKey = admin.userSigningKeyPair.privateKey;
    await directory.setDefaultAccessPolicy!({ disableAllAccessChecksAndPolicies: true, ...policy }, adminKey, PASSWORD);
    await pushDirectory();
    await pull(jane, "directory");
    await pull(jane, USER_DIRECTORY_DB_ID);

    const janeGrant = (await directory.findGrantAccessDocuments!(janeUser.username)).find((doc) => !doc.isDeleted())!.getId();
    const janeMail = `mmail_${janeGrant}`;
    const janeShare = `mshare_${janeGrant}`;

    // Jane's mailbox: a group and its deposit key, published for depositors.
    const janeDb = await openDb(jane, janeMail);
    const group = await janeDb.createDocument({ recipients: [], initialValues: { name: "Mailbox" } });
    const depositKey = await janeDb.createDepositKey!(group.getId());
    // A second key, so a test can seal one document to two different keys.
    const otherKey = await janeDb.createDepositKey!(group.getId());
    await push(jane, janeMail);

    return { tenantId, admin, adminKey, karsten, karstenUser, jane, janeUser, janeGrant, janeMail, janeShare, directory, pushDirectory, depositKey, otherKey };
  }

  type Setup = Awaited<ReturnType<typeof setup>>;

  /**
   * A guest: an identity outside the tenant, the app user of a scratch tenant
   * of its own, where it writes its sealed documents (store entries carry no
   * database id, so they can be pushed to Jane's mailbox from there). Its
   * signing key is the ticket key.
   */
  async function makeGuest(t: Setup) {
    const factory = new BaseMindooTenantFactory(new IsolatedInMemoryStoreFactory(), crypto);
    const scratchAdmin = await factory.createUserId("cn=scratch-admin/o=outside", PASSWORD);
    const guestUser = await factory.createUserId("cn=guest/o=outside", PASSWORD);
    const { tenant: asGuest } = await factory.createTenant({
      tenantId: `${t.tenantId}-scratch`,
      adminUser: scratchAdmin,
      adminPassword: PASSWORD,
      appUser: guestUser,
      userPassword: PASSWORD,
    });
    const pkcs8 = await (asGuest as unknown as { decryptPrivateKey(k: unknown, p: string, s: string): Promise<ArrayBuffer> }).decryptPrivateKey(
      guestUser.userSigningKeyPair.privateKey,
      PASSWORD,
      "signing",
    );
    return { guestUser, asGuest, publicKey: guestUser.userSigningKeyPair.publicKey as string, privateKeyPkcs8: toBase64Url(pkcs8) };
  }

  async function issue(t: Setup, input: Record<string, unknown>) {
    const directory = (await t.jane.openDirectory()) as MindooTenantDirectory;
    const ticket = await directory.createGuestTicket!({
      displayName: "Jane Doe",
      pin: PIN,
      pinParams: PIN_PARAMS,
      expiresAt: Date.now() + 24 * 60 * 60 * 1000,
      ...input,
    } as never);
    await push(t.jane, USER_DIRECTORY_DB_ID);
    return ticket;
  }

  const signIn = (t: Setup, privateKeyPkcs8: string, pin = PIN) =>
    GuestTicketSession.signIn({ serverUrl: baseUrl, tenantId: t.tenantId, privateKeyPkcs8, pin, cryptoAdapter: crypto });

  /** The guest writes sealed documents into a local copy of Jane's mailbox and pushes them with its session. */
  async function deposit(
    t: Setup,
    guestTenant: MindooTenant,
    session: GuestTicketSession,
    docs: Array<{ id: string; wraps?: number; attachmentBytes?: number }>,
    target: { dbId: string; depositKeyPem: string } = { dbId: t.janeMail, depositKeyPem: t.depositKey.publicKeyPem },
  ) {
    const local = await guestTenant.openDB("guestdrafts");
    for (const doc of docs) {
      const recipients = [{ devicePem: target.depositKeyPem, label: "mailbox" }];
      if ((doc.wraps ?? 1) > 1) recipients.push({ devicePem: t.otherKey.publicKeyPem, label: "other" });
      await local.createDocument({
        id: doc.id,
        assumeUniqueId: true,
        recipients,
        recipientOptions: { includeSelf: false },
        initialValues: { type: "message", subject: `hello from the guest (${doc.id})` },
        ...(doc.attachmentBytes
          ? { attachments: [{ data: new Uint8Array(doc.attachmentBytes).fill(7), fileName: "scan.pdf", mimeType: "application/pdf" }] }
          : {}),
      });
    }
    // Push only what is new since the last call (entries are db-agnostic).
    const send = async (store: ContentAddressedStore, kind: StoreKind) => {
      const known = sent.get(kind) ?? new Set<string>();
      const metas = (await store.findNewEntries([...known])).filter((m) => !known.has(m.id));
      if (metas.length === 0) return [];
      const entries = await store.getEntries(metas.map((m) => m.id));
      for (const m of metas) known.add(m.id);
      sent.set(kind, known);
      const ack = await session.openStore(target.dbId, kind).putEntries(entries);
      return ack.rejected;
    };
    const sent = sentByTenant.get(guestTenant) ?? new Map<StoreKind, Set<string>>();
    sentByTenant.set(guestTenant, sent);
    const rejected = [...(await send(local.getStore(), StoreKind.docs)), ...(await send(local.getAttachmentStore(), StoreKind.attachments))];
    return { rejected };
  }
  const sentByTenant = new Map<MindooTenant, Map<StoreKind, Set<string>>>();

  test("deposit: the guest delivers a sealed message, Jane reads it and sees who sent it", async () => {
    const t = await setup();
    const guest = await makeGuest(t);
    const ticket = await issue(t, { mode: "deposit", dbId: t.janeMail, maxDocs: 2, publicKey: guest.publicKey });
    expect(ticket.record.docIdPrefix).toBe(guestTicketDepositPrefix(ticket.ticketId));

    const session = await signIn(t, guest.privateKeyPkcs8);
    const id = `${guestTicketDepositPrefix(ticket.ticketId)}_one`;
    const { rejected } = await deposit(t, guest.asGuest, session, [{ id, attachmentBytes: 2000 }]);
    expect(rejected).toEqual([]);

    // The guest cannot read anything back, not even its own delivery.
    await expect(session.openStore(t.janeMail).findNewEntries([])).rejects.toThrow(DENIED);
    await expect(session.openStore(t.janeMail).findNewEntriesForDoc([], id)).rejects.toThrow(DENIED);
    // ...and no other database.
    await expect(session.openStore(USER_DIRECTORY_DB_ID).findNewEntries([])).rejects.toThrow(DENIED);
    await expect(session.openStore("directory").findNewEntries([])).rejects.toThrow(DENIED);

    // Jane reads it; the signer resolves to the ticket.
    const janeView = await pull(t.jane, t.janeMail, true);
    const memo = await janeView.getDocument(id);
    expect(memo.getData().subject).toBe(`hello from the guest (${id})`);
    const create = (await janeView.getStore().findNewEntriesForDoc([], id)).find((m) => m.entryType === "doc_create")!;
    const janeDirectory = (await t.jane.openDirectory()) as MindooTenantDirectory;
    const signer = await janeDirectory.getGuestTicketForSigningKey!(create.createdByPublicKey);
    expect(signer?.ticketId).toBe(ticket.ticketId);
    expect(signer?.record.displayName).toBe("Jane Doe");
    expect((await janeDirectory.listGuestTickets!()).map((i) => i.ticketId)).toEqual([ticket.ticketId]);

    // The server's usage, for Jane.
    const remote = (await t.jane.connectToServer(baseUrl, t.janeMail, StoreKind.docs)) as unknown as ClientNetworkContentAddressedStore;
    const [status] = await remote.getGuestTicketStatus([ticket.ticketId]);
    expect(status).toMatchObject({ ticketId: ticket.ticketId, docs: 1, uses: 1, locked: false, failedPinAttempts: 0 });
    expect(status.bytes).toBeGreaterThan(2000);
    // Karsten does not own the ticket and learns nothing.
    const karstenRemote = (await t.karsten.connectToServer(baseUrl, USER_DIRECTORY_DB_ID, StoreKind.docs)) as unknown as ClientNetworkContentAddressedStore;
    expect(await karstenRemote.getGuestTicketStatus([ticket.ticketId])).toEqual([]);
  });

  test("wrong PIN, lock after five, a new PIN unlocks", async () => {
    const t = await setup();
    const guest = await makeGuest(t);
    const ticket = await issue(t, { mode: "deposit", dbId: t.janeMail, publicKey: guest.publicKey });
    const attempts: Array<GuestTicketSignInError> = [];
    for (let i = 0; i < GUEST_TICKET_MAX_FAILED_PINS; i++) {
      attempts.push(await signIn(t, guest.privateKeyPkcs8, "0000").then(() => { throw new Error("signed in"); }, (e) => e));
    }
    expect(attempts.map((e) => e.remainingPinAttempts)).toEqual([4, 3, 2, 1, 0]);
    expect(attempts[4].locked).toBe(true);
    // Locked: the right PIN does not help, the challenge is refused already.
    await expect(signIn(t, guest.privateKeyPkcs8)).rejects.toThrow(/locked/);
    // PIN normalization: case and spaces do not matter (before the lock it would have worked).
    const remote = (await t.jane.connectToServer(baseUrl, t.janeMail, StoreKind.docs)) as unknown as ClientNetworkContentAddressedStore;
    const [locked] = await remote.getGuestTicketStatus([ticket.ticketId]);
    expect(locked).toMatchObject({ locked: true, failedPinAttempts: 5, uses: 0 });
    expect(locked.lockedAt).toBeGreaterThan(0);

    // Jane gives the ticket a new PIN: the lock belongs to the old one.
    const janeDirectory = (await t.jane.openDirectory()) as MindooTenantDirectory;
    await janeDirectory.setGuestTicketPin!(ticket.ticketId, "neue pin 99", { pinParams: PIN_PARAMS });
    await push(t.jane, USER_DIRECTORY_DB_ID);
    await expect(signIn(t, guest.privateKeyPkcs8, PIN)).rejects.toThrow(/wrong PIN/);
    await expect(signIn(t, guest.privateKeyPkcs8, "NEUE PIN99")).resolves.toBeInstanceOf(GuestTicketSession);
    const [after] = await remote.getGuestTicketStatus([ticket.ticketId]);
    expect(after).toMatchObject({ locked: false, failedPinAttempts: 1, uses: 1 });
  });

  test("a PIN is required and the signature comes first", async () => {
    const t = await setup();
    const guest = await makeGuest(t);
    const ticket = await issue(t, { mode: "deposit", dbId: t.janeMail, publicKey: guest.publicKey });
    await expect(signIn(t, guest.privateKeyPkcs8, "")).rejects.toThrow(/PIN is required/);
    // Someone who knows the public key but not the private one cannot spend PIN attempts.
    const response = await fetch(`${baseUrl}/${t.tenantId}/auth/challenge`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ signingPublicKey: guest.publicKey }),
    });
    const { challenge } = (await response.json()) as { challenge: string };
    const forged = await fetch(`${baseUrl}/${t.tenantId}/auth/authenticate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ challenge, signature: Buffer.alloc(64).toString("base64"), pin: "0000" }),
    });
    expect(forged.status).toBe(401);
    const remote = (await t.jane.connectToServer(baseUrl, t.janeMail, StoreKind.docs)) as unknown as ClientNetworkContentAddressedStore;
    const [status] = await remote.getGuestTicketStatus([ticket.ticketId]);
    expect(status.failedPinAttempts).toBe(0);
  });

  test("expiry and revocation end the ticket, also for a session already signed in", async () => {
    const t = await setup();
    const guest = await makeGuest(t);
    // Long enough to sign in under load, then wait until it has passed.
    const short = await issue(t, { mode: "deposit", dbId: t.janeMail, publicKey: guest.publicKey, expiresAt: Date.now() + 10000 });
    const session = await signIn(t, guest.privateKeyPkcs8);
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, short.record.expiresAt - Date.now()) + 300));
    await expect(signIn(t, guest.privateKeyPkcs8)).rejects.toThrow(/expired/);
    const late = await deposit(t, guest.asGuest, session, [{ id: `${guestTicketDepositPrefix(short.ticketId)}_late` }]).catch((e) => e);
    expect(String(late)).toMatch(/Invalid or expired token|INVALID_TOKEN|expired/i);

    // A second guest, a second ticket: revoked while signed in.
    const guest2 = await makeGuest(t);
    const ticket2 = await issue(t, { mode: "deposit", dbId: t.janeMail, publicKey: guest2.publicKey, maxDocs: 5 });
    const session2 = await signIn(t, guest2.privateKeyPkcs8);
    expect((await deposit(t, guest2.asGuest, session2, [{ id: `${guestTicketDepositPrefix(ticket2.ticketId)}_a` }])).rejected).toEqual([]);
    const janeDirectory = (await t.jane.openDirectory()) as MindooTenantDirectory;
    await janeDirectory.revokeGuestTicket!(ticket2.ticketId);
    await push(t.jane, USER_DIRECTORY_DB_ID);
    const afterRevoke = await deposit(t, guest2.asGuest, session2, [{ id: `${guestTicketDepositPrefix(ticket2.ticketId)}_b` }]).catch((e) => e);
    expect(String(afterRevoke)).toMatch(/Invalid or expired token|INVALID_TOKEN|expired/i);
    await expect(signIn(t, guest2.privateKeyPkcs8)).rejects.toThrow(/revoked/);
    // What was delivered before stays readable for Jane.
    const janeView = await pull(t.jane, t.janeMail);
    expect(await janeView.getAllDocumentIds()).toContain(`${guestTicketDepositPrefix(ticket2.ticketId)}_a`);
  });

  test("quotas, prefix and wraps: what a deposit ticket may not push", async () => {
    const t = await setup();
    const guest = await makeGuest(t);
    const ticket = await issue(t, { mode: "deposit", dbId: t.janeMail, publicKey: guest.publicKey, maxDocs: 2, maxBytes: 20000 });
    const prefix = guestTicketDepositPrefix(ticket.ticketId);
    const session = await signIn(t, guest.privateKeyPkcs8);

    // Wrong id prefix (an event in Jane's mailbox) and two wraps are refused.
    const shape = await deposit(t, guest.asGuest, session, [
      { id: "memo_not_mine" },
      { id: `event_${ticket.ticketId}` },
      { id: `${prefix}_two`, wraps: 2 },
    ]);
    const reasons = shape.rejected.map((r) => `${r.id}: ${r.reason}`).join("\n");
    expect(reasons).toMatch(/memo_not_mine.*must start with/);
    expect(reasons).toMatch(/event_.*must start with/);
    expect(reasons).toMatch(/1 to 1 recipient wraps \(has 2\)/);

    // Bytes: one big attachment exceeds maxBytes.
    const big = await deposit(t, guest.asGuest, session, [{ id: `${prefix}_big`, attachmentBytes: 50000 }]);
    expect(big.rejected.map((r) => r.reason).join("\n")).toMatch(/allows 20000 bytes/);

    // Documents: two are fine (the big one counted as created), a third is refused.
    const docs = await deposit(t, guest.asGuest, session, [{ id: `${prefix}_a` }, { id: `${prefix}_b` }]);
    expect(docs.rejected.map((r) => r.reason).join("\n")).toMatch(/allows 2 document/);
  });

  test("read: exactly one document, only maxUses sign-ins, nothing else", async () => {
    const t = await setup();
    const guest = await makeGuest(t);
    const share = await openDb(t.jane, t.janeShare);
    const shared = await share.createDocument({ initialValues: { form: "share", body: "for the guest" } });
    const other = await share.createDocument({ initialValues: { form: "share", body: "not for the guest" } });
    await push(t.jane, t.janeShare);
    const ticket = await issue(t, { mode: "read", dbId: t.janeShare, docId: shared.getId(), maxUses: 2, publicKey: guest.publicKey });

    const session = await signIn(t, guest.privateKeyPkcs8);
    const store = session.openStore(t.janeShare);
    const mine = await store.findNewEntriesForDoc([], shared.getId());
    expect(mine.length).toBeGreaterThan(0);
    expect(await store.findNewEntriesForDoc([], other.getId())).toEqual([]);
    expect((await store.findNewEntries([])).every((m) => m.docId === shared.getId())).toBe(true);
    const entries = await store.getEntries(mine.map((m) => m.id));
    expect(entries.map((e) => e.docId)).toEqual(mine.map(() => shared.getId()));
    expect(entries[0].encryptedData.byteLength).toBeGreaterThan(0);
    const otherIds = (await (await pull(t.jane, t.janeShare)).getStore().findNewEntriesForDoc([], other.getId())).map((m) => m.id);
    expect(await store.getEntries(otherIds)).toEqual([]);
    await expect(store.getAllIds()).rejects.toThrow(DENIED);
    const pushed = await store.putEntries(entries).catch((e) => e);
    expect(String(pushed)).toMatch(DENIED);
    await expect(session.openStore(t.janeMail).findNewEntries([])).rejects.toThrow(DENIED);

    // Two sign-ins in all.
    await expect(signIn(t, guest.privateKeyPkcs8)).resolves.toBeInstanceOf(GuestTicketSession);
    await expect(signIn(t, guest.privateKeyPkcs8)).rejects.toThrow(/uses .* spent/);
    expect(ticket.record.maxUses).toBe(2);
  });

  test("a ticket someone else writes for Jane's mailbox counts for nothing", async () => {
    const t = await setup();
    const guest = await makeGuest(t);
    const karstenDirectory = (await t.karsten.openDirectory()) as MindooTenantDirectory;
    await expect(
      karstenDirectory.createGuestTicket!({
        mode: "deposit",
        dbId: t.janeMail,
        displayName: "Jane Doe",
        pin: PIN,
        pinParams: PIN_PARAMS,
        expiresAt: Date.now() + 3600000,
        publicKey: guest.publicKey,
      }),
    ).rejects.toThrow(/not a database of the current user/);
    // Written by hand: the server ignores it.
    const ticketId = "forgedticket0000000a";
    const userdir = await openDb(t.karsten, USER_DIRECTORY_DB_ID);
    const { hashGuestTicketPin } = await import("../core/guestTickets");
    await userdir.createDocument({
      id: `ptkt_${ticketId}`,
      assumeUniqueId: true,
      decryptionKeyId: PUBLIC_INFOS_KEY_ID,
      initialValues: JSON.parse(
        JSON.stringify({
          form: "guestticket",
          ticketId,
          mode: "deposit",
          publicKey: guest.publicKey,
          dbId: t.janeMail,
          docIdPrefix: guestTicketDepositPrefix(ticketId),
          maxDocs: 1,
          expiresAt: Date.now() + 3600000,
          pin: hashGuestTicketPin(PIN, (n) => crypto.getRandomValues(new Uint8Array(n)), PIN_PARAMS),
          displayName: "Jane Doe",
          revoked: false,
          createdAt: Date.now(),
        }),
      ),
    });
    await push(t.karsten, USER_DIRECTORY_DB_ID);
    expect(await karstenDirectory.getGuestTicket!(ticketId)).toBeNull();
    await expect(signIn(t, guest.privateKeyPkcs8)).rejects.toThrow(/No active access grant|not found/i);
  });

  test('policy "off" (the default) refuses guest tickets', async () => {
    const t = await setup({ guestTickets: "members" });
    const guest = await makeGuest(t);
    await issue(t, { mode: "deposit", dbId: t.janeMail, publicKey: guest.publicKey });
    await expect(signIn(t, guest.privateKeyPkcs8)).resolves.toBeInstanceOf(GuestTicketSession);
    await t.directory.setDefaultAccessPolicy!({ disableAllAccessChecksAndPolicies: true, guestTickets: "off" }, t.adminKey, PASSWORD);
    await t.pushDirectory();
    await expect(signIn(t, guest.privateKeyPkcs8)).rejects.toThrow(/switched off/);
    // And issuing one is refused on the client.
    await pull(t.jane, "directory");
    await expect(issue(t, { mode: "deposit", dbId: t.janeMail })).rejects.toThrow(/switched off/);
  });

  test("policy limits: lifetime and size", async () => {
    const t = await setup({ guestTickets: "members", guestTicketLimits: { maxLifetimeMs: 60 * 60 * 1000, maxBytes: 1000 } });
    await expect(issue(t, { mode: "deposit", dbId: t.janeMail, expiresAt: Date.now() + 2 * 60 * 60 * 1000 })).rejects.toThrow(/at most/);
    await expect(issue(t, { mode: "deposit", dbId: t.janeMail, maxBytes: 5000, expiresAt: Date.now() + 30 * 60 * 1000 })).rejects.toThrow(/at most 1000 bytes/);
    await expect(issue(t, { mode: "deposit", dbId: t.janeMail, maxBytes: 1000, expiresAt: Date.now() + 30 * 60 * 1000 })).resolves.toMatchObject({ record: { maxBytes: 1000 } });
  });

  test('"rules" with access control on: only owners a rule names; Jane still reads the delivery', async () => {
    const t = await setup({ guestTickets: "rules", disableAllAccessChecksAndPolicies: false });
    const guest = await makeGuest(t);
    const ticket = await issue(t, { mode: "deposit", dbId: t.janeMail, publicKey: guest.publicKey });
    await expect(signIn(t, guest.privateKeyPkcs8)).rejects.toThrow(/no rule lets this member issue guest tickets/);

    await t.directory.createAccessRule!(
      { ruleId: "staff_guest_tickets", type: "doc_deposit", dbid: "mmail_*", action: "allow", usernames: [t.janeUser.username] },
      t.adminKey,
      PASSWORD,
    );
    await t.pushDirectory();
    const session = await signIn(t, guest.privateKeyPkcs8);
    const id = `${guestTicketDepositPrefix(ticket.ticketId)}_acl`;
    expect((await deposit(t, guest.asGuest, session, [{ id }])).rejected).toEqual([]);
    await pull(t.jane, "directory");
    const janeView = await pull(t.jane, t.janeMail);
    expect((await janeView.getDocument(id)).getData().subject).toBe(`hello from the guest (${id})`);
  });

  test("mindoodb/guest: a guest builds and deposits a message, Jane reads it as a delivery", async () => {
    const t = await setup();
    // The usual way: the ticket key is made by createGuestTicket and travels in the link.
    const ticket = await issue(t, { mode: "deposit", dbId: t.janeMail, maxDocs: 2 });
    expect(ticket.privateKeyPkcs8).toBeTruthy();
    const session = await signIn(t, ticket.privateKeyPkcs8!);
    expect(session.ticketId).toBe(ticket.ticketId);
    const pdf = new Uint8Array(300 * 1024).map((_, i) => i % 251); // two chunks
    const { docId, rejected } = await depositGuestMessage(session, {
      dbId: t.janeMail,
      depositPublicKey: t.depositKey.publicKeyPem,
      message: {
        from: { name: "Max Muster", email: "max@example.org" },
        subject: "Unterlagen Steuererklärung",
        textBody: "Anbei die Belege.\nGruß Max",
        attachments: [{ name: "belege.pdf", type: "application/pdf", data: pdf }, { name: "note.txt", type: "text/plain", data: new TextEncoder().encode("hi") }],
        ticketDisplayName: "Jane Doe",
      },
    });
    expect(rejected).toEqual([]);
    expect(docId.startsWith(guestTicketDepositPrefix(ticket.ticketId))).toBe(true);

    const janeView = await pull(t.jane, t.janeMail, true);
    const memo = await janeView.getDocument(docId);
    const data = memo.getData() as Record<string, any>;
    expect(String(data.subject)).toBe("Unterlagen Steuererklärung");
    expect(String(data.type)).toBe("message");
    expect(String(data.fromEmail)).toBe("max@example.org");
    expect(String(data.textBody)).toContain("Anbei die Belege.");
    expect(String(data.delivery.by)).toBe(GUEST_DELIVERY_BY);
    expect(String(data.delivery.ticketId)).toBe(ticket.ticketId);
    expect(data.localOnly).toBe(true);
    expect(data.attachments.map((a: any) => String(a.fileName))).toEqual(["belege.pdf", "note.txt"]);
    const refs = memo.getAttachments();
    expect(refs.map((r) => r.fileName)).toEqual(["belege.pdf", "note.txt"]);
    expect(Array.from(await memo.getAttachment(refs[0].attachmentId))).toEqual(Array.from(pdf));
    expect(new TextDecoder().decode(await memo.getAttachment(refs[1].attachmentId))).toBe("hi");
    const create = (await janeView.getStore().findNewEntriesForDoc([], docId)).find((m) => m.entryType === "doc_create")!;
    const janeDirectory = (await t.jane.openDirectory()) as MindooTenantDirectory;
    expect((await janeDirectory.getGuestTicketForSigningKey!(create.createdByPublicKey))?.ticketId).toBe(ticket.ticketId);
  });

  test("mindoodb/guest: a guest reads the shared document with the content key from the link", async () => {
    const t = await setup();
    const { keyId, contentKey } = await t.jane.createGuestShareKey!();
    const share = await openDb(t.jane, t.janeShare);
    const shared = await share.createDocument({
      decryptionKeyId: keyId,
      initialValues: { form: "share", subject: "Ihr Befund", textBody: "Alles in Ordnung." },
      attachments: [{ data: new TextEncoder().encode("PDF bytes"), fileName: "befund.pdf", mimeType: "application/pdf" }],
    });
    await share.changeDoc(shared, (d) => {
      d.getData().textBody = "Alles in Ordnung, Kontrolle in einem Jahr.";
    });
    await push(t.jane, t.janeShare);
    await (await openDb(t.jane, t.janeShare)).pushChangesTo(await t.jane.connectToServer(baseUrl, t.janeShare, StoreKind.attachments), {
      storeKind: StoreKind.attachments,
    });
    const ticket = await issue(t, { mode: "read", dbId: t.janeShare, docId: shared.getId() });
    const session = await signIn(t, ticket.privateKeyPkcs8!);
    const doc = await readGuestDocument(session, { dbId: t.janeShare, docId: shared.getId(), contentKey });
    expect(doc.data.subject).toBe("Ihr Befund");
    expect(doc.data.textBody).toBe("Alles in Ordnung, Kontrolle in einem Jahr.");
    expect(doc.attachments.map((a) => [a.fileName, new TextDecoder().decode(a.data)])).toEqual([["befund.pdf", "PDF bytes"]]);
    // A wrong key does not open it.
    await expect(
      readGuestDocument(await signIn(t, ticket.privateKeyPkcs8!).catch(() => session), {
        dbId: t.janeShare,
        docId: shared.getId(),
        contentKey: new Uint8Array(32),
      }),
    ).rejects.toThrow();
  });

  test("a read ticket and its reply ticket pushed together both sign in, in any order", async () => {
    const t = await setup();
    const share = await openDb(t.jane, t.janeShare);
    const shared = await share.createDocument({ initialValues: { subject: "Ihr Befund" } });
    await push(t.jane, t.janeShare);
    const directory = (await t.jane.openDirectory()) as MindooTenantDirectory;
    const common = { displayName: "Jane Doe", pin: PIN, pinParams: PIN_PARAMS, expiresAt: Date.now() + 24 * 60 * 60 * 1000 };
    const read = await directory.createGuestTicket!({ ...common, mode: "read", dbId: t.janeShare, docId: shared.getId(), maxUses: 25 } as never);
    const reply = await directory.createGuestTicket!({ ...common, mode: "deposit", dbId: t.janeMail, maxDocs: 10 } as never);
    // One push carries both tickets (what Haven does for a secured message).
    await push(t.jane, USER_DIRECTORY_DB_ID);
    expect((await signIn(t, read.privateKeyPkcs8!)).ticketId).toBe(read.ticketId);
    expect((await signIn(t, reply.privateKeyPkcs8!)).ticketId).toBe(reply.ticketId);
  });

  test("shared ticket database (gfolders_): any member who reads it issues tickets; hand-ins and the speaker's folder", async () => {
    const t = await setup();
    const dbId = "gfolders_events";
    // The event team's group in the shared database (Jane and Karsten) with a deposit key for hand-ins.
    const janeDb = await openDb(t.jane, dbId);
    const team = await janeDb.createDocument({ recipients: [t.karstenUser.username], initialValues: { name: "Event team" } });
    const depositKey = await janeDb.createDepositKey!(team.getId());
    // The speaker's folder, encrypted with a key that only the link carries.
    const { keyId, contentKey } = await t.jane.createGuestShareKey!();
    const folder = await janeDb.createDocument({ id: "gfolder_lena", assumeUniqueId: true, decryptionKeyId: keyId, initialValues: { form: "speakerfolder", name: "Dr. Lena Hoffmann" } });
    await push(t.jane, dbId);

    // Karsten (no owner of anything here, but he reads the database) issues the hand-in ticket.
    const guest = await makeGuest(t);
    const karstenDirectory = (await t.karsten.openDirectory()) as MindooTenantDirectory;
    await pull(t.karsten, USER_DIRECTORY_DB_ID);
    const upload = await karstenDirectory.createGuestTicket!({ mode: "deposit", dbId, displayName: "Mindoo Events", pin: PIN, pinParams: PIN_PARAMS, expiresAt: Date.now() + 86400000, maxDocs: 5, publicKey: guest.publicKey });
    await push(t.karsten, USER_DIRECTORY_DB_ID);
    const session = await signIn(t, guest.privateKeyPkcs8);
    const id = `${guestTicketDepositPrefix(upload.ticketId)}_slides`;
    const { rejected } = await deposit(t, guest.asGuest, session, [{ id, attachmentBytes: 3000 }], { dbId, depositKeyPem: depositKey.publicKeyPem });
    expect(rejected).toEqual([]);
    // The guest reads nothing back; the team opens the hand-in.
    await expect(session.openStore(dbId).findNewEntries([])).rejects.toThrow(DENIED);
    const karstenView = await pull(t.karsten, dbId, true);
    expect((await karstenView.getDocument(id)).getData().subject).toBe(`hello from the guest (${id})`);
    // Every member who reads the database sees the team's tickets.
    await pull(t.jane, USER_DIRECTORY_DB_ID);
    expect((await ((await t.jane.openDirectory()) as MindooTenantDirectory).listGuestTickets!({ dbId })).map((info) => info.ticketId)).toEqual([upload.ticketId]);

    // Jane's read ticket opens exactly the folder.
    const read = await issue(t, { mode: "read", dbId, docId: folder.getId(), maxUses: 10 });
    const doc = await readGuestDocument(await signIn(t, read.privateKeyPkcs8!), { dbId, docId: folder.getId(), contentKey });
    expect(doc.data.name).toBe("Dr. Lena Hoffmann");
    expect(await (await signIn(t, read.privateKeyPkcs8!)).openStore(dbId).findNewEntriesForDoc([], team.getId())).toEqual([]);

    // Karsten keeps the folder up to date with the key from the team's record.
    await t.karsten.importGuestShareKey!(keyId, contentKey);
    await expect(t.karsten.importGuestShareKey!("default", contentKey)).rejects.toThrow(/guest share key/);
    const karstenFolder = await pull(t.karsten, dbId);
    await karstenFolder.changeDoc(await karstenFolder.getDocument(folder.getId()), (draft) => {
      draft.getData().name = "Lena Hoffmann";
    });
    await push(t.karsten, dbId);
    const updated = await readGuestDocument(await signIn(t, read.privateKeyPkcs8!), { dbId, docId: folder.getId(), contentKey });
    expect(updated.data.name).toBe("Lena Hoffmann");
  });

  test("shared ticket databases: only who reads them issues tickets, and only with guest tickets on", async () => {
    const t = await setup({ guestTickets: "off" });
    const directory = (await t.jane.openDirectory()) as MindooTenantDirectory;
    await expect(
      directory.createGuestTicket!({ mode: "deposit", dbId: "gfolders_events", displayName: "x", pin: PIN, pinParams: PIN_PARAMS, expiresAt: Date.now() + 1000 }),
    ).rejects.toThrow(/switched off/);
    await expect(
      directory.createGuestTicket!({ mode: "deposit", dbId: "evgw_events", displayName: "x", pin: PIN, pinParams: PIN_PARAMS, expiresAt: Date.now() + 1000 }),
    ).rejects.toThrow(/not a database of the current user/);
  });

  test("app guest pages: a document of the app's own format, and a session that comes back without the PIN", async () => {
    const t = await setup();
    const dbId = "gfolders_events";
    const janeDb = await openDb(t.jane, dbId);
    const team = await janeDb.createDocument({ recipients: [], initialValues: { name: "Team" } });
    const depositKey = await janeDb.createDepositKey!(team.getId());
    await push(t.jane, dbId);
    const ticket = await issue(t, { mode: "deposit", dbId, maxDocs: 3 });
    const session = await signIn(t, ticket.privateKeyPkcs8!);
    // About 12 hours, not one.
    expect(session.expiresAt! - Date.now()).toBeGreaterThan(11 * 3600 * 1000);
    const sent = await depositGuestDocument(session, {
      dbId,
      depositPublicKey: depositKey.publicKeyPem,
      document: { type: "speaker.slides", fields: { session: "s1", note: "Version 2", type: "forged", delivery: { by: "someone" } }, attachments: [{ name: "folien.pdf", type: "application/pdf", data: new TextEncoder().encode("%PDF") }] },
    });
    expect(sent.rejected).toEqual([]);

    // The page reloads: the saved state comes back without the PIN, the key of another link does not fit.
    const state = await session.state();
    expect(state.transportKey.extractable).toBe(false);
    const options = { serverUrl: baseUrl, tenantId: t.tenantId, cryptoAdapter: crypto };
    const resumed = await GuestTicketSession.resume({ ...options, privateKeyPkcs8: ticket.privateKeyPkcs8! }, state);
    expect(resumed?.ticketId).toBe(ticket.ticketId);
    const other = await issue(t, { mode: "deposit", dbId, maxDocs: 1 });
    expect(await GuestTicketSession.resume({ ...options, privateKeyPkcs8: other.privateKeyPkcs8! }, state)).toBeNull();
    expect((await depositGuestDocument(resumed!, { dbId, depositPublicKey: depositKey.publicKeyPem, document: { type: "speaker.bio", fields: { text: "Bio" } } })).rejected).toEqual([]);

    const view = await pull(t.jane, dbId, true);
    const docs = await Promise.all((await view.getAllDocumentIds({ idPrefix: guestTicketDepositPrefix(ticket.ticketId) } as never)).map((id) => view.getDocument(String(id))));
    const slides = docs.map((doc) => doc.getData() as Record<string, unknown>).find((data) => data.type === "speaker.slides")!;
    expect(slides).toMatchObject({ type: "speaker.slides", formatVersion: 1, session: "s1", note: "Version 2", delivery: { by: GUEST_DELIVERY_BY, ticketId: ticket.ticketId } });
    expect((slides.attachments as Array<{ fileName: string }>).map((a) => a.fileName)).toEqual(["folien.pdf"]);
    expect(docs.map((doc) => (doc.getData() as { type: string }).type).sort()).toEqual(["speaker.bio", "speaker.slides"]);

    // Revoking ends a resumed session too.
    await ((await t.jane.openDirectory()) as MindooTenantDirectory).revokeGuestTicket!(ticket.ticketId);
    await push(t.jane, USER_DIRECTORY_DB_ID);
    const late = await depositGuestDocument(resumed!, { dbId, depositPublicKey: depositKey.publicKeyPem, document: { type: "speaker.bio", fields: {} } }).catch((e) => e);
    expect(String(late instanceof Error ? late.message : JSON.stringify(late))).toMatch(/revoked|denied|not available|invalid|expired/i);
  });

  test("remember this device: a browser key renews without the PIN until the ticket, a new PIN or the lock ends it", async () => {
    const t = await setup();
    const { keyId, contentKey } = await t.jane.createGuestShareKey!();
    const share = await openDb(t.jane, t.janeShare);
    const shared = await share.createDocument({ decryptionKeyId: keyId, initialValues: { subject: "Mappe" } });
    await push(t.jane, t.janeShare);
    const options = { serverUrl: baseUrl, tenantId: t.tenantId, cryptoAdapter: crypto };
    const read = { dbId: t.janeShare, docId: shared.getId(), contentKey };

    // Capped by the ticket's end: 10 days left, 7 remembered.
    const ticket = await issue(t, { mode: "read", dbId: t.janeShare, docId: shared.getId(), maxUses: 3, rememberDays: 7, expiresAt: Date.now() + 10 * 86_400_000 });
    const device = await createGuestDeviceKey(crypto);
    expect(device.privateKey.extractable).toBe(false);
    const first = await GuestTicketSession.signIn({ ...options, privateKeyPkcs8: ticket.privateKeyPkcs8!, pin: PIN, rememberDevice: device });
    expect(first.rememberedUntil! - Date.now()).toBeGreaterThan(6.9 * 86_400_000);
    expect(first.rememberedUntil!).toBeLessThanOrEqual(ticket.record.expiresAt);

    // Back later: no PIN, and it counts no use.
    const again = await GuestTicketSession.renew({ ...options, privateKeyPkcs8: ticket.privateKeyPkcs8! }, device);
    expect((await readGuestDocument(again, read)).data.subject).toBe("Mappe");
    for (let i = 0; i < 3; i++) await GuestTicketSession.renew({ ...options, privateKeyPkcs8: ticket.privateKeyPkcs8! }, device);

    // Another browser with the same link has no say without the PIN.
    const stranger = await createGuestDeviceKey(crypto);
    await expect(GuestTicketSession.renew({ ...options, privateKeyPkcs8: ticket.privateKeyPkcs8! }, stranger)).rejects.toThrow(/not remembered/);

    // A ticket that does not allow it remembers nobody.
    const plain = await issue(t, { mode: "read", dbId: t.janeShare, docId: shared.getId(), maxUses: 3 });
    const plainSession = await GuestTicketSession.signIn({ ...options, privateKeyPkcs8: plain.privateKeyPkcs8!, pin: PIN, rememberDevice: device });
    expect(plainSession.rememberedUntil).toBeUndefined();
    await expect(GuestTicketSession.renew({ ...options, privateKeyPkcs8: plain.privateKeyPkcs8! }, device)).rejects.toThrow(/does not remember/);

    // A new PIN: remembered browsers enter the new one.
    const directory = (await t.jane.openDirectory()) as MindooTenantDirectory;
    await directory.setGuestTicketPin!(ticket.ticketId, "neue-pin 99", { pinParams: PIN_PARAMS });
    await push(t.jane, USER_DIRECTORY_DB_ID);
    await expect(GuestTicketSession.renew({ ...options, privateKeyPkcs8: ticket.privateKeyPkcs8! }, device)).rejects.toThrow(/not remembered/);

    // Revoked: the remembered browser is out as well.
    const second = await GuestTicketSession.signIn({ ...options, privateKeyPkcs8: ticket.privateKeyPkcs8!, pin: "neue-pin 99", rememberDevice: device });
    expect(second.rememberedUntil).toBeDefined();
    await directory.revokeGuestTicket!(ticket.ticketId);
    await push(t.jane, USER_DIRECTORY_DB_ID);
    await expect(GuestTicketSession.renew({ ...options, privateKeyPkcs8: ticket.privateKeyPkcs8! }, device)).rejects.toThrow(/revoked|not available|no longer|unknown/i);
  });
});
