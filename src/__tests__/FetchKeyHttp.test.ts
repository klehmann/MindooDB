/** Fetch keys (docs/network-sync-protocol.md §5.5.1) against a real server over HTTP. */
import fs from "fs";
import os from "os";
import path from "path";
import type { Server } from "http";

import { IsolatedInMemoryStoreFactory } from "./_helpers/multiDevice";
import { tokenFor } from "./_helpers/eventStreamScenario";
import { fetchInBackground, openStoreWithFetchKey } from "../appendonlystores/network/fetchInBackground";
import { BaseMindooTenantFactory } from "../core/BaseMindooTenantFactory";
import { InMemoryContentAddressedStore } from "../core/appendonlystores/InMemoryContentAddressedStore";
import type { SyncScanCursorRecord } from "../core/appendonlystores/syncStores";
import type { NetworkTransport } from "../core/appendonlystores/network/NetworkTransport";
import { StoreKind } from "../core/appendonlystores/types";
import { authChallengeSigningBytes } from "../core/crypto/AuthChallenge";
import { importFetchSigningKey, signFetchKeyCertificate, type FetchKey } from "../core/fetchkeys";
import type { MindooTenant, PrivateUserId } from "../core/types";
import { NodeCryptoAdapter } from "../node/crypto/NodeCryptoAdapter";
import { createMindooDBServerIrohHandler } from "../node/server/IrohServerRpc";
import { MindooDBServer } from "../node/server/MindooDBServer";

const DAY = 24 * 60 * 60 * 1000;
const TENANT = "fetching";

describe("fetch keys over HTTP", () => {
  jest.setTimeout(120_000);
  const crypto = new NodeCryptoAdapter();
  const password = "pass-123";
  let dataDir: string;
  let httpServer: Server;
  let server: MindooDBServer;
  let baseUrl: string;
  let factory: BaseMindooTenantFactory;
  let tenant: MindooTenant;
  let adminUser: PrivateUserId;
  let appUser: PrivateUserId;
  let key: FetchKey;

  const push = async (dbId: string) => {
    const isDirectory = dbId === "directory";
    const db = await tenant.openDB(dbId, isDirectory ? { adminOnlyDb: true } : undefined);
    await db.pushChangesTo(
      await tenant.connectToServer(baseUrl, dbId),
      isDirectory ? { networkAuthOverride: { user: adminUser, password } } : undefined,
    );
  };
  const addNote = async (title: string) => {
    const db = await tenant.openDB("notes");
    await db.changeDoc(await db.createDocument(), (d) => {
      d.getData().title = title;
    });
    await push("notes");
  };
  const localStore = (dbId: string) => new InMemoryContentAddressedStore(dbId, StoreKind.docs);
  const post = async (route: string, body: unknown, token?: string) => {
    const response = await fetch(`${baseUrl}/${TENANT}/${route}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const signIn = async (fetchKey: FetchKey) => {
    const { status, body } = await post("auth/challenge", { fetchKey: fetchKey.certificate });
    expect(status).toBe(200);
    const signature = await crypto
      .getSubtle()
      .sign({ name: "Ed25519" }, await importFetchSigningKey(crypto, fetchKey), authChallengeSigningBytes(body.challenge) as BufferSource);
    return (await post("auth/authenticate", { challenge: body.challenge, signature: Buffer.from(signature).toString("base64") }))
      .body.token as string;
  };

  beforeAll(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "mindoodb-fetchkey-"));
    factory = new BaseMindooTenantFactory(new IsolatedInMemoryStoreFactory(), crypto);
    const sysadmin = await factory.createUserId("cn=sysadmin/o=fetching", password);
    fs.writeFileSync(
      path.join(dataDir, "server.identity.json"),
      JSON.stringify(await factory.createUserId("CN=fetch-server", password)),
    );
    server = new MindooDBServer(dataDir, password, undefined, {
      capabilities: {
        "ALL:/system/*": [{ username: sysadmin.username, publicsignkey: sysadmin.userSigningKeyPair.publicKey as string }],
      },
    });
    await new Promise<void>((resolve, reject) => {
      httpServer = server.getApp().listen(0, "127.0.0.1", resolve);
      httpServer.on("error", reject);
    });
    baseUrl = `http://127.0.0.1:${(httpServer.address() as { port: number }).port}`;
    adminUser = await factory.createUserId("cn=admin/o=fetching", password);
    appUser = await factory.createUserId("cn=anna/o=fetching", password);
    ({ tenant } = await factory.createTenant({
      tenantId: TENANT,
      adminUser,
      adminPassword: password,
      appUser,
      userPassword: password,
    }));
    await tenant.publishToServer(baseUrl, {
      systemAdminUser: sysadmin,
      systemAdminPassword: password,
      adminUsername: adminUser.username,
    });
    await push("directory");
    await addNote("first");
    key = await tenant.createFetchKey();
  });

  afterAll(async () => {
    httpServer.closeAllConnections();
    await new Promise((resolve) => httpServer.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  test("brings the entries of several databases, and only new ones the next time", async () => {
    const saved = new Map<string, SyncScanCursorRecord>();
    const cursors = {
      get: (id: string) => saved.get(id) ?? null,
      save: (id: string, record: SyncScanCursorRecord) => void saved.set(id, record),
      delete: (id: string) => void saved.delete(id),
    };
    const targets = ["directory", "notes"].map((dbId) => ({ dbId, target: localStore(dbId), cursors }));
    // What the app keeps is JSON.
    const kept = JSON.parse(JSON.stringify(key)) as FetchKey;
    const first = await fetchInBackground(crypto, baseUrl, kept, targets);
    expect(first.complete).toBe(true);
    expect(first.received.directory).toBeGreaterThan(0);
    const mine = await (await tenant.openDB("notes")).getStore().getAllIds();
    expect((await targets[1].target.getAllIds()).sort()).toEqual([...mine].sort());
    const [id] = mine;
    const [copy] = await targets[1].target.getEntries([id]);
    const [own] = await (await tenant.openDB("notes")).getStore().getEntries([id]);
    expect(Buffer.from(copy.encryptedData).equals(Buffer.from(own.encryptedData))).toBe(true);

    expect((await fetchInBackground(crypto, baseUrl, kept, targets)).received).toEqual({ directory: 0, notes: 0 });
    await addNote("second");
    expect((await fetchInBackground(crypto, baseUrl, kept, targets)).received.notes).toBeGreaterThan(0);

    const stopped = new AbortController();
    stopped.abort();
    expect(await fetchInBackground(crypto, baseUrl, kept, targets, { signal: stopped.signal })).toMatchObject({
      complete: false,
    });
  });

  test("the token only reads", async () => {
    const token = await signIn(key);
    const payload = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
    expect(payload.fetchEncryptionPublicKey).toBe(key.certificate.encryptionPublicKey);
    for (const route of ["scanEntriesSince", "findNewEntries", "getEntries"]) {
      expect([route, (await post(`sync/docs/${route}`, { dbId: "notes", ids: [], existingIds: [], haveIds: [] }, token)).status]).toEqual([route, 200]);
    }
    for (const [route, body] of [
      ["sync/docs/putEntries", { dbId: "notes", entries: [] }],
      ["sync/docs/hasEntries", { dbId: "notes", ids: [] }],
      ["sync/docs/publishLive", { dbId: "notes", payload: "x" }],
      ["guest-tickets/status", { ticketIds: [] }],
    ] as const) {
      expect([route, (await post(route, body, token)).status]).toEqual([route, 401]);
    }
    const events = await fetch(`${baseUrl}/${TENANT}/sync/docs/events?dbId=notes`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(events.status).toBe(401);
    const auth = await (server as any).tenantManager.getAuthService(TENANT);
    expect(await auth.validateToken(token)).toBeNull();
    expect(await auth.renewForOpenStream(token)).toBeNull();
  });

  test("the same over Iroh", async () => {
    const manager = (server as any).tenantManager;
    const handler = createMindooDBServerIrohHandler({
      getServerPublicInfo: () => null,
      listTenantPublicInfosFingerprints: async () => [],
      getAuthService: (id: string) => manager.getAuthService(id),
      getServerStore: (id: string, dbId: string, kind: StoreKind) => manager.getServerStore(id, dbId, kind),
    } as any);
    const ctx = { tenantId: TENANT, dbId: "notes", storeKind: StoreKind.docs };
    const transport = new Proxy({} as NetworkTransport, {
      get: (_, method) =>
        ["requestChallenge", "authenticate", "getCapabilities", "scanEntriesSince", "getStoreHead", "getIdBloomSummary", "getEntriesSessionWrapped", "putEntries"].includes(String(method))
          ? (...args: unknown[]) => handler(String(method), args, ctx)
          : undefined,
    });
    const store = await openStoreWithFetchKey(crypto, baseUrl, "notes", StoreKind.docs, key, { transport });
    const ids = (await store.scanEntriesSince(null, 10)).entries.map((entry) => entry.id);
    expect(await store.getEntries(ids)).toHaveLength(ids.length);
    await expect(store.putEntries(await store.getEntries(ids))).rejects.toThrow(/token/i);
  });

  test("refuses a certificate that is not good", async () => {
    const own = await tenant.createFetchKey({ renew: key, lifetimeMs: DAY });
    expect(own.signingPrivateKey).toBe(key.signingPrivateKey);
    expect(own.certificate.expiresAt - own.certificate.issuedAt).toBe(DAY);
    await expect(tenant.createFetchKey({ renew: key, lifetimeMs: 91 * DAY })).rejects.toThrow(/at most 90 days/);

    const signer = await importFetchSigningKey(crypto, key);
    const now = Date.now();
    const signed = (changes: object) => signFetchKeyCertificate(crypto, signer, { ...own.certificate, ...changes });
    const selfMade = { deviceSigningPublicKey: key.certificate.signingPublicKey };
    const stranger = await factory.createUserId("cn=eve/o=fetching", password);
    const cases: Array<[unknown, RegExp]> = [
      [{}, /malformed/],
      ["text", /malformed/],
      [{ ...own.certificate, expiresAt: own.certificate.expiresAt + 1 }, /did not sign/],
      [{ ...own.certificate, tenantId: "other" }, /another tenant/],
      [{ ...own.certificate, encryptionPublicKey: stranger.userEncryptionKeyPair.publicKey }, /did not sign/],
      [await signed({}), /did not sign/],
      [await signed(selfMade), /a key of its own/],
      [await signed({ ...selfMade, signingPublicKey: stranger.userSigningKeyPair.publicKey }), /no access/],
      [{ ...own.certificate, issuedAt: now - 2 * DAY, expiresAt: now - 1 }, /expired/],
      [{ ...own.certificate, issuedAt: now + DAY, expiresAt: now + 2 * DAY }, /not valid yet/],
      [{ ...own.certificate, expiresAt: now + 91 * DAY }, /too long/],
    ];
    for (const [fetchKey, why] of cases) {
      const { status, body } = await post("auth/challenge", { fetchKey });
      expect([status, body.type]).toEqual([403, "USER_REVOKED"]);
      expect(body.error).toMatch(why);
    }
    // The certificate is public, so it alone is good for nothing.
    const { body } = await post("auth/challenge", { fetchKey: own.certificate });
    const answer = await post("auth/authenticate", { challenge: body.challenge, signature: Buffer.alloc(64).toString("base64") });
    expect(answer.status).toBe(401);
  });

  test("the token does not outlive the certificate", async () => {
    const token = await signIn(await tenant.createFetchKey({ renew: key, lifetimeMs: 60_000 }));
    const { iat, exp } = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
    expect(exp - iat).toBeLessThanOrEqual(60);
  });

  test("an older server is told apart", async () => {
    const transport = {
      getIdentity: () => "older-server",
      requestChallenge: () => (server as any).tenantManager
        .getAuthService(TENANT)
        .then((auth: any) => auth.generateChallenge(undefined, { signingPublicKey: key.certificate.signingPublicKey })),
    } as unknown as NetworkTransport;
    const store = await openStoreWithFetchKey(crypto, baseUrl, "notes", StoreKind.docs, key, { transport });
    await expect(store.scanEntriesSince(null, 1)).rejects.toThrow(/does not know fetch keys/);
  });

  test.each(["removed", "wiped"])("ends with a device that is %s", async (how) => {
    const name = `cn=ben-${how}/o=fetching`;
    const phone = await factory.createUserId(name, password);
    const directory = await tenant.openDirectory();
    const adminKey = adminUser.userSigningKeyPair.privateKey;
    await directory.registerUser(factory.toPublicUserId(phone), adminKey, password);
    await push("directory");
    const { createFetchKey } = await import("../core/fetchkeys");
    const { ed25519FromPkcs8 } = await import("../core/userkeys/generationSignature");
    const { decryptPrivateKey } = await import("../core/crypto/privateKeyEncryption");
    const pkcs8 = await decryptPrivateKey(crypto, phone.userSigningKeyPair.privateKey as any, password, "signing");
    const bens = await createFetchKey(
      crypto,
      {
        tenantId: TENANT,
        signingPublicKey: phone.userSigningKeyPair.publicKey as string,
        signingKey: (await ed25519FromPkcs8(crypto, new Uint8Array(pkcs8))).privateKey,
      },
      { renew: key },
    );
    const token = await signIn(bens);
    const body = { dbId: "directory", cursor: null, limit: 1 };
    expect((await post("sync/docs/scanEntriesSince", body, token)).status).toBe(200);

    if (how === "removed") {
      await directory.updateUserGrant!(name, { revokeSigningKeys: [phone.userSigningKeyPair.publicKey] }, adminKey, password);
    } else {
      await directory.requestDeviceWipe!(name, [phone.userSigningKeyPair.publicKey as string], adminKey, password);
    }
    await push("directory");
    expect((await post("sync/docs/scanEntriesSince", body, token)).status).toBe(401);
    const targets = [{ dbId: "directory", target: localStore("directory") }];
    await expect(fetchInBackground(crypto, baseUrl, bens, targets)).rejects.toMatchObject({ type: "USER_REVOKED" });
    // Others are not affected.
    expect((await fetchInBackground(crypto, baseUrl, key, targets)).complete).toBe(true);
    expect(await tokenFor(baseUrl, TENANT, appUser, password)).toBeTruthy();
  });
});
