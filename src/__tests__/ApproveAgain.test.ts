import {
  addPerson,
  IsolatedInMemoryStoreFactory,
  makeTenant,
  syncAll,
  type DeviceHandle,
  type MultiDeviceFixture,
} from "./_helpers/multiDevice";
import { BaseMindooTenantFactory } from "../core/BaseMindooTenantFactory";
import type { BaseMindooTenantDirectory } from "../core/BaseMindooTenantDirectory";
import { USER_DIRECTORY_DB_ID, type JoinRequest } from "../core/types";
import { lookupDeviceInTenant } from "../server/DeviceDiscoveryService";
import type { TenantManager } from "../server/TenantManager";

describe("join approval after a removal, and once more", () => {
  jest.setTimeout(240000);

  let fixture: MultiDeviceFixture;
  let alice: DeviceHandle;

  const ask = async (): Promise<JoinRequest> => {
    const factory = new BaseMindooTenantFactory(new IsolatedInMemoryStoreFactory(), fixture.crypto);
    const user = await factory.createUserId("", "phone-pass-123");
    await factory.ensureUserKeyPair!(user, "phone-pass-123");
    return factory.createJoinRequest(user, { label: "phone" });
  };
  const letIn = (request: JoinRequest, username: string) =>
    alice.tenant.approveJoinRequest(request, {
      adminSigningKey: fixture.adminUser.userSigningKeyPair.privateKey,
      adminPassword: fixture.adminPassword,
      username,
      allowDeviceSelfGrant: true,
    });
  const withTenantKey = async () => {
    const directory = await alice.tenant.openDirectory();
    const all = await directory.listKeyDistributions!();
    return all.find((d) => d.keyId === "default")?.pushtoUsernames;
  };
  const written = () =>
    Promise.all(
      ["directory", USER_DIRECTORY_DB_ID].map(async (id) => {
        const db = await alice.tenant.openDB(id, id === "directory" ? { adminOnlyDb: true } : undefined);
        return (await db.getStore().getAllIds()).length;
      }),
    );

  beforeEach(async () => {
    fixture = await makeTenant({ tenantId: "tenant-approve-again" });
    alice = await addPerson(fixture, "alice", "laptop");
    await syncAll(fixture, "directory");
  });

  it("lets people in after somebody was removed", async () => {
    await letIn(await ask(), "CN=cleo/O=team");
    const directory = await alice.tenant.openDirectory();
    await directory.revokeUser(
      "CN=cleo/O=team",
      {},
      fixture.adminUser.userSigningKeyPair.privateKey,
      fixture.adminPassword,
    );
    await letIn(await ask(), "CN=emil/O=team");
    expect(await withTenantKey()).toEqual(["CN=emil/O=team"]);
    // And whoever was removed can come back.
    await letIn(await ask(), "CN=cleo/O=team");
    expect(await withTenantKey()).toEqual(["CN=emil/O=team", "CN=cleo/O=team"]);
  });

  it("writes nothing new when the same request is approved again", async () => {
    for (const name of ["CN=bob/O=team", "CN=eve/O=team", alice.username]) {
      const request = await ask();
      await letIn(request, name);
      const before = await written();
      await letIn(request, name);
      await letIn(request, name);
      expect(await written()).toEqual(before);
    }
  });

  it("keeps the User-Key and the wipe of another device while the person still has one", async () => {
    const keys = () => alice.tenant.getUserKeyManager!().publishedUserKeyFor("CN=cleo/O=team");
    const admin = [fixture.adminUser.userSigningKeyPair.privateKey, fixture.adminPassword] as const;
    const directory = (await alice.tenant.openDirectory()) as BaseMindooTenantDirectory;
    const first = await ask();
    const lost = await ask();
    await letIn(first, "CN=cleo/O=team");
    await letIn(lost, "CN=cleo/O=team");
    await directory.requestDeviceWipe("CN=cleo/O=team", [lost.signingPublicKey], ...admin);
    const before = await keys();
    await letIn(await ask(), "CN=cleo/O=team");
    expect((await keys())!.publicKey).toBe(before!.publicKey);
    expect((await directory.getUserSigningKeyUniverse("CN=cleo/O=team")).wipeRequested).toEqual([lost.signingPublicKey]);

    // Nobody is left: whoever comes now brings the key that counts.
    await directory.revokeUser("CN=cleo/O=team", {}, ...admin);
    const back = await ask();
    await letIn(back, "CN=cleo/O=team");
    expect((await keys())!.publicKey).toBe(back.userPublicKey);
  });

  // Otherwise a device that asks to come back joins before it is let in again, and wipes itself.
  it("does not name a removed device a member until it is let in again", async () => {
    const admin = [fixture.adminUser.userSigningKeyPair.privateKey, fixture.adminPassword] as const;
    const directory = (await alice.tenant.openDirectory()) as BaseMindooTenantDirectory;
    const phone = await ask();
    const server = {
      getTenant: async () => ({
        directory,
        context: { config: { adminSigningPublicKey: "sign", adminEncryptionPublicKey: "encrypt" } },
      }),
    } as unknown as TenantManager;
    const isMember = async () => (await lookupDeviceInTenant(server, "t", phone.signingPublicKey)) !== null;
    await letIn(phone, "CN=cleo/O=team");
    expect(await isMember()).toBe(true);
    for (const requestDataWipe of [false, true]) {
      await directory.revokeUser("CN=cleo/O=team", { requestDataWipe }, ...admin);
      expect(await isMember()).toBe(false);
      await letIn(phone, "CN=cleo/O=team");
      expect(await isMember()).toBe(true);
      expect((await directory.getUserSigningKeyUniverse("CN=cleo/O=team")).wipeRequested).toEqual([]);
    }
  });
});
