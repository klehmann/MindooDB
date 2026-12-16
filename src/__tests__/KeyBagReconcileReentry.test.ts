import { addPerson, makeTenant, type DeviceHandle, type MultiDeviceFixture } from "./_helpers/multiDevice";
import { USER_DIRECTORY_DB_ID } from "../core/types";

/**
 * A KeyBag change runs a visibility pass over every open database. When that
 * pass opens a database itself (userdirectory's pass ingests sealed documents,
 * whose User-Key lookup opens userdirectory), `openDB` used to wait for the
 * follow-up KeyBag reconcile, which only starts after the running one, which
 * waits for that `openDB`. The reconcile never finished and every later key
 * import of the session queued behind it (Haven: a new colleague received one
 * distributed key per start, see the Events/Booking E2E harness).
 */
describe("KeyBag reconcile re-entry", () => {
  jest.setTimeout(120000);

  let fixture: MultiDeviceFixture;
  let device: DeviceHandle;

  beforeAll(async () => {
    fixture = await makeTenant({ tenantId: "tenant-kb-reentry" });
    device = await addPerson(fixture, "carol", "laptop");
  });

  it("finishes when a database's visibility pass opens a database", async () => {
    const db = await device.tenant.openDB(USER_DIRECTORY_DB_ID);
    const target = db as unknown as { reconcileKeyVisibility: (keyIds?: ReadonlySet<string>) => Promise<void> };
    const original = target.reconcileKeyVisibility.bind(db);
    let reopened = 0;
    target.reconcileKeyVisibility = async (keyIds) => {
      // What the sealed-document ingest does through the User-Key lookup.
      await device.tenant.openDB(USER_DIRECTORY_DB_ID);
      reopened++;
      return original(keyIds);
    };
    try {
      await device.keyBag.set("doc", fixture.tenantId, "reentry-key", crypto.getRandomValues(new Uint8Array(32)));
      const outcome = await Promise.race([
        device.tenant.reconcileKeyBagChanges!().then(() => "done"),
        new Promise<string>((resolve) => setTimeout(() => resolve("deadlock"), 10_000)),
      ]);
      expect(outcome).toBe("done");
      expect(reopened).toBeGreaterThan(0);
    } finally {
      target.reconcileKeyVisibility = original;
    }
  });
});
