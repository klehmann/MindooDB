/**
 * Device discovery through the key index, over a local HTTP server with real
 * tenants: one person in two tenants plus a tenant they are not in, a device
 * certified by the person (docs/userkeys.md §9.6), and a device that is
 * granted later. Discovery must find every tenant of the person and must not
 * load the tenants that do not know the device.
 */
import fs from "fs";
import { Server } from "http";

import { IsolatedInMemoryStoreFactory } from "./_helpers/multiDevice";
import { BaseMindooTenantFactory } from "../core/BaseMindooTenantFactory";
import { NodeCryptoAdapter } from "../node/crypto/NodeCryptoAdapter";
import { MindooDBServer } from "../node/server/MindooDBServer";
import {
  DEFAULT_TENANT_KEY_ID,
  PUBLIC_INFOS_KEY_ID,
  USER_DIRECTORY_DB_ID,
  type MindooTenant,
  type PrivateUserId,
} from "../core/types";
import type { ServerConfig } from "../server/types";
import type { BaseMindooTenantDirectory } from "../core/BaseMindooTenantDirectory";
import type { DeviceKeyIndex } from "../server/DeviceKeyIndex";
import type { TenantManager } from "../server/TenantManager";

const DEVICE1_PASSWORD = "device1-pass";
const DEVICE2_PASSWORD = "device2-pass";
const SYSTEM_ADMIN_PASSWORD = "sysadmin-pass";
const SERVER_PASSWORD = "server-dcert-pass";

async function startServer(
  server: MindooDBServer,
): Promise<{ httpServer: Server; baseUrl: string }> {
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

async function pushDb(
  tenant: MindooTenant,
  baseUrl: string,
  dbId: string,
  auth?: { user: PrivateUserId; password: string },
): Promise<void> {
  const local = await tenant.openDB(
    dbId,
    dbId === "directory" ? { adminOnlyDb: true } : undefined,
  );
  const remote = await tenant.connectToServer(baseUrl, dbId);
  const result = await local.pushChangesTo(
    remote,
    auth ? { networkAuthOverride: auth } : undefined,
  );
  expect(result.cancelled).toBe(false);
}

async function pullDb(tenant: MindooTenant, baseUrl: string, dbId: string): Promise<void> {
  const local = await tenant.openDB(
    dbId,
    dbId === "directory" ? { adminOnlyDb: true } : undefined,
  );
  const remote = await tenant.connectToServer(baseUrl, dbId);
  await local.pullChangesFrom(remote);
  await local.syncStoreChanges();
}


async function createPublishedTenant(
  factory: BaseMindooTenantFactory,
  baseUrl: string,
  tenantId: string,
  appUser: PrivateUserId,
  systemAdmin: PrivateUserId,
): Promise<{ tenant: MindooTenant; adminUser: PrivateUserId }> {
  const adminUser = await factory.createUserId(`cn=admin/o=${tenantId}`, DEVICE1_PASSWORD);
  const { tenant } = await factory.createTenant({
    tenantId,
    adminUser,
    adminPassword: DEVICE1_PASSWORD,
    appUser,
    userPassword: DEVICE1_PASSWORD,
  });
  tenant.noteUserDirectoryFetched!();
  await tenant.reconcileUserKeys!({ allowSelfCreate: true });
  await tenant.publishToServer(baseUrl, {
    systemAdminUser: systemAdmin,
    systemAdminPassword: SYSTEM_ADMIN_PASSWORD,
    adminUsername: adminUser.username,
  });
  const adminAuth = { user: adminUser, password: DEVICE1_PASSWORD };
  await pushDb(tenant, baseUrl, "directory", adminAuth);
  await pushDb(tenant, baseUrl, USER_DIRECTORY_DB_ID);
  return { tenant, adminUser };
}

async function waitFor(condition: () => boolean, timeoutMs = 5000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > until) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Read every tenant the index still has pending, until none is left. */
async function settleIndex(index: DeviceKeyIndex): Promise<void> {
  // Change events of the last pushes arrive shortly after the push returned.
  await new Promise((resolve) => setTimeout(resolve, 200));
  for (let round = 0; round < 10; round++) {
    const pending = index.pendingTenants();
    if (pending.length === 0) return;
    for (const id of pending) await index.refreshNow(id);
  }
  throw new Error(`index did not settle: ${index.pendingTenants().join(", ")}`);
}

describe("device discovery through the key index", () => {
  jest.setTimeout(240000);

  test("finds every tenant of a person and loads no other tenant", async () => {
    const cryptoAdapter = new NodeCryptoAdapter();
    const dataDir = `/tmp/mindoodb-dkidx-server-${Date.now()}`;
    fs.mkdirSync(dataDir, { recursive: true });

    const bootstrapFactory = new BaseMindooTenantFactory(new IsolatedInMemoryStoreFactory(), cryptoAdapter);
    const serverIdentity = await bootstrapFactory.createUserId("CN=dkidx-server", SERVER_PASSWORD);
    fs.writeFileSync(`${dataDir}/server.identity.json`, JSON.stringify(serverIdentity, null, 2), "utf-8");
    fs.writeFileSync(`${dataDir}/trusted-servers.json`, "[]", "utf-8");
    const systemAdmin = await bootstrapFactory.createUserId("cn=sysadmin/o=dkidx-server", SYSTEM_ADMIN_PASSWORD);
    const config: ServerConfig = {
      capabilities: {
        "ALL:/system/*": [
          { username: systemAdmin.username, publicsignkey: systemAdmin.userSigningKeyPair.publicKey as string },
        ],
      },
    };

    const server = new MindooDBServer(dataDir, SERVER_PASSWORD, undefined, config);
    const index = (server as unknown as { deviceKeyIndex: DeviceKeyIndex }).deviceKeyIndex;
    const tenantManager = (server as unknown as { tenantManager: TenantManager }).tenantManager;
    const { httpServer, baseUrl } = await startServer(server);

    try {
      const stamp = Date.now().toString(16);
      const tenantA = `dkidx-a-${stamp}`;
      const tenantB = `dkidx-b-${stamp}`;
      const tenantOther = `dkidx-other-${stamp}`;

      // Karsten is in tenants A and B with the same device (one key pair).
      const karstenFactory = new BaseMindooTenantFactory(new IsolatedInMemoryStoreFactory(), cryptoAdapter);
      const karsten = await karstenFactory.createUserId(`cn=karsten/o=${stamp}`, DEVICE1_PASSWORD);
      await karstenFactory.ensureUserKeyPair(karsten, DEVICE1_PASSWORD);
      const a = await createPublishedTenant(karstenFactory, baseUrl, tenantA, karsten, systemAdmin);
      await createPublishedTenant(
        new BaseMindooTenantFactory(new IsolatedInMemoryStoreFactory(), cryptoAdapter),
        baseUrl,
        tenantB,
        karsten,
        systemAdmin,
      );
      // Somebody else's tenant.
      const otherFactory = new BaseMindooTenantFactory(new IsolatedInMemoryStoreFactory(), cryptoAdapter);
      const stranger = await otherFactory.createUserId(`cn=stranger/o=${stamp}`, DEVICE1_PASSWORD);
      await otherFactory.ensureUserKeyPair(stranger, DEVICE1_PASSWORD);
      const other = await createPublishedTenant(otherFactory, baseUrl, tenantOther, stranger, systemAdmin);

      // Karsten's second device, certified in tenant A (no grant entry of its own).
      const directoryA = (await a.tenant.openDirectory()) as BaseMindooTenantDirectory;
      await directoryA.setDeviceSelfGrant(
        karsten.username,
        await a.tenant.getDeviceSelfGrantPublicKey!(),
        a.adminUser.userSigningKeyPair.privateKey,
        DEVICE1_PASSWORD,
      );
      const tabletFactory = new BaseMindooTenantFactory(new IsolatedInMemoryStoreFactory(), cryptoAdapter);
      const tablet = await tabletFactory.createUserId(karsten.username, DEVICE2_PASSWORD);
      await a.tenant.issueDeviceCertificate!(
        {
          signingPublicKey: tablet.userSigningKeyPair.publicKey,
          encryptionPublicKey: tablet.userEncryptionKeyPair.publicKey,
        },
        "Tablet",
      );
      const adminAuthA = { user: a.adminUser, password: DEVICE1_PASSWORD };
      await pushDb(a.tenant, baseUrl, "directory", adminAuthA);
      await pushDb(a.tenant, baseUrl, USER_DIRECTORY_DB_ID);

      // Let the index catch up with all writes.
      await settleIndex(index);

      const getTenant = jest.spyOn(tenantManager, "getTenant");
      const discovered = async (factory: BaseMindooTenantFactory, user: PrivateUserId, password: string) =>
        (await factory.discoverTenantsOnServer(baseUrl, { user, password })).map((d) => d.tenantId).sort();

      // One device, two tenants: both found.
      getTenant.mockClear();
      expect(await discovered(karstenFactory, karsten, DEVICE1_PASSWORD)).toEqual([tenantA, tenantB].sort());
      expect(getTenant.mock.calls.map(([id]) => id)).not.toContain(tenantOther);

      // The certified tablet: found in A only, through the certificate.
      getTenant.mockClear();
      expect(await discovered(tabletFactory, tablet, DEVICE2_PASSWORD)).toEqual([tenantA]);
      expect(new Set(getTenant.mock.calls.map(([id]) => id))).toEqual(new Set([tenantA]));

      // A device no tenant knows: answered without loading any tenant.
      const unknownFactory = new BaseMindooTenantFactory(new IsolatedInMemoryStoreFactory(), cryptoAdapter);
      const unknown = await unknownFactory.createUserId(`cn=nobody/o=${stamp}`, DEVICE2_PASSWORD);
      getTenant.mockClear();
      expect(await discovered(unknownFactory, unknown, DEVICE2_PASSWORD)).toEqual([]);
      expect(getTenant).not.toHaveBeenCalled();

      // The stranger certifies a phone after the index was built: the push
      // marks the tenant as changed, so the very next discovery already finds
      // it, and after the refresh the phone is in the index.
      const changed = jest.spyOn(index, "markChanged");
      const directoryOther = (await other.tenant.openDirectory()) as BaseMindooTenantDirectory;
      await directoryOther.setDeviceSelfGrant(
        stranger.username,
        await other.tenant.getDeviceSelfGrantPublicKey!(),
        other.adminUser.userSigningKeyPair.privateKey,
        DEVICE1_PASSWORD,
      );
      const phoneFactory = new BaseMindooTenantFactory(new IsolatedInMemoryStoreFactory(), cryptoAdapter);
      const phone = await phoneFactory.createUserId(stranger.username, DEVICE2_PASSWORD);
      await other.tenant.issueDeviceCertificate!(
        {
          signingPublicKey: phone.userSigningKeyPair.publicKey,
          encryptionPublicKey: phone.userEncryptionKeyPair.publicKey,
        },
        "Phone",
      );
      await pushDb(other.tenant, baseUrl, "directory", { user: other.adminUser, password: DEVICE1_PASSWORD });
      await pushDb(other.tenant, baseUrl, USER_DIRECTORY_DB_ID);
      // The change event is published right after the write was stored.
      await waitFor(() => changed.mock.calls.some(([id]) => id === tenantOther));
      changed.mockRestore();
      expect(await discovered(phoneFactory, phone, DEVICE2_PASSWORD)).toEqual([tenantOther]);

      await settleIndex(index);
      expect((await index.candidates(phone.userSigningKeyPair.publicKey)).indexed).toEqual([tenantOther]);
      getTenant.mockClear();
      expect(await discovered(phoneFactory, phone, DEVICE2_PASSWORD)).toEqual([tenantOther]);
      expect(new Set(getTenant.mock.calls.map(([id]) => id))).toEqual(new Set([tenantOther]));
      getTenant.mockRestore();
    } finally {
      index.stop();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
