/**
 * What the Node server reads of a request that needs a sign-in: nothing
 * before it has checked the token.
 */
import fs from "fs";
import os from "os";
import path from "path";
import { Server } from "http";

import { IsolatedInMemoryStoreFactory } from "./_helpers/multiDevice";
import { BaseMindooTenantFactory } from "../core/BaseMindooTenantFactory";
import { authChallengeSigningBytes } from "../core/crypto/AuthChallenge";
import { decryptPrivateKey } from "../core/crypto/privateKeyEncryption";
import type { PrivateUserId } from "../core/types";
import { NodeCryptoAdapter } from "../node/crypto/NodeCryptoAdapter";
import { MindooDBServer } from "../node/server/MindooDBServer";

const PASSWORD = "pw";
const TENANT = "open-bodies";

describe("request bodies and the sign-in", () => {
  jest.setTimeout(120000);

  const cryptoAdapter = new NodeCryptoAdapter();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "mindoodb-open-bodies-"));
  let httpServer: Server;
  let baseUrl: string;
  let user: PrivateUserId;
  let admin: PrivateUserId;

  const post = (route: string, body: string, token?: string, contentType = "application/json") =>
    fetch(`${baseUrl}${route}`, {
      method: "POST",
      headers: { "Content-Type": contentType, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body,
    });

  const signIn = async (prefix: string, who: PrivateUserId, asked: Record<string, unknown>) => {
    const { challenge } = (await (await post(`${prefix}/challenge`, JSON.stringify(asked))).json()) as { challenge: string };
    const pkcs8 = await decryptPrivateKey(cryptoAdapter, who.userSigningKeyPair.privateKey, PASSWORD, "signing");
    const key = await cryptoAdapter.getSubtle().importKey("pkcs8", pkcs8, { name: "Ed25519" }, false, ["sign"]);
    const signature = await cryptoAdapter.getSubtle().sign({ name: "Ed25519" }, key, authChallengeSigningBytes(challenge));
    const answer = await post(
      `${prefix}/authenticate`,
      JSON.stringify({ challenge, signature: Buffer.from(signature).toString("base64") }),
    );
    return ((await answer.json()) as { token: string }).token;
  };

  beforeAll(async () => {
    const factory = new BaseMindooTenantFactory(new IsolatedInMemoryStoreFactory(), cryptoAdapter);
    const identity = await factory.createUserId("CN=open-bodies-server", PASSWORD);
    fs.writeFileSync(path.join(dataDir, "server.identity.json"), JSON.stringify(identity), "utf-8");
    fs.writeFileSync(path.join(dataDir, "trusted-servers.json"), "[]", "utf-8");
    admin = await factory.createUserId(`cn=admin/o=${TENANT}`, PASSWORD);
    user = await factory.createUserId(`cn=user/o=${TENANT}`, PASSWORD);
    const server = new MindooDBServer(dataDir, PASSWORD, undefined, {
      capabilities: {
        "ALL:/system/*": [{ username: admin.username, publicsignkey: admin.userSigningKeyPair.publicKey as string }],
      },
    });
    await new Promise<void>((resolve) => {
      httpServer = server.getApp().listen(0, "127.0.0.1", resolve);
    });
    baseUrl = `http://127.0.0.1:${(httpServer.address() as { port: number }).port}`;
    const { tenant } = await factory.createTenant({
      tenantId: TENANT,
      adminUser: admin,
      adminPassword: PASSWORD,
      appUser: user,
      userPassword: PASSWORD,
    });
    await tenant.publishToServer(baseUrl, {
      systemAdminUser: admin,
      systemAdminPassword: PASSWORD,
      adminUsername: admin.username,
    });
    const directory = await tenant.openDB("directory", { adminOnlyDb: true });
    await directory.pushChangesTo(await tenant.connectToServer(baseUrl, "directory"), {
      networkAuthOverride: { user: admin, password: PASSWORD },
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  test("without a valid token, the body of other requests is not read", async () => {
    // Parsed, this would be 400 (not JSON) or 413 (too large).
    const body = "x".repeat(6 * 1024 * 1024);
    for (const route of [
      `/${TENANT}/sync/docs/getEntries`,
      `/${TENANT}/sync/attachments/putEntries`,
      "/system/peer/tenant-bloom",
      "/system/trusted-servers",
      "/system/cluster/peers/other",
    ]) {
      for (const token of [undefined, "not.a.token"]) {
        expect([route, (await post(route, body, token)).status]).toEqual([route, 401]);
      }
    }
    const binary = await post(`/${TENANT}/sync/docs/putEntriesBinary`, body, undefined, "application/octet-stream");
    expect([binary.status, await binary.json()]).toEqual([401, expect.objectContaining({ type: "INVALID_TOKEN" })]);
  });

  test("whoever signed in may send as much as before", async () => {
    const id = "x".repeat(100_000);
    const member = await signIn(`/${TENANT}/auth`, user, { username: user.username });
    const asked = await post(`/${TENANT}/sync/docs/hasEntries`, JSON.stringify({ dbId: "directory", ids: [id] }), member);
    expect([asked.status, await asked.json()]).toEqual([200, { ids: [] }]);
    expect((await post(`/${TENANT}/sync/docs/hasEntries`, "x".repeat(6 * 1024 * 1024), member)).status).toBe(413);

    const operator = await signIn("/system/auth", admin, {
      username: admin.username,
      publicsignkey: admin.userSigningKeyPair.publicKey,
    });
    // Parsed and then refused for its content.
    expect((await post("/system/trusted-servers", JSON.stringify({ name: id }), operator)).status).toBe(400);
  });
});
