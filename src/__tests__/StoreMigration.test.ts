import "fake-indexeddb/auto";

import { InMemoryContentAddressedStoreFactory } from "../appendonlystores/InMemoryContentAddressedStoreFactory";
import { IndexedDBContentAddressedStoreFactory } from "../browser/appendonlystores/IndexedDBContentAddressedStoreFactory";
import { MigratingContentAddressedStoreFactory, withStoreMigration } from "../core/appendonlystores/migration/StoreMigration";
import { SqliteContentAddressedStoreFactory } from "../core/appendonlystores/sqlite/SqliteContentAddressedStore";
import { createMemorySqliteBackend, type SqliteStoreBackend } from "../core/appendonlystores/sqlite/SqliteDriver";
import { StoreKind, type ContentAddressedStore } from "../core/appendonlystores/types";
import type { StoreEntry } from "../core/types";

function entry(id: string): StoreEntry {
  const encryptedData = new Uint8Array([id.length, 1, 2, 3]);
  return {
    entryType: "doc_change",
    id,
    contentHash: `hash-${id}`,
    docId: "doc-1",
    dependencyIds: [],
    createdAt: 1000,
    createdByPublicKey: "pk",
    decryptionKeyId: "default",
    signature: new Uint8Array([9, 9]),
    originalSize: 4,
    encryptedSize: 4,
    encryptedData,
  };
}

describe("MigratingContentAddressedStoreFactory", () => {
  test("copies source entries into an empty target once", async () => {
    // A persistent source: the same stores every time (like IndexedDB).
    const memory = new InMemoryContentAddressedStoreFactory();
    const opened = new Map<string, ReturnType<InMemoryContentAddressedStoreFactory["createStore"]>>();
    const source = {
      createStore(dbId: string) {
        if (!opened.has(dbId)) opened.set(dbId, memory.createStore(dbId));
        return opened.get(dbId)!;
      },
    };
    const backends = new Map<string, SqliteStoreBackend>();
    const target = new SqliteContentAddressedStoreFactory((dbId, kind) => {
      const key = `${dbId}:${kind}`;
      if (!backends.has(key)) backends.set(key, createMemorySqliteBackend());
      return backends.get(key)!;
    });
    const old = source.createStore("db1").docStore;
    await old.putEntries(Array.from({ length: 250 }, (_, i) => entry(`e${i}`)));

    const migrated: number[] = [];
    const factory = new MigratingContentAddressedStoreFactory(target, source, {
      batchSize: 40,
      onMigrated: ({ entries }) => migrated.push(entries),
    });
    const { docStore, attachmentStore } = factory.createStore("db1");
    expect(docStore.getStoreKind()).toBe(StoreKind.docs);
    expect((await docStore.getAllIds()).length).toBe(250);
    const [first] = await docStore.getEntries(["e7"]);
    expect(Array.from(first.encryptedData)).toEqual([2, 1, 2, 3]);
    expect(await attachmentStore.getAllIds()).toEqual([]);
    expect(migrated).toEqual([250]);

    // A second start finds data in the target and copies nothing.
    await old.putEntries([entry("late")]);
    const again = new MigratingContentAddressedStoreFactory(target, source, {
      onMigrated: ({ entries }) => migrated.push(entries),
    }).createStore("db1");
    expect((await again.docStore.getAllIds()).length).toBe(250);
    expect(migrated).toEqual([250]);
  });
});

describe("an interrupted migration", () => {
  const ids = Array.from({ length: 250 }, (_, i) => `d${String(i).padStart(3, "0")}_x`);
  const ofDoc = (id: string): StoreEntry => ({ ...entry(id), docId: id.split("_")[0] });
  let count = 0;

  /** An IndexedDB store with 250 entries and an empty SQLite one; `sqlite()` opens it like a new start does. */
  async function setUp() {
    const name = `migration-${++count}`;
    const old = () => new IndexedDBContentAddressedStoreFactory(name).createStore("db1").docStore;
    await old().putEntries(ids.map(ofDoc));
    const backend = createMemorySqliteBackend();
    const sqlite = () => new SqliteContentAddressedStoreFactory(() => backend).createStore("db1").docStore;
    return { old, sqlite, start: () => withStoreMigration(sqlite(), old(), { batchSize: 40 }) };
  }

  /** What versions before the fix did, until the app was closed after `batches`. */
  async function copyLikeBefore(from: ContentAddressedStore, to: ContentAddressedStore, batches = Infinity) {
    const all = await from.getAllIds();
    for (let i = 0, n = 0; i < all.length && n < batches; i += 40, n++) {
      await to.putEntries(await from.getEntries(all.slice(i, i + 40)));
    }
  }

  test("continues on the next start", async () => {
    const { old, sqlite, start } = await setUp();
    const closing = sqlite();
    const put = closing.putEntries.bind(closing);
    let batches = 0;
    closing.putEntries = async (entries) => {
      if (++batches > 2) throw new Error("closed");
      return put(entries);
    };
    await expect(withStoreMigration(closing, old(), { batchSize: 40 }).getAllIds()).rejects.toThrow("closed");
    expect((await sqlite().getAllIds()).length).toBe(80);
    expect(await old().getMigratedTo!()).toBeNull();

    expect((await start().getAllIds()).sort()).toEqual(ids);
    expect(await old().getMigratedTo!()).toBe((await sqlite().getStoreHead!()).epoch);
  });

  test("continues on the next call when a batch failed", async () => {
    const { old, sqlite } = await setUp();
    const target = sqlite();
    const put = target.putEntries.bind(target);
    let failures = 1;
    target.putEntries = async (entries) => {
      if (failures-- > 0) throw new Error("disk full");
      return put(entries);
    };
    const store = withStoreMigration(target, old(), { batchSize: 40 });
    await expect(store.getAllIds()).rejects.toThrow("disk full");
    expect((await store.getAllIds()).length).toBe(250);
  });

  test("of an earlier version is completed, also after a sync and local changes", async () => {
    const { old, sqlite, start } = await setUp();
    await copyLikeBefore(old(), sqlite(), 3);
    // The server had some of the rest, in another order, and this device wrote something new.
    await sqlite().putEntries([ids[200], ids[130], "new_1"].map(ofDoc));
    await sqlite().purgeDocHistory("d005");

    const there = await start().getAllIds();
    expect(there.sort()).toEqual([...ids.filter((id) => id !== "d005_x"), "new_1"].sort());
  });

  test("is not assumed when an earlier version completed it: deleted entries stay deleted", async () => {
    const { old, sqlite, start } = await setUp();
    await copyLikeBefore(old(), sqlite());
    for (const doc of ["d000", "d100", "d249"]) await sqlite().purgeDocHistory(doc);
    await sqlite().applyWitnessReceipts!([
      { ...ofDoc(ids[50]), receivedAt: 5, receivedByPublicKey: "w", receivedDateSignature: new Uint8Array([1]) },
    ]);
    expect((await start().getAllIds()).length).toBe(247);
    expect(await old().getMigratedTo!()).not.toBeNull();
  });

  test("entries deleted after a completed copy stay deleted, a new target is filled again", async () => {
    const { old, sqlite, start } = await setUp();
    expect((await start().getAllIds()).length).toBe(250);
    for (const id of ids.slice(200)) await sqlite().purgeDocHistory(id.split("_")[0]);
    expect((await start().getAllIds()).length).toBe(200);

    const fresh = new SqliteContentAddressedStoreFactory(() => createMemorySqliteBackend()).createStore("db1").docStore;
    expect((await withStoreMigration(fresh, old()).getAllIds()).length).toBe(250);
  });
});
