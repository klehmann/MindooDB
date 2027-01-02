/**
 * A device that its owner certified (docs/userkeys.md §9.6) on the Cloudflare
 * host: the certificates are in `userdirectory`, which has an object of its
 * own, and the other objects have to know them. The same with the Node server:
 * DeviceCertificatesServer.
 *
 * Opt-in like CloudflareWorker:
 *   MINDOODB_CLOUDFLARE_TESTS=1 WRANGLER_BIN=/path/to/wrangler pnpm test CloudflareOwnDevices
 */

import { findWrangler, startCloudflareWorker, type RunningWorker } from "./_helpers/cloudflareWorker";
import { IsolatedInMemoryStoreFactory } from "./_helpers/multiDevice";
import { BaseMindooTenantFactory } from "../core/BaseMindooTenantFactory";
import type { BaseMindooTenantDirectory } from "../core/BaseMindooTenantDirectory";
import { NodeCryptoAdapter } from "../node/crypto/NodeCryptoAdapter";
import {
  DEFAULT_TENANT_KEY_ID,
  PUBLIC_INFOS_KEY_ID,
  USER_DIRECTORY_DB_ID,
  type MindooTenant,
  type PrivateUserId,
} from "../core/types";

const enabled = process.env.MINDOODB_CLOUDFLARE_TESTS === "1" && findWrangler() !== null;
const describeWorker = enabled ? describe : describe.skip;

const DEVICE1_PASSWORD = "device1-pass";
const DEVICE2_PASSWORD = "device2-pass";
const SYSTEM_ADMIN_PASSWORD = "sysadmin-pass";
const SERVER_PASSWORD = "cf-own-devices-pass";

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

describeWorker("certified device on Cloudflare (wrangler dev)", () => {
  jest.setTimeout(240_000);

  const cryptoAdapter = new NodeCryptoAdapter();
  let worker: RunningWorker;
  let systemAdmin: PrivateUserId;

  beforeAll(async () => {
    const bootstrap = new BaseMindooTenantFactory(new IsolatedInMemoryStoreFactory(), cryptoAdapter);
    // Workers' PBKDF2 tops out at 100 000 iterations.
    const globals = globalThis as { __MINDOODB_PBKDF2_ITERATIONS?: number };
    globals.__MINDOODB_PBKDF2_ITERATIONS = 100_000;
    const serverIdentity = await bootstrap.createUserId("CN=cf-own-devices", SERVER_PASSWORD);
    delete globals.__MINDOODB_PBKDF2_ITERATIONS;
    systemAdmin = await bootstrap.createUserId("cn=sysadmin/o=cf-test", SYSTEM_ADMIN_PASSWORD);
    worker = await startCloudflareWorker({ serverIdentity, serverPassword: SERVER_PASSWORD, systemAdmin });
  });

  afterAll(async () => {
    await worker?.stop();
  });

  test("Device 2, certified by Device 1, discovers the tenant, reads and writes", async () => {
    const tenantId = `cf-own-${Date.now().toString(16)}`;
    const device1Name = `cn=karsten/o=${tenantId}`;
    const adminName = `cn=admin/o=${tenantId}`;

    const device1Factory = new BaseMindooTenantFactory(
      new IsolatedInMemoryStoreFactory(),
      cryptoAdapter,
    );
    // Same as Haven: the founding device holds a distinct admin identity
    // plus the first app user. `openTenant` refuses to use the admin as
    // currentUser, so Device 1 operates as karsten and only uses the admin
    // key for privileged directory writes / join approval.
    const adminUser = await device1Factory.createUserId(adminName, DEVICE1_PASSWORD);
    const device1User = await device1Factory.createUserId(device1Name, DEVICE1_PASSWORD);
    await device1Factory.ensureUserKeyPair(device1User, DEVICE1_PASSWORD);

    const created = await device1Factory.createTenant({
      tenantId,
      adminUser,
      adminPassword: DEVICE1_PASSWORD,
      appUser: device1User,
      userPassword: DEVICE1_PASSWORD,
    });
    const device1Tenant = created.tenant;

    device1Tenant.noteUserDirectoryFetched!();
    const minted = await device1Tenant.reconcileUserKeys!({ allowSelfCreate: true });
    expect(minted.state).toBe("approved");

    const mainDb = await device1Tenant.openDB("main");
    const seedDoc = await mainDb.createDocument();
    const seedDocId = seedDoc.getId();
    await mainDb.changeDoc(seedDoc, (d) => {
      d.getData().title = "from-device-1";
    });

    await device1Tenant.publishToServer(worker.baseUrl, {
      systemAdminUser: systemAdmin,
      systemAdminPassword: SYSTEM_ADMIN_PASSWORD,
      adminUsername: adminUser.username,
    });

    const adminAuth = { user: adminUser, password: DEVICE1_PASSWORD };
    await pushDb(device1Tenant, worker.baseUrl, "directory", adminAuth);
    await pushDb(device1Tenant, worker.baseUrl, USER_DIRECTORY_DB_ID);
    await pushDb(device1Tenant, worker.baseUrl, "main");

    // The admin lets this person vouch for their own devices.
    const directory = (await device1Tenant.openDirectory()) as BaseMindooTenantDirectory;
    await directory.setDeviceSelfGrant(
      device1User.username,
      await device1Tenant.getDeviceSelfGrantPublicKey!(),
      adminUser.userSigningKeyPair.privateKey,
      DEVICE1_PASSWORD,
    );

    // Device 2: its own keys, no join request, nothing on the grant.
    const device2Factory = new BaseMindooTenantFactory(
      new IsolatedInMemoryStoreFactory(),
      cryptoAdapter,
    );
    const device2User = await device2Factory.createUserId(device1User.username, DEVICE2_PASSWORD);
    const { docId } = await device1Tenant.issueDeviceCertificate!(
      {
        signingPublicKey: device2User.userSigningKeyPair.publicKey,
        encryptionPublicKey: device2User.userEncryptionKeyPair.publicKey,
      },
      "Tablet",
    );
    await pushDb(device1Tenant, worker.baseUrl, "directory", adminAuth);
    await pushDb(device1Tenant, worker.baseUrl, USER_DIRECTORY_DB_ID);

    const deliveries = await device2Factory.discoverTenantsOnServer(worker.baseUrl, {
      user: device2User,
      password: DEVICE2_PASSWORD,
    });
    expect(deliveries.map((d) => d.tenantId)).toContain(tenantId);
    const delivery = deliveries.find((d) => d.tenantId === tenantId)!;
    expect(delivery.wrappedPublicInfosKey).toBeTruthy();

    const joined = await device2Factory.bootstrapTenantFromDelivery(delivery, {
      user: device2User,
      password: DEVICE2_PASSWORD,
      serverUrl: worker.baseUrl,
    });
    expect(await joined.keyBag.get("doc", tenantId, PUBLIC_INFOS_KEY_ID)).toBeTruthy();
    await pullDb(joined.tenant, worker.baseUrl, "directory");
    await pullDb(joined.tenant, worker.baseUrl, USER_DIRECTORY_DB_ID);
    joined.tenant.noteUserDirectoryFetched!();
    await joined.tenant.reconcileUserKeys!();
    await joined.tenant.reconcileKeyDistributionsForCurrentUser!();
    expect(await joined.tenant.hasDecryptionKey!(DEFAULT_TENANT_KEY_ID)).toBe(true);

    await pullDb(joined.tenant, worker.baseUrl, "main");
    const device2Main = await joined.tenant.openDB("main");
    expect((await device2Main.getDocument(seedDocId)).getData().title).toBe("from-device-1");

    // Device 2 writes; the server accepts the push and Device 1 reads it.
    const written = await device2Main.createDocument({ initialValues: { title: "from-device-2" } });
    await pushDb(joined.tenant, worker.baseUrl, "main");
    await pullDb(device1Tenant, worker.baseUrl, "main");
    const device1Main = await device1Tenant.openDB("main");
    expect((await device1Main.getDocument(written.getId())).getData().title).toBe("from-device-2");

    // Withdrawn: also an object that knew the certificate refuses the device.
    await device1Tenant.revokeOwnDeviceCertificate!(docId);
    await pushDb(device1Tenant, worker.baseUrl, USER_DIRECTORY_DB_ID);
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    await expect(pullDb(joined.tenant, worker.baseUrl, "main")).rejects.toThrow();
    await pullDb(device1Tenant, worker.baseUrl, "main");

  });
});
