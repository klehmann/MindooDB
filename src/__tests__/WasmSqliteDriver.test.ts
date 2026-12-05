/**
 * MindooDB's SQLite stores and tables on SQLite-WASM (the official build; in
 * the browser Haven runs SQLite3 Multiple Ciphers' build of the same API on
 * OPFS).
 */
import { BaseMindooTenantFactory } from "../core/BaseMindooTenantFactory";
import { SqliteContentAddressedStoreFactory } from "../core/appendonlystores/sqlite/SqliteContentAddressedStore";
import {
  createWasmSqliteBackend,
  createWasmSqliteExecutor,
  type WasmSqliteDbLike,
} from "../core/appendonlystores/sqlite/wasmSqliteDriver";
import { SqliteLocalCacheStore } from "../core/cache/SqliteLocalCacheStore";
import { PUBLIC_INFOS_KEY_ID, type PrivateUserId } from "../core/types";
import { KeyBag } from "../core/keys/KeyBag";
import { NodeCryptoAdapter } from "../node/crypto/NodeCryptoAdapter";

type Sqlite3 = { oo1: { DB: new (filename: string) => WasmSqliteDbLike & { close(): void } } };
let sqlite3: Sqlite3;

beforeAll(async () => {
  const { default: init } = (await import("@sqlite.org/sqlite-wasm")) as unknown as {
    default: (options?: object) => Promise<Sqlite3>;
  };
  sqlite3 = await init({ print: () => {}, printErr: () => {} });
});

const openDb = () => new sqlite3.oo1.DB(":memory:");

describe("WASM SQLite executor", () => {
  it("runs statements with parameters, blobs and nulls", async () => {
    const executor = createWasmSqliteExecutor(openDb());
    await executor.exec("CREATE TABLE t (id TEXT PRIMARY KEY, n INTEGER, b BLOB, x TEXT)");
    expect(await executor.run("INSERT INTO t VALUES (?, ?, ?, ?)", ["a", 1, new Uint8Array([1, 2, 3]), null])).toEqual({ changes: 1 });
    expect(await executor.run("INSERT INTO t VALUES (?, ?, ?, ?)", ["b", 2, new Uint8Array(0), "Müller 📄"])).toEqual({ changes: 1 });
    expect(await executor.run("UPDATE t SET n = n + 10")).toEqual({ changes: 2 });
    expect(await executor.run("DELETE FROM t WHERE id = ?", ["zzz"])).toEqual({ changes: 0 });

    const a = await executor.get("SELECT * FROM t WHERE id = ?", ["a"]);
    expect(Object.getPrototypeOf(a)).toBe(Object.prototype);
    expect(a).toEqual({ id: "a", n: 11, b: new Uint8Array([1, 2, 3]), x: null });
    expect(await executor.get("SELECT * FROM t WHERE id = ?", ["none"])).toBeUndefined();
    const all = await executor.all("SELECT id, x FROM t ORDER BY id");
    expect(all).toEqual([{ id: "a", x: null }, { id: "b", x: "Müller 📄" }]);
    expect(await executor.all("SELECT id FROM t WHERE n > ?", [100])).toEqual([]);
  });

  it("keeps a local cache", async () => {
    const store = new SqliteLocalCacheStore(createWasmSqliteExecutor(openDb()), { readBatchSize: 2 });
    const bytes = (text: string) => new TextEncoder().encode(text);
    for (const id of ["a", "b", "c"]) await store.put("doc", id, bytes(id));
    await store.put("doc", "a", bytes("A"));
    const values = await store.getMany("doc", ["c", "x", "a"]);
    expect(values.map((value) => (value ? new TextDecoder().decode(value) : null))).toEqual(["c", null, "A"]);
    expect((await store.list("doc")).sort()).toEqual(["a", "b", "c"]);
  });

  it("holds a whole tenant", async () => {
    const factory = new BaseMindooTenantFactory(
      new SqliteContentAddressedStoreFactory(() => createWasmSqliteBackend(openDb())),
      new NodeCryptoAdapter(),
    );
    const adminPassword = "adminpass123";
    const admin: PrivateUserId = await factory.createUserId("CN=admin/O=wasm", adminPassword);
    const userPassword = "userpass123";
    const user: PrivateUserId = await factory.createUserId("CN=user/O=wasm", userPassword);
    const keyBag = new KeyBag(user.userEncryptionKeyPair.privateKey, userPassword, factory.getCryptoAdapter());
    const tenantId = "wasm-tenant";
    await keyBag.createDocKey(tenantId, PUBLIC_INFOS_KEY_ID);
    await keyBag.createTenantKey(tenantId);
    const tenant = await factory.openTenant(
      tenantId,
      admin.userSigningKeyPair.publicKey,
      admin.userEncryptionKeyPair.publicKey,
      user,
      userPassword,
      keyBag,
    );
    const directory = await tenant.openDirectory();
    await directory.registerUser(factory.toPublicUserId(user), admin.userSigningKeyPair.privateKey, adminPassword);
    const db = await tenant.openDB("notes", { attachmentConfig: { chunkSizeBytes: 1024 } });

    const doc = await db.createDocument();
    const payload = new Uint8Array(5_000).map((_, i) => (i * 31) % 251);
    let attachmentId = "";
    await db.changeDoc(doc, async (d) => {
      d.getData().title = "Grüße";
      const ref = await d.addAttachment(payload, "data.bin", "application/octet-stream");
      attachmentId = ref.attachmentId;
    });
    for (let i = 0; i < 5; i += 1) {
      await db.changeDoc(await db.getDocument(doc.getId()), async (d) => {
        d.getData().counter = i;
      });
    }

    const reloaded = await db.getDocument(doc.getId());
    expect(reloaded.getData().title).toBe("Grüße");
    expect(reloaded.getData().counter).toBe(4);
    expect(Array.from(await reloaded.getAttachment(attachmentId))).toEqual(Array.from(payload));
    const scan = await db.getStore().scanEntriesSince!(null, 1000, { docId: doc.getId() });
    // doc_create, the change with title and attachment, five counter changes.
    expect(scan.entries.length).toBe(7);
    await (tenant as unknown as { disposeCacheManager?: () => Promise<void> }).disposeCacheManager?.();
  }, 60000);
});
