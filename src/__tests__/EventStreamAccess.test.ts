/** Open event streams end when their subscriber loses access. */
import fs from "fs";
import os from "os";
import path from "path";
import type { Server } from "http";

import { IsolatedInMemoryStoreFactory } from "./_helpers/multiDevice";
import { runEventStreamRevocationScenario, tokenFor } from "./_helpers/eventStreamScenario";
import { BaseMindooTenantFactory } from "../core/BaseMindooTenantFactory";
import { NodeCryptoAdapter } from "../node/crypto/NodeCryptoAdapter";
import { MindooDBServer } from "../node/server/MindooDBServer";
import { EventStreamAccess } from "../server/EventStreamAccess";

describe("EventStreamAccess", () => {
  const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

  test("checks when a directory of the tenant changes, and ends the stream once", async () => {
    let allowed = true;
    let checks = 0;
    let ends = 0;
    const access = new EventStreamAccess("acme", async () => (checks++, allowed), () => ends++);
    const change = { tenantId: "acme", dbId: "directory", storeKind: "docs" };
    access.onChange({ ...change, dbId: "notes" });
    access.onChange({ ...change, tenantId: "other" });
    access.onChange({ ...change, storeKind: "attachments" });
    await settle();
    expect(checks).toBe(0);

    access.onChange(change);
    await settle();
    access.onChange({ ...change, dbId: "userdirectory" });
    await settle();
    expect([checks, ends]).toEqual([2, 0]);

    allowed = false;
    access.verify();
    await settle();
    expect(ends).toBe(1);
    access.stop();
    access.verify();
    await settle();
    expect([checks, ends]).toEqual([3, 1]);
  });

  test("a change during a check is checked once more; a failing check ends the stream", async () => {
    const waiting: Array<(result: boolean | Error) => void> = [];
    let ends = 0;
    const access = new EventStreamAccess(
      "acme",
      () =>
        new Promise((resolve, reject) =>
          waiting.push((result) => (result instanceof Error ? reject(result) : resolve(result))),
        ),
      () => ends++,
    );
    for (let i = 0; i < 5; i++) access.verify();
    expect(waiting).toHaveLength(1);
    waiting[0](true);
    await settle();
    expect(waiting).toHaveLength(2);
    waiting[1](new Error("gone"));
    await settle();
    expect([waiting.length, ends]).toEqual([2, 1]);
  });
});

describe("a server over HTTP", () => {
  jest.setTimeout(120_000);
  const crypto = new NodeCryptoAdapter();
  const password = "pass-123";
  let dataDir: string;
  let httpServer: Server;
  let baseUrl: string;
  let server: MindooDBServer;
  let setup: Awaited<ReturnType<typeof publishTenant>>;

  async function publishTenant() {
    const factory = new BaseMindooTenantFactory(new IsolatedInMemoryStoreFactory(), crypto);
    const sysadmin = await factory.createUserId("cn=sysadmin/o=events", password);
    fs.writeFileSync(
      path.join(dataDir, "server.identity.json"),
      JSON.stringify(await factory.createUserId("CN=event-server", password)),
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
    const adminUser = await factory.createUserId("cn=admin/o=events", password);
    const appUser = await factory.createUserId("cn=anna/o=events", password);
    const { tenant } = await factory.createTenant({
      tenantId: "events",
      adminUser,
      adminPassword: password,
      appUser,
      userPassword: password,
    });
    await tenant.publishToServer(baseUrl, {
      systemAdminUser: sysadmin,
      systemAdminPassword: password,
      adminUsername: adminUser.username,
    });
    const push = async (dbId: string) => {
      const isDirectory = dbId === "directory";
      const db = await tenant.openDB(dbId, isDirectory ? { adminOnlyDb: true } : undefined);
      await db.pushChangesTo(
        await tenant.connectToServer(baseUrl, dbId),
        isDirectory ? { networkAuthOverride: { user: adminUser, password } } : undefined,
      );
    };
    await push("directory");
    return { factory, tenant, adminUser, appUser, push };
  }

  beforeAll(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "mindoodb-events-"));
    setup = await publishTenant();
  });

  afterAll(async () => {
    httpServer.closeAllConnections();
    await new Promise((resolve) => httpServer.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  test("ends the streams of a removed device", async () => {
    await runEventStreamRevocationScenario({ baseUrl, adminPassword: password, ...setup });
  });

  test("an expired token does not end a stream, and is good for nothing else", async () => {
    const token = await tokenFor(baseUrl, "events", setup.appUser, password);
    const auth = await (server as any).tenantManager.getAuthService("events");
    const now = Date.now();
    const clock = jest.spyOn(Date, "now").mockImplementation(() => now + 48 * 3_600_000);
    try {
      expect(await auth.validateToken(token)).toBeNull();
      const request = {
        method: "GET",
        path: "/events/sync/docs/events",
        params: {},
        query: {},
        body: {},
        headers: { authorization: `Bearer ${token}` },
        tenantId: "events",
      };
      const core = (server as any).core;
      expect(await core.mayKeepEventStream(request, "docs")).toBe(true);
      expect(await auth.renewForOpenStream(`${token.slice(0, -4)}AAAA`)).toBeNull();
      expect((await core.sync("events", request, "docs")).status).toBe(401);
    } finally {
      clock.mockRestore();
    }
  });

  test("returns an entry once, however often its id is asked for", async () => {
    const db = await setup.tenant.openDB("notes");
    const doc = await db.createDocument();
    await setup.push("notes");
    const remote = await setup.tenant.connectToServer(baseUrl, "notes");
    const [id] = (await remote.findNewEntriesForDoc([], doc.getId())).map((entry) => entry.id);
    const token = await tokenFor(baseUrl, "events", setup.appUser, password);
    const response = await fetch(`${baseUrl}/events/sync/docs/getEntries`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ dbId: "notes", ids: Array.from({ length: 50 }, () => id), sessionKeyWrap: true }),
    });
    expect(response.status).toBe(200);
    expect(((await response.json()) as { entries: unknown[] }).entries).toHaveLength(1);
  });

  test("takes only small bodies before a sign-in", async () => {
    const post = async (route: string, kilobytes: number) => {
      const response = await fetch(`${baseUrl}${route}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ x: "x".repeat(kilobytes * 1024) }),
      });
      await response.text();
      return response.status;
    };
    for (const route of [
      "/device/challenge",
      "/device/discover",
      "/system/auth/challenge",
      "/system/peer/challenge",
      "/events/auth/challenge",
      "/events/auth/authenticate",
      "/events/guest-tickets/status",
      "/events/join-requests",
    ]) {
      expect([route, await post(route, 100)]).toEqual([route, 413]);
      expect([route, await post(route, 10)]).not.toEqual([route, 413]);
    }
    // Signed-in devices send entries in large requests.
    expect(await post("/events/sync/docs/putEntries", 1000)).toBe(401);
  });
});
