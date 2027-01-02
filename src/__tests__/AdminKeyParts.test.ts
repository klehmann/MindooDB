/**
 * An administrator key in parts (docs/userkeys.md §13): the format of the
 * parts and of the emergency code, and the documents on several devices.
 */
import {
  ADMIN_KEY_REQUEST_PATIENCE_MS,
  combineAdminKeyParts,
  generateAdminKeySecret,
  makeAdminKeyParts,
  createAdminEmergencyCode,
  readAdminEmergencyCode,
} from "../core/recovery";
import { StoreKind } from "../core/appendonlystores/types";
import {
  createStoreIrohHandler,
  IrohPeerStore,
  listenForIrohPeers,
} from "../core/appendonlystores/network/IrohNetworkTransport";
import { createLoopbackIrohPair } from "../core/appendonlystores/network/IrohStreamIO";
import { decryptPrivateKey } from "../core/crypto/privateKeyEncryption";
import { USER_DIRECTORY_DB_ID, type PrivateUserId } from "../core/types";
import { NodeCryptoAdapter } from "../node/crypto/NodeCryptoAdapter";
import {
  addDevice,
  addPerson,
  makeTenant,
  revokeDevice,
  syncAll,
  type DeviceHandle,
  type MultiDeviceFixture,
} from "./_helpers/multiDevice";
import { createTestWitness } from "./_helpers/witnessingStore";

/** Made with the implementation in Haven, with throwaway secrets. */
const FROM_HAVEN = [
  {
    "secret": "3f1c9a0e7b2d4c6a8e0f1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f",
    "admin": "cn=admin/o=Zoë & Söhne",
    "parts": [
      {
        "x": 1,
        "y": "A6+fUuBomCnYwzzNxgVi8VRlKUlyZVdV67TqZg9rlAfKwoxeT4D1TD8agiBikQDnEnZ3dTYq6RrxN0kgoa3aQw=="
      },
      {
        "x": 2,
        "y": "U+92AZBze/3yOy4ty6+eWuBlAji3afgMmNaTYEF5aaTWz0vv1U1Szdhouh9oY6+MjqS+oT/3n5Ksy87sBu71LA=="
      },
      {
        "x": 3,
        "y": "YybYMEl607EdmiCEOcnKyoxlGxf0bZ07QAFNYnt3y8UrPf+Ao//GsoVGWwpuxMpc+ur57Ti8ROpun7OokiYZCQ=="
      },
      {
        "x": 100,
        "y": "HbebKfII2YuR4nzpanzPq+JlQ3j16oFrnObYrN4rGl5Dbk1HPAQgX/JOi8An9daVqx5/1xaoMSlDmpCHdNA8vQ=="
      },
      {
        "x": 249,
        "y": "KHrCgSwR4wEZwZtOqnXSIE5lSSQFqDSg39/4jU7Mhan5rqJXJojpXPaP5AxEtWNSkLXNXejcztS2h7KJvYAIRA=="
      },
      {
        "x": 255,
        "y": "iPoLJ8wnPrJNKr+VsDoxbT1lH8aUsHESORsKgdLoZPTBtDcuCQm8RSNrlHJQSiaEswpE7vp9It8MZKcK6AZWmg=="
      }
    ],
    "sheet": "mdb://admin-key/eyJ2IjoxLCJ1IjoiY249YWRtaW4vbz1ab8OrICYgU8O2aG5lIiwicyI6W1syNTAsImVEb3IwbHdLQU5Vek9ZbXVwOTh1aS9wbFlsWEFwSnY1ckwyQml3RGVlQXJsbzJYbXZFVk8zUkg5M0ROT1I4dzVER2NFaWVFQnVGenJlelZGR3NNbkt3PT0iXSxbMjUxLCJTUE9GNDRVRHFKbmNtSWNIVmJsNkc1WmxlM3FEb1A3T2RHcGZpVHJRMm1zWVVkR0p5dmZhb2t6VFBTWkk0S25wZUNsRHhlWktZeVFwTDBnQmpndkxEZz09Il1dfQ"
  },
  {
    "secret": "Zoë",
    "admin": "cn=admin/o=Zoë & Söhne",
    "parts": [
      {
        "x": 1,
        "y": "cjYrDQ=="
      },
      {
        "x": 2,
        "y": "Ct0I/A=="
      },
      {
        "x": 3,
        "y": "IoTgWg=="
      },
      {
        "x": 100,
        "y": "Y3RCDA=="
      },
      {
        "x": 249,
        "y": "wTI00Q=="
      },
      {
        "x": 255,
        "y": "Mf9yKA=="
      }
    ],
    "sheet": "mdb://admin-key/eyJ2IjoxLCJ1IjoiY249YWRtaW4vbz1ab8OrICYgU8O2aG5lIiwicyI6W1syNTAsInVka1hJQT09Il0sWzI1MSwia1lEL2hnPT0iXV19"
  }
];

describe("administrator key parts", () => {
  const crypto = new NodeCryptoAdapter();

  test.each(FROM_HAVEN)("the same parts and emergency code as Haven ($secret)", async ({ secret, admin, parts, sheet }) => {
    expect(await makeAdminKeyParts(crypto, secret, parts.map((p) => p.x))).toEqual(parts);
    for (const a of parts) {
      for (const b of parts) {
        if (a.x === b.x) expect(() => combineAdminKeyParts([a, b])).toThrow("Two different parts");
        else expect(combineAdminKeyParts([a, a, b])).toBe(secret);
      }
    }
    expect(await createAdminEmergencyCode(crypto, admin, secret)).toBe(sheet);
    const printed = ` ${sheet.slice(0, 30)}\n ${sheet.slice(30)}`;
    expect(readAdminEmergencyCode(printed)).toMatchObject({ adminUsername: admin, secret });
  });

  test("refuses what does not fit", async () => {
    const [one, two] = [generateAdminKeySecret(crypto), generateAdminKeySecret(crypto)];
    expect(one).toMatch(/^[0-9a-f]{64}$/);
    expect(one).not.toBe(two);
    const mixed = [...(await makeAdminKeyParts(crypto, one, [1])), ...(await makeAdminKeyParts(crypto, two, [2]))];
    let combined: string | null = null;
    try {
      combined = combineAdminKeyParts(mixed);
    } catch {
      // not even text
    }
    expect([one, two]).not.toContain(combined);
    expect(() => combineAdminKeyParts([])).toThrow();
    expect(() => combineAdminKeyParts(mixed.slice(0, 1))).toThrow();
    await expect(makeAdminKeyParts(crypto, "", [1])).rejects.toThrow();
    for (const x of [0, 256, 1.5]) await expect(makeAdminKeyParts(crypto, one, [x])).rejects.toThrow();
    const code = await createAdminEmergencyCode(crypto, "cn=admin/o=team", one);
    for (const bad of ["", "hello", "mdb://admin-key/", code.slice(0, -9), "mdb://admin-key/e30"]) {
      expect(() => readAdminEmergencyCode(bad)).toThrow();
    }
  });
});

describe("an administrator key on several devices of one person", () => {
  let fixture: MultiDeviceFixture;
  let phone: DeviceHandle;
  let tablet: DeviceHandle;
  let laptop: DeviceHandle;
  let dave: DeviceHandle;
  jest.setTimeout(120000);

  /** Everything goes through the host, so every other device gets the receipts. */
  const sync = async (devices = fixture.devices) => {
    for (const device of [...devices, ...devices]) await syncAll(fixture, USER_DIRECTORY_DB_ID, [fixture.host, device]);
  };
  const opens = async (admin: PrivateUserId, secret: string) =>
    (await decryptPrivateKey(fixture.crypto, admin.userEncryptionKeyPair.privateKey, secret, "encryption")).byteLength > 0;
  const share = (device: DeviceHandle, admin = fixture.adminUser, adminPassword = fixture.adminPassword) =>
    device.tenant.shareAdminKey!({ admin, adminPassword });

  async function publishUserKey(device: DeviceHandle): Promise<void> {
    await device.factory.ensureUserKeyPair!(device.user, device.password);
    device.tenant.noteUserDirectoryFetched!();
    await device.tenant.reconcileUserKeys!({ allowSelfCreate: true });
  }

  async function addOwnDevice(label: string): Promise<DeviceHandle> {
    const device = await addDevice(fixture, phone, label);
    await syncAll(fixture, "directory");
    await sync();
    phone.tenant.noteUserDirectoryFetched!();
    await phone.tenant.reconcileUserKeys!();
    const pending = (await phone.tenant.listPendingUserKeyDevices!()).find((d) => d.label === label);
    await phone.tenant.approveUserKeyDevice!(pending!.fingerprint);
    await sync();
    device.tenant.noteUserDirectoryFetched!();
    await device.tenant.reconcileUserKeys!();
    await (await device.tenant.openDB(USER_DIRECTORY_DB_ID)).syncStoreChanges();
    return device;
  }

  beforeAll(async () => {
    // The host stamps receipts like a server: they date what a device wrote before it was lost.
    const witness = await createTestWitness();
    fixture = await makeTenant({ tenantId: "tenant-admin-key-parts", witness });
    const directory = await fixture.host.tenant.openDirectory();
    await directory.addTrustedWitness!(
      { witnessPublicKey: witness.publicKeyPem },
      fixture.adminUser.userSigningKeyPair.privateKey,
      fixture.adminPassword,
    );
    phone = await addPerson(fixture, "carol", "phone");
    dave = await addPerson(fixture, "dave", "daves");
    await syncAll(fixture, "directory");
    await publishUserKey(phone);
    await publishUserKey(dave);
    await sync();
    tablet = await addOwnDevice("tablet");
  });

  test("devices ask and answer over Iroh, without a server", async () => {
    const shared = await share(phone);
    await sync();

    // From here on, the two only meet over Iroh.
    const { a, b } = createLoopbackIrohPair();
    const tablets = (await tablet.tenant.openDB(USER_DIRECTORY_DB_ID)).getStore();
    void listenForIrohPeers(b, createStoreIrohHandler(tablets));
    const peer = new IrohPeerStore(a, "loopback:b", tablets.getId(), StoreKind.docs);
    const meet = async () => {
      const db = await phone.tenant.openDB(USER_DIRECTORY_DB_ID);
      await db.pushChangesTo(peer);
      await db.pullChangesFrom(peer);
      await (await tablet.tenant.openDB(USER_DIRECTORY_DB_ID)).syncStoreChanges();
    };
    for (const allow of [false, true]) {
      const asked = await phone.tenant.requestAdminKeyPart!(shared.docId, "Let Ben in");
      await meet();
      const requests = await tablet.tenant.listAdminKeyPartRequests!();
      expect(requests.map((r) => [r.id, r.device, r.reason])).toEqual([[asked.id, "phone", "Let Ben in"]]);
      await tablet.tenant.answerAdminKeyPartRequest!(asked.id, allow);
      await meet();
      const answer = await phone.tenant.readAdminKeyPartAnswer!(asked);
      expect(answer.state).toBe(allow ? "allowed" : "refused");
      if (answer.state === "allowed") {
        expect(await phone.tenant.openSharedAdminKey!(shared.docId, answer.part)).toBe(shared.secret);
      }
      await phone.tenant.withdrawAdminKeyPartRequest!(asked);
      await meet();
      expect(await tablet.tenant.listAdminKeyPartRequests!()).toEqual([]);
    }
  });

  test("two devices open it together, and one of them can say no", async () => {
    const shared = await share(phone);
    expect(shared.holders.map((h) => h.label).sort()).toEqual(["phone", "tablet"]);
    expect(new Set(shared.holders.map((h) => h.x)).size).toBe(2);
    expect(await opens(shared.admin, shared.secret)).toBe(true);
    await expect(opens(shared.admin, fixture.adminPassword)).rejects.toThrow();
    await sync();

    const [onTablet] = await tablet.tenant.listSharedAdminKeys!();
    expect(onTablet).toMatchObject({ docId: shared.docId, admin: { username: fixture.adminUser.username } });
    const [a, b] = [
      await phone.tenant.getOwnAdminKeyPart!(shared.docId),
      await tablet.tenant.getOwnAdminKeyPart!(shared.docId),
    ];
    expect(a!.x).not.toBe(b!.x);

    const asked = await tablet.tenant.requestAdminKeyPart!(shared.docId, "Let Ben in");
    expect(await tablet.tenant.listAdminKeyPartRequests!()).toEqual([]);
    expect(await tablet.tenant.readAdminKeyPartAnswer!(asked)).toEqual({ state: "waiting" });
    await sync();
    const [request] = await phone.tenant.listAdminKeyPartRequests!();
    expect(request).toMatchObject({ id: asked.id, device: "tablet", reason: "Let Ben in", sharedKey: shared.docId });
    await phone.tenant.answerAdminKeyPartRequest!(request!.id, false);
    await expect(phone.tenant.answerAdminKeyPartRequest!(request!.id, true)).rejects.toMatchObject({ code: "no-request" });
    await sync();
    expect(await tablet.tenant.readAdminKeyPartAnswer!(asked)).toEqual({ state: "refused" });

    const again = await tablet.tenant.requestAdminKeyPart!(shared.docId, "Please");
    await sync();
    await phone.tenant.answerAdminKeyPartRequest!(again.id, true);
    await sync();
    const answer = await tablet.tenant.readAdminKeyPartAnswer!(again);
    if (answer.state !== "allowed") throw new Error(answer.state);
    const secret = await tablet.tenant.openSharedAdminKey!(shared.docId, answer.part);
    expect(await opens(onTablet!.admin, secret)).toBe(true);
    await expect(
      tablet.tenant.openSharedAdminKey!(shared.docId, { ...answer.part, y: b!.y }),
    ).rejects.toThrow();
    // Only the one-time key in the memory of the asking device opens the answer.
    await expect(tablet.tenant.readAdminKeyPartAnswer!({ ...again, privateKey: asked.privateKey })).rejects.toThrow();
    await tablet.tenant.withdrawAdminKeyPartRequest!(again);
    await tablet.tenant.withdrawAdminKeyPartRequest!(asked);
    await sync();
    expect(await phone.tenant.listAdminKeyPartRequests!()).toEqual([]);

    // The emergency code stands in for the other device.
    const { parts } = readAdminEmergencyCode(shared.emergencyCode);
    expect(await tablet.tenant.openSharedAdminKey!(shared.docId, parts[0]!)).toBe(shared.secret);
  });

  test("a secret that was split before (Haven) is kept, each device adds its own part", async () => {
    const { crypto, adminUser, adminPassword } = fixture;
    await expect(phone.tenant.shareAdminKey!({ admin: adminUser, adminPassword, keepSecret: true })).rejects.toMatchObject({
      code: "wrong-secret",
    });
    const first = await share(phone);
    const [onPhone, onTablet, onPaper] = await makeAdminKeyParts(crypto, first.secret, [1, 77, 250]);
    const kept = await phone.tenant.shareAdminKey!({
      admin: first.admin,
      adminPassword: first.secret,
      keepSecret: true,
      devices: [],
    });
    expect([kept.secret, kept.emergencyCode, kept.holders]).toEqual([first.secret, first.emergencyCode, []]);
    expect(kept.admin.userSigningKeyPair).toEqual(first.admin.userSigningKeyPair);
    await phone.tenant.saveOwnAdminKeyPart!(kept.docId, onPhone!);
    await sync();
    await tablet.tenant.saveOwnAdminKeyPart!(kept.docId, onTablet!);
    await sync();
    // It has one already: a second one would open the key with this device alone.
    await tablet.tenant.saveOwnAdminKeyPart!(kept.docId, onPaper!);
    await phone.tenant.giveAdminKeyPart!(kept.docId, kept.secret, (await phone.tenant.listAdminKeyPartHolders!(kept.docId))[1]!.fingerprint);
    expect(await tablet.tenant.getOwnAdminKeyPart!(kept.docId)).toEqual(onTablet);
    expect((await tablet.tenant.listAdminKeyPartHolders!(kept.docId)).map((h) => [h.label, h.x]).sort()).toEqual([
      ["phone", 1],
      ["tablet", 77],
    ]);

    const asked = await tablet.tenant.requestAdminKeyPart!(kept.docId, "Let Ben in");
    await sync();
    await phone.tenant.answerAdminKeyPartRequest!(asked.id, true);
    await sync();
    const answer = await tablet.tenant.readAdminKeyPartAnswer!(asked);
    if (answer.state !== "allowed") throw new Error(answer.state);
    expect(await tablet.tenant.openSharedAdminKey!(kept.docId, answer.part)).toBe(first.secret);
  });

  test("a request nobody answers expires", async () => {
    const { docId } = await share(phone);
    await sync();
    const asked = await tablet.tenant.requestAdminKeyPart!(docId, "");
    await sync();
    const later = jest.spyOn(Date, "now").mockReturnValue(Date.now() + ADMIN_KEY_REQUEST_PATIENCE_MS + 1000);
    try {
      expect(await tablet.tenant.readAdminKeyPartAnswer!(asked)).toEqual({ state: "expired" });
      expect(await phone.tenant.listAdminKeyPartRequests!()).toEqual([]);
    } finally {
      later.mockRestore();
    }
    // Sharing anew answers nothing asked before.
    await share(phone);
    await sync();
    expect(await tablet.tenant.readAdminKeyPartAnswer!(asked)).toEqual({ state: "expired" });
  });

  test("nobody else sees or answers anything", async () => {
    const shared = await share(phone);
    await sync();
    expect(await dave.tenant.listSharedAdminKeys!()).toEqual([]);
    expect(await dave.tenant.getOwnAdminKeyPart!(shared.docId)).toBeNull();
    await expect(dave.tenant.requestAdminKeyPart!(shared.docId, "")).rejects.toMatchObject({ code: "unknown-key" });
    // Dave seals documents to Carol: they are readable for her, but not hers.
    const db = await dave.tenant.openDB(USER_DIRECTORY_DB_ID);
    const make = (values: Record<string, unknown>) =>
      db.createDocument({
        idPrefix: "wks",
        recipients: [phone.username],
        initialValues: { form: "userdirectory", schemaVersion: 1, createdAt: Date.now() + 1000, ...values },
      });
    const forged = await make({ type: "adminkey", admin: shared.admin, adminUsername: shared.admin.username });
    await make({ type: "adminrequest", key: shared.docId, reason: "me", answerTo: dave.user.userEncryptionKeyPair.publicKey });
    await sync();
    const phoneDb = await phone.tenant.openDB(USER_DIRECTORY_DB_ID);
    expect((await phoneDb.getDocument(forged.getId())).getData().type).toBe("adminkey");
    expect((await phone.tenant.listSharedAdminKeys!()).map((s) => s.docId)).toEqual([shared.docId]);
    expect(await phone.tenant.listAdminKeyPartRequests!()).toEqual([]);
  });

  test("one more device gets a part, and a lost one is shut out by sharing anew", async () => {
    const shared = await share(phone);
    await sync();
    laptop = await addOwnDevice("laptop");
    expect(await laptop.tenant.getOwnAdminKeyPart!(shared.docId)).toBeNull();
    const fingerprint = (await phone.tenant.getUserKeyManager().listOwnDevicesHoldingUserKey()).find(
      (d) => d.label === "laptop",
    )!.fingerprint;
    await expect(phone.tenant.giveAdminKeyPart!(shared.docId, "wrong", fingerprint)).rejects.toMatchObject({ code: "wrong-secret" });
    await expect(phone.tenant.giveAdminKeyPart!(shared.docId, shared.secret, "00:11")).rejects.toMatchObject({ code: "unknown-device" });
    await phone.tenant.giveAdminKeyPart!(shared.docId, shared.secret, fingerprint);
    // A device never gets a second part.
    await phone.tenant.giveAdminKeyPart!(shared.docId, shared.secret, fingerprint);
    await sync();
    expect((await laptop.tenant.listAdminKeyPartHolders!(shared.docId)).map((h) => h.label).sort()).toEqual([
      "laptop",
      "phone",
      "tablet",
    ]);
    const tabletsPart = (await tablet.tenant.getOwnAdminKeyPart!(shared.docId))!;
    expect(await laptop.tenant.openSharedAdminKey!(shared.docId, tabletsPart)).toBe(shared.secret);

    // The tablet, which had made one before, is lost: what it shared counts, what it asks now does not.
    const byTablet = await share(tablet, shared.admin, shared.secret);
    await sync();
    const asked = await tablet.tenant.requestAdminKeyPart!(byTablet.docId, "stolen");
    await sync();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await revokeDevice(fixture, phone.username, tablet.user.userSigningKeyPair.publicKey);
    await syncAll(fixture, "directory");
    await sync();
    expect((await phone.tenant.listSharedAdminKeys!()).map((s) => s.docId)).toEqual([byTablet.docId]);
    expect(await phone.tenant.listAdminKeyPartRequests!()).toEqual([]);
    await expect(phone.tenant.answerAdminKeyPartRequest!(asked.id, true)).rejects.toMatchObject({ code: "no-request" });

    const next = await share(phone, byTablet.admin, byTablet.secret);
    await sync([phone, laptop]);
    expect(next.holders.map((h) => h.label).sort()).toEqual(["laptop", "phone"]);
    expect((await laptop.tenant.listSharedAdminKeys!()).map((s) => s.docId)).toEqual([next.docId]);
    await expect(phone.tenant.openSharedAdminKey!(next.docId, tabletsPart)).rejects.toThrow();
    await expect(share(phone, next.admin, byTablet.secret)).rejects.toThrow();
  });
});
