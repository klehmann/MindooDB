import {
  addPerson,
  IsolatedInMemoryStoreFactory,
  makeTenant,
  syncAll,
  type DeviceHandle,
  type MultiDeviceFixture,
} from "./_helpers/multiDevice";
import { BaseMindooTenantFactory } from "../core/BaseMindooTenantFactory";
import { USER_DIRECTORY_DB_ID, type JoinRequest } from "../core/types";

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
});
