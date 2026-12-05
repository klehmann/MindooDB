/**
 * Guests in calls (docs/accesscontrol.md §6.15) on a real server over HTTP.
 *
 * Karsten issues a knock ticket for a room. A guest outside the tenant signs
 * in with it (no PIN) and knocks on the room's lobby; members listening there
 * hear it, the guest hears only answers addressed to it. Karsten admits the
 * guest's own key (`pgst_`); the guest signs in with that key and talks on the
 * call's sub-channel. Jane, another member, puts the guest out (`pgrv_`), and
 * the server drops the guest at once. Neither token opens any document.
 */
import fs from "fs";
import { Server } from "http";

import { IsolatedInMemoryStoreFactory } from "./_helpers/multiDevice";
import { BaseMindooTenantFactory } from "../core/BaseMindooTenantFactory";
import { NodeCryptoAdapter } from "../node/crypto/NodeCryptoAdapter";
import { MindooDBServer } from "../node/server/MindooDBServer";
import { GuestTicketSession, GuestTicketSignInError } from "../appendonlystores/network/GuestTicketClient";
import type { ClientNetworkContentAddressedStore } from "../appendonlystores/network/ClientNetworkContentAddressedStore";
import {
  createGuestCallKeys,
  GuestCallSignInError,
  GuestChat,
  GuestLiveChannel,
  openSealedForKey,
  sealForPublicKey,
  signInAdmittedGuest,
} from "../guest";
import type { StoreLiveEvent } from "../core/appendonlystores/network/types";
import { openLiveSubChannel, type LiveSubMessage } from "../core/live/LiveSubChannel";
import {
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
const ROOM = "mchat_meeting";
const PIN_PARAMS = { memoryKiB: 1024, iterations: 1 };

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

describe("guests in calls on a real server (HTTP)", () => {
  jest.setTimeout(240000);
  const crypto = new NodeCryptoAdapter();
  let httpServer: Server;
  let mindooServer: MindooDBServer;
  let baseUrl: string;
  let dataDir: string;
  let systemAdmin: PrivateUserId;

  beforeEach(async () => {
    const factory = new BaseMindooTenantFactory(new IsolatedInMemoryStoreFactory(), crypto);
    dataDir = `/tmp/mindoodb-guest-calls-${Date.now()}-${Math.random().toString(16).slice(2)}`;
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
    mindooServer = new MindooDBServer(dataDir, SERVER_PASSWORD, undefined, config);
    ({ httpServer, baseUrl } = await startServer(mindooServer));
  }, 60000);

  afterEach(async () => {
    if (httpServer) {
      // Open event streams would keep `close()` waiting forever.
      httpServer.closeAllConnections();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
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
      guestMeetings?: "off" | "members";
      guestChats?: "off" | "members";
      guestTicketLimits?: { maxLifetimeMs?: number; maxBytes?: number };
      disableAllAccessChecksAndPolicies?: boolean;
    } = {},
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

    // The room of the call: both members can read it.
    const room = await openDb(karsten, ROOM);
    await room.createDocument({ initialValues: { text: "agenda" } });
    await push(karsten, ROOM);
    await pull(jane, ROOM);

    return { tenantId, admin, adminKey, karsten, karstenUser, jane, janeUser, directory, pushDirectory };
  }
  type Setup = Awaited<ReturnType<typeof setup>>;

  async function until(condition: () => boolean, ms = 8000): Promise<void> {
    const end = Date.now() + ms;
    while (!condition()) {
      if (Date.now() > end) throw new Error("timed out");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  const text = (event: StoreLiveEvent) => Buffer.from(event.payload, "base64").toString("utf8");
  const bytes = (value: string) => new Uint8Array(Buffer.from(value, "utf8"));

  async function knockTicket(t: Setup, input: Record<string, unknown> = {}) {
    const directory = (await t.karsten.openDirectory()) as MindooTenantDirectory;
    const ticket = await directory.createGuestTicket!({
      mode: "knock",
      dbId: ROOM,
      displayName: "Meeting with Karsten",
      expiresAt: Date.now() + 2 * 60 * 60 * 1000,
      ...input,
    } as never);
    await push(t.karsten, USER_DIRECTORY_DB_ID);
    return ticket;
  }

  /** A member's stream on the room: lobby and call channels. */
  async function listen(tenant: MindooTenant, channels: string[]) {
    const remote = (await tenant.connectToServer(baseUrl, ROOM)) as ClientNetworkContentAddressedStore;
    const heard: StoreLiveEvent[] = [];
    let state = "";
    const stop = remote.subscribeToLive((event) => heard.push(event), { channels, onState: (s) => (state = s) });
    await until(() => state === "connected");
    return { remote, heard, stop };
  }

  test("a guest knocks, is let in by its own key, talks in the call and is put out", async () => {
    const t = await setup();
    const ticket = await knockTicket(t);
    expect(ticket.record.mode).toBe("knock");
    expect(ticket.record.pin).toBeUndefined();

    const karstenLobby = await listen(t.karsten, ["lobby", "call:c1"]);
    const janeLobby = await listen(t.jane, ["lobby", "call:c1"]);

    // The guest: its own keys, then the knock ticket without a PIN.
    const keys = await createGuestCallKeys(crypto);
    const knock = await GuestTicketSession.signIn({
      serverUrl: baseUrl,
      tenantId: t.tenantId,
      privateKeyPkcs8: ticket.privateKeyPkcs8!,
      pin: "",
      cryptoAdapter: crypto,
    });
    const lobby = new GuestLiveChannel({ serverUrl: baseUrl, tenantId: t.tenantId, dbId: ROOM, token: () => knock.token, cryptoAdapter: crypto });
    const atGuest: StoreLiveEvent[] = [];
    const guestAbort = new AbortController();
    let guestOpen = false;
    void lobby.listen((event) => atGuest.push(event), { signal: guestAbort.signal, onOpen: () => (guestOpen = true) }).catch(() => undefined);
    await until(() => guestOpen);

    // The knock reaches both members on the lobby, with the guest's stream id.
    const knockPayload = JSON.stringify({ name: "Herr Meier", signingKey: keys.signingPublicKey, encryptionKey: keys.encryptionPublicKey });
    await lobby.publish(bytes(knockPayload), { channel: "lobby" });
    await until(() => karstenLobby.heard.length === 1 && janeLobby.heard.length === 1);
    const heardKnock = karstenLobby.heard[0]!;
    expect(heardKnock).toMatchObject({ dbId: ROOM, channel: "lobby", sender: `$guest:${ticket.ticketId}`, from: lobby.clientId });
    expect(JSON.parse(text(heardKnock)).name).toBe("Herr Meier");

    // A knock ticket knocks, nothing else: no call channel, no main channel, no answers to others, no documents.
    await expect(lobby.publish(bytes("x"), { channel: "call:c1" })).rejects.toThrow(/lobby|denied|403/i);
    await expect(lobby.publish(bytes("x"), { channel: "lobby", to: karstenLobby.remote.liveClientId })).rejects.toThrow();
    await expect(
      lobby.listen(() => undefined, { channels: ["call:c1"] }),
    ).rejects.toThrow(/may not listen|denied|403/i);
    const knockStore = knock.openStore(ROOM);
    await expect(knockStore.findNewEntries([])).rejects.toThrow(/denied|knock/i);

    // Karsten admits the guest's own key and answers on the lobby, sealed to that key.
    const karstenDirectory = (await t.karsten.openDirectory()) as MindooTenantDirectory;
    const admission = await karstenDirectory.createGuestAdmission!({
      ticketId: ticket.ticketId,
      guestSigningKey: keys.signingPublicKey,
      guestEncryptionKey: keys.encryptionPublicKey,
    });
    expect(admission.record.rights).toEqual(["call"]);
    await push(t.karsten, USER_DIRECTORY_DB_ID);
    const callKey = "call-key-for-c1";
    const answer = await sealForPublicKey(crypto, keys.encryptionPublicKey, bytes(JSON.stringify({ admit: admission.admissionId, callId: "c1", callKey })));
    await karstenLobby.remote.publishLive(bytes(JSON.stringify(answer)), { channel: "lobby", to: heardKnock.from });
    await until(() => atGuest.length === 1);
    expect(atGuest[0]).toMatchObject({ channel: "lobby", addressed: true });
    const opened = JSON.parse(Buffer.from(await openSealedForKey(crypto, keys.decryptionKey, JSON.parse(text(atGuest[0]!)))).toString("utf8"));
    expect(opened).toMatchObject({ admit: admission.admissionId, callKey });
    // The answer went to the guest only, not to Jane on the same lobby.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(janeLobby.heard).toHaveLength(1);
    guestAbort.abort();

    // The guest signs in with its own key and talks on the call channel.
    const admitted = await signInAdmittedGuest({ serverUrl: baseUrl, tenantId: t.tenantId, keys, cryptoAdapter: crypto });
    expect(admitted.admissionId).toBe(admission.admissionId);
    const call = new GuestLiveChannel({ serverUrl: baseUrl, tenantId: t.tenantId, dbId: ROOM, token: () => admitted.token, cryptoAdapter: crypto });
    const inCall: StoreLiveEvent[] = [];
    const callAbort = new AbortController();
    let callOpen = false;
    const callEnded = call
      .listen((event) => inCall.push(event), { channels: ["call:c1"], signal: callAbort.signal, onOpen: () => (callOpen = true) })
      .then(() => "ended", (error: Error) => error.message);
    await until(() => callOpen);
    await karstenLobby.remote.publishLive(bytes("here:karsten"), { channel: "call:c1" });
    await until(() => inCall.length === 1);
    expect(text(inCall[0]!)).toBe("here:karsten");
    await call.publish(bytes("here:guest"), { channel: "call:c1" });
    await until(() => janeLobby.heard.some((event) => event.channel === "call:c1" && text(event) === "here:guest"));
    // Main channel and lobby stay closed to an admitted guest; so do other calls and the documents.
    await expect(call.publish(bytes("x"), { channel: "lobby" })).rejects.toThrow(/call channels|denied|403/i);
    await expect(call.listen(() => undefined, { channels: ["lobby"] })).rejects.toThrow(/may not listen|403/i);
    const guestStoreAttempt = await fetch(`${baseUrl}/${t.tenantId}/sync/docs/findNewEntries`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${admitted.token}` },
      body: JSON.stringify({ dbId: ROOM, haveIds: [] }),
    });
    expect(guestStoreAttempt.status).toBeGreaterThanOrEqual(400);

    // Jane (not the one who admitted) puts the guest out.
    const janeDirectory = (await t.jane.openDirectory()) as MindooTenantDirectory;
    await pull(t.jane, USER_DIRECTORY_DB_ID);
    await janeDirectory.revokeGuestAdmission!(admission.admissionId);
    await push(t.jane, USER_DIRECTORY_DB_ID);
    await expect(call.publish(bytes("still here?"), { channel: "call:c1" })).rejects.toThrow();
    await expect(signInAdmittedGuest({ serverUrl: baseUrl, tenantId: t.tenantId, keys, cryptoAdapter: crypto })).rejects.toThrow(
      GuestCallSignInError,
    );
    callAbort.abort();
    await callEnded;

    karstenLobby.stop();
    janeLobby.stop();
  });

  test("a knock ticket with a PIN needs it, and the tenant can switch guests in calls off", async () => {
    const t = await setup();
    const ticket = await knockTicket(t, { pin: "4711 abc", pinParams: PIN_PARAMS });
    const signIn = (pin: string) =>
      GuestTicketSession.signIn({ serverUrl: baseUrl, tenantId: t.tenantId, privateKeyPkcs8: ticket.privateKeyPkcs8!, pin, cryptoAdapter: crypto });
    await expect(signIn("")).rejects.toThrow(/PIN is required/);
    await expect(signIn("wrong")).rejects.toThrow(GuestTicketSignInError);
    await expect(signIn("4711ABC")).resolves.toBeDefined();

    // A ticket that is not valid yet.
    const later = await knockTicket(t, { validFrom: Date.now() + 60 * 60 * 1000 });
    await expect(
      GuestTicketSession.signIn({ serverUrl: baseUrl, tenantId: t.tenantId, privateKeyPkcs8: later.privateKeyPkcs8!, pin: "", cryptoAdapter: crypto }),
    ).rejects.toThrow(/not valid yet/);

    await t.directory.setDefaultAccessPolicy!({ disableAllAccessChecksAndPolicies: true, guestMeetings: "off" }, t.adminKey, PASSWORD);
    await t.pushDirectory();
    await expect(signIn("4711abc")).rejects.toThrow(/switched off/);
  });

  test("signed sub-channel messages: members see who knocked and which guest speaks; forgeries are dropped", async () => {
    const t = await setup();
    const ticket = await knockTicket(t);
    const karstenRemote = (await t.karsten.connectToServer(baseUrl, ROOM)) as ClientNetworkContentAddressedStore;
    const lobby = openLiveSubChannel(t.karsten, karstenRemote, { dbId: ROOM, channel: "lobby" });
    const call = openLiveSubChannel(t.karsten, karstenRemote, { dbId: ROOM, channel: "call:c2" });
    const atLobby: LiveSubMessage[] = [];
    const atCall: LiveSubMessage[] = [];
    lobby.onMessage((m) => atLobby.push(m));
    call.onMessage((m) => atCall.push(m));
    await until(() => lobby.state === "connected" && call.state === "connected");
    // Both sub-channels of one store share one event stream (browsers allow six connections per server).
    expect((mindooServer as unknown as { syncEventBus: { listenerCount: number } }).syncEventBus.listenerCount).toBe(1);

    const keys = await createGuestCallKeys(crypto);
    const knock = await GuestTicketSession.signIn({ serverUrl: baseUrl, tenantId: t.tenantId, privateKeyPkcs8: ticket.privateKeyPkcs8!, pin: "", cryptoAdapter: crypto });
    const guestLobby = new GuestLiveChannel({ serverUrl: baseUrl, tenantId: t.tenantId, dbId: ROOM, token: () => knock.token, cryptoAdapter: crypto, keys });
    const atGuest: StoreLiveEvent[] = [];
    const abort = new AbortController();
    let open = false;
    void guestLobby.listen((e) => atGuest.push(e), { signal: abort.signal, onOpen: () => (open = true) }).catch(() => undefined);
    await until(() => open);

    await guestLobby.publish(bytes("knock knock"), { channel: "lobby" });
    await until(() => atLobby.length === 1);
    expect(atLobby[0]!.sender).toEqual({ kind: "knock", ticketId: ticket.ticketId });
    expect(atLobby[0]!.signingKey).toBe(keys.signingPublicKey);
    expect(Buffer.from(atLobby[0]!.payload).toString()).toBe("knock knock");
    expect(atCall).toHaveLength(0);

    // Karsten's answer is signed with his device key; the guest checks it.
    await lobby.send(bytes("come in"), { to: atLobby[0]!.stream });
    await until(() => atGuest.length === 1);
    const answer = await guestLobby.open(atGuest[0]!);
    expect(answer && Buffer.from(answer.payload).toString()).toBe("come in");
    expect(answer!.signingKey).toBe((await t.karsten.getCurrentUserId()).userSigningPublicKey);
    abort.abort();

    const directory = (await t.karsten.openDirectory()) as MindooTenantDirectory;
    const admission = await directory.createGuestAdmission!({ ticketId: ticket.ticketId, guestSigningKey: keys.signingPublicKey, guestEncryptionKey: keys.encryptionPublicKey });
    await push(t.karsten, USER_DIRECTORY_DB_ID);
    const admitted = await signInAdmittedGuest({ serverUrl: baseUrl, tenantId: t.tenantId, keys, cryptoAdapter: crypto });
    const guestCall = new GuestLiveChannel({ serverUrl: baseUrl, tenantId: t.tenantId, dbId: ROOM, token: () => admitted.token, cryptoAdapter: crypto, keys });
    await guestCall.publish(bytes("hello from the guest"), { channel: "call:c2" });
    await until(() => atCall.length === 1);
    expect(atCall[0]!.sender).toEqual({ kind: "guest", admissionId: admission.admissionId });

    // Same token, another key: the envelope does not match the admission, the message is dropped.
    const impostor = new GuestLiveChannel({ serverUrl: baseUrl, tenantId: t.tenantId, dbId: ROOM, token: () => admitted.token, cryptoAdapter: crypto, keys: await createGuestCallKeys(crypto) });
    await impostor.publish(bytes("I am Karsten"), { channel: "call:c2" });
    // Raw bytes without a signature are dropped too.
    await new GuestLiveChannel({ serverUrl: baseUrl, tenantId: t.tenantId, dbId: ROOM, token: () => admitted.token, cryptoAdapter: crypto }).publish(bytes("raw"), { channel: "call:c2" });
    await guestCall.publish(bytes("second"), { channel: "call:c2" });
    await until(() => atCall.length === 2);
    expect(Buffer.from(atCall[1]!.payload).toString()).toBe("second");

    lobby.close();
    call.close();
  });

  test("a guest with chat rights reads the chat from its admission on and writes only its own messages", async () => {
    const t = await setup();
    // A private chat in the room: the group document's key series encrypts every message.
    const room = await openDb(t.karsten, ROOM);
    const group = await room.createDocument({ id: "group", assumeUniqueId: true, recipients: [t.janeUser.username], initialValues: { form: "chat" } } as never);
    await room.createDocument({ id: "m_202612_before", assumeUniqueId: true, groupKeyDocId: "group", initialValues: { text: "before the guest" } } as never);
    await push(t.karsten, ROOM);

    const ticket = await knockTicket(t);
    const keys = await createGuestCallKeys(crypto);
    const karstenDirectory = (await t.karsten.openDirectory()) as MindooTenantDirectory;
    const admission = await karstenDirectory.createGuestAdmission!({
      ticketId: ticket.ticketId,
      guestSigningKey: keys.signingPublicKey,
      guestEncryptionKey: keys.encryptionPublicKey,
      rights: ["call", "chatRead", "chatWrite", "attachments"],
      readFrom: Date.now(),
      chat: { groupDocId: "group", readPrefixes: ["m_", "mg_"], writePrefix: "mg_" },
      expiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000,
    } as never);
    const writePrefix = `mg_${admission.admissionId}_`;
    expect((admission.record as { chat?: { writePrefix?: string } }).chat?.writePrefix).toBe(writePrefix);
    await push(t.karsten, USER_DIRECTORY_DB_ID);
    // The guest becomes a reader of the group, without the earlier history.
    await room.addRecipients(group, [{ devicePem: keys.encryptionPublicKey, label: "guest" }], { history: "none" });
    const after = await room.createDocument({ id: "m_202612_after", assumeUniqueId: true, groupKeyDocId: "group", initialValues: { text: "welcome" } } as never);
    await room.changeDoc(after, async (d) => {
      await d.addAttachment(new Uint8Array(Buffer.from("agenda from karsten")), "agenda.txt", "text/plain");
    });
    await room.createDocument({ id: "gl_secretlobbykey1", assumeUniqueId: true, groupKeyDocId: "group", initialValues: { key: "lobby" } } as never);
    await push(t.karsten, ROOM);
    await room.pushChangesTo(await t.karsten.connectToServer(baseUrl, ROOM, StoreKind.attachments), { storeKind: StoreKind.attachments } as never);

    // An edit of the earlier message after the admission stays out too (judged by the document's creation).
    const before = await room.getDocument("m_202612_before");
    await room.changeDoc(before, (d) => {
      (d.getData() as Record<string, unknown>).text = "edited later";
    });
    await push(t.karsten, ROOM);
    const admitted = await signInAdmittedGuest({ serverUrl: baseUrl, tenantId: t.tenantId, keys, cryptoAdapter: crypto });
    const chat = new GuestChat({ serverUrl: baseUrl, tenantId: t.tenantId, dbId: ROOM, groupDocId: "group", writePrefix, keys, token: () => admitted.token, cryptoAdapter: crypto });
    let docs = await chat.refresh();
    expect(chat.canRead).toBe(true);
    // Only the chat's documents from the admission on: not the earlier message, not the lobby key.
    expect(docs.map((doc) => [doc.docId, doc.data.text])).toEqual([["m_202612_after", "welcome"]]);
    // Nor as metadata: the lobby key's entries are unknown to the guest.
    const karstenMetas = await (await openDb(t.karsten, ROOM)).getStore().findNewEntries([]);
    const lobbyEntry = karstenMetas.find((meta) => meta.docId === "gl_secretlobbykey1")!;
    const guestStore = new (await import("../appendonlystores/network/ClientNetworkContentAddressedStore")).ClientNetworkContentAddressedStore(
      ROOM, StoreKind.docs,
      new (await import("../appendonlystores/network/HttpTransport")).HttpTransport({ baseUrl: `${baseUrl}/${t.tenantId}`, tenantId: t.tenantId, dbId: ROOM, storeKind: StoreKind.docs }),
      crypto, "$guest", keys.signingKey, keys.decryptionKey, undefined, keys.signingPublicKey,
    );
    guestStore.setExternalTokenProvider(async () => admitted.token);
    expect(await guestStore.getEntryMetadata(lobbyEntry.id)).toBeNull();
    expect(await guestStore.hasEntries([lobbyEntry.id])).toEqual([]);

    // The guest reads Karsten's file.
    const [agenda] = chat.attachmentsOf("m_202612_after");
    expect(agenda?.fileName).toBe("agenda.txt");
    expect(Buffer.from(await chat.readAttachment("m_202612_after", agenda!.attachmentId)).toString()).toBe("agenda from karsten");

    // A file on the guest's own message, larger than one chunk: Karsten reads it.
    const big = new Uint8Array(300 * 1024).map((_, i) => i % 251);
    const withFile = await chat.create("202612_g0", { form: "message", text: "my slides" }, [{ fileName: "slides.bin", mimeType: "application/octet-stream", data: big }]);
    {
      const karstenView = await pull(t.karsten, ROOM, true);
      const doc = await karstenView.getDocument(withFile);
      const [ref] = doc.getAttachments();
      expect(ref?.fileName).toBe("slides.bin");
      expect(Buffer.compare(Buffer.from(await doc.getAttachment(ref!.attachmentId)), Buffer.from(big))).toBe(0);
    }

    // The guest writes and edits its own message; Karsten reads both.
    const mine = await chat.create("202612_g1", { form: "message", text: "hello from the guest" });
    expect(mine).toBe(`${writePrefix}202612_g1`);
    await chat.update(mine, { text: "hello from the guest (edited)" });
    const karstenRoom = await pull(t.karsten, ROOM);
    expect((await karstenRoom.getDocument(mine)).getData().text).toBe("hello from the guest (edited)");
    // Nothing outside its prefix: the server refuses a message posing as a member's.
    const impostor = new GuestChat({ serverUrl: baseUrl, tenantId: t.tenantId, dbId: ROOM, groupDocId: "group", writePrefix: "m_", keys, token: () => admitted.token, cryptoAdapter: crypto });
    await impostor.refresh();
    await expect(impostor.create("202612_fake", { text: "I am Karsten" })).rejects.toThrow(/own documents/);

    docs = await chat.refresh();
    expect(docs.map((doc) => doc.docId)).toEqual(["m_202612_after", withFile, mine]);
    expect(docs.find((doc) => doc.docId === mine)?.mine).toBe(true);

    // Put out: the token stops working for the documents too.
    await karstenDirectory.revokeGuestAdmission!(admission.admissionId);
    await push(t.karsten, USER_DIRECTORY_DB_ID);
    await expect(chat.refresh()).rejects.toThrow();
  });
  test("chat invitations need the policy and a PIN, last up to 90 days and can be extended or ended", async () => {
    const DAY = 24 * 60 * 60 * 1000;
    const t = await setup();
    await expect(knockTicket(t, { purpose: "chat", pin: "4711", pinParams: PIN_PARAMS, expiresAt: Date.now() + 80 * DAY })).rejects.toThrow(/switched off/);
    await t.directory.setDefaultAccessPolicy!({ disableAllAccessChecksAndPolicies: true, guestChats: "members" }, t.adminKey, PASSWORD);
    await t.pushDirectory();
    await expect(knockTicket(t, { purpose: "chat", expiresAt: Date.now() + 80 * DAY })).rejects.toThrow(/need a PIN/);
    const ticket = await knockTicket(t, { purpose: "chat", pin: "4711", pinParams: PIN_PARAMS, expiresAt: Date.now() + 80 * DAY });
    expect(ticket.record.purpose).toBe("chat");

    const directory = (await t.karsten.openDirectory()) as MindooTenantDirectory;
    const admit = async (ticketId: string) => {
      const keys = await createGuestCallKeys(crypto);
      const admission = await directory.createGuestAdmission!({
        ticketId,
        guestSigningKey: keys.signingPublicKey,
        guestEncryptionKey: keys.encryptionPublicKey,
        rights: ["call", "chatRead", "chatWrite"],
        readFrom: Date.now(),
        chat: { groupDocId: "group", readPrefixes: ["m_", "mg_"], writePrefix: "mg_" },
        expiresAt: Date.now() + 80 * DAY,
      } as never);
      await push(t.karsten, USER_DIRECTORY_DB_ID);
      return { keys, admission };
    };
    const signIn = (keys: Awaited<ReturnType<typeof createGuestCallKeys>>) =>
      signInAdmittedGuest({ serverUrl: baseUrl, tenantId: t.tenantId, keys, cryptoAdapter: crypto });

    // A chat invitation lets the guest in for 80 days; a meeting's link caps it to a month.
    const invited = await admit(ticket.ticketId);
    expect(invited.admission.record.expiresAt).toBeGreaterThan(Date.now() + 79 * DAY);
    await expect(signIn(invited.keys)).resolves.toMatchObject({ admissionId: invited.admission.admissionId });
    const meetingTicket = await knockTicket(t);
    const meeting = await admit(meetingTicket.ticketId);
    expect(meeting.admission.record.expiresAt).toBeLessThan(Date.now() + 31 * DAY);

    // Ended early by an extension into the past, renewed by a later one.
    const ended = await directory.extendGuestAdmission!(invited.admission.admissionId, Date.now() - 1000);
    expect(ended).toBeLessThan(Date.now());
    await push(t.karsten, USER_DIRECTORY_DB_ID);
    await expect(signIn(invited.keys)).rejects.toThrow(/expired/);
    const renewed = await directory.extendGuestAdmission!(invited.admission.admissionId, Date.now() + 200 * DAY);
    expect(renewed).toBeLessThan(Date.now() + 90 * DAY);
    expect(renewed).toBeGreaterThan(Date.now() + 89 * DAY);
    await push(t.karsten, USER_DIRECTORY_DB_ID);
    // The guest learns the new end when it signs in.
    expect((await signIn(invited.keys)).expiresAt).toBe(renewed);
    expect((await directory.getGuestAdmission!(invited.admission.admissionId))?.record.expiresAt).toBe(renewed);

    // Jane, a member who can read the room, may extend too; a stranger's extension would count for nothing.
    const janeDirectory = (await t.jane.openDirectory()) as MindooTenantDirectory;
    await pull(t.jane, USER_DIRECTORY_DB_ID);
    await expect(janeDirectory.extendGuestAdmission!(invited.admission.admissionId, Date.now() + 10 * DAY)).resolves.toBeGreaterThan(Date.now());

    // Switched off: the invitation and its guests count for nothing.
    await t.directory.setDefaultAccessPolicy!({ disableAllAccessChecksAndPolicies: true, guestChats: "off" }, t.adminKey, PASSWORD);
    await t.pushDirectory();
    await expect(signIn(invited.keys)).rejects.toThrow(/switched off/);
    await expect(signIn(meeting.keys)).resolves.toBeDefined();
  });
});
