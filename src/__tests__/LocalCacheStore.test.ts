import * as path from "path";
import * as os from "os";
import { mkdtemp, rm } from "fs/promises";

import { listCacheIds, InMemoryLocalCacheStore } from "../core/cache/LocalCacheStore";
import { EncryptedLocalCacheStore } from "../core/cache/EncryptedLocalCacheStore";
import { CacheManager, ICacheable } from "../core/cache/CacheManager";
import { FileSystemLocalCacheStore } from "../node/cache/FileSystemLocalCacheStore";
import { NodeCryptoAdapter } from "../node/crypto/NodeCryptoAdapter";
import type { LocalCacheStore } from "../core/cache/LocalCacheStore";

// ---------------------------------------------------------------------------
// InMemoryLocalCacheStore
// ---------------------------------------------------------------------------

describe("InMemoryLocalCacheStore", () => {
  let store: InMemoryLocalCacheStore;

  beforeEach(() => {
    store = new InMemoryLocalCacheStore();
  });

  it("should return null for missing keys", async () => {
    expect(await store.get("doc", "missing")).toBeNull();
  });

  it("should put and get values", async () => {
    const data = new Uint8Array([1, 2, 3]);
    await store.put("doc", "id1", data);
    const result = await store.get("doc", "id1");
    expect(result).toEqual(data);
  });

  it("should overwrite existing values", async () => {
    await store.put("doc", "id1", new Uint8Array([1]));
    await store.put("doc", "id1", new Uint8Array([2]));
    expect(await store.get("doc", "id1")).toEqual(new Uint8Array([2]));
  });

  it("should isolate types", async () => {
    await store.put("doc", "id1", new Uint8Array([1]));
    await store.put("vv", "id1", new Uint8Array([2]));
    expect(await store.get("doc", "id1")).toEqual(new Uint8Array([1]));
    expect(await store.get("vv", "id1")).toEqual(new Uint8Array([2]));
  });

  it("should delete values", async () => {
    await store.put("doc", "id1", new Uint8Array([1]));
    await store.delete("doc", "id1");
    expect(await store.get("doc", "id1")).toBeNull();
  });

  it("should list ids by type", async () => {
    await store.put("doc", "a", new Uint8Array([1]));
    await store.put("doc", "b", new Uint8Array([2]));
    await store.put("vv", "c", new Uint8Array([3]));

    const docIds = await store.list("doc");
    expect(docIds.sort()).toEqual(["a", "b"]);
    expect(await store.list("vv")).toEqual(["c"]);
    expect(await store.list("other")).toEqual([]);
  });

  it("should clear all data", async () => {
    await store.put("doc", "a", new Uint8Array([1]));
    await store.put("vv", "b", new Uint8Array([2]));
    await store.clear();
    expect(await store.get("doc", "a")).toBeNull();
    expect(await store.get("vv", "b")).toBeNull();
    expect(await store.list("doc")).toEqual([]);
  });

  it("getMany returns values in input order with nulls for misses", async () => {
    await store.put("doc", "a", new Uint8Array([1]));
    await store.put("doc", "c", new Uint8Array([3]));

    const results = await store.getMany("doc", ["a", "missing", "c", "alsoMissing"]);
    expect(results).toEqual([
      new Uint8Array([1]),
      null,
      new Uint8Array([3]),
      null,
    ]);
  });

  it("getMany returns empty array for empty input", async () => {
    expect(await store.getMany("doc", [])).toEqual([]);
  });

  it("getMany respects type isolation", async () => {
    await store.put("doc", "id1", new Uint8Array([1]));
    await store.put("vv", "id1", new Uint8Array([2]));

    expect(await store.getMany("doc", ["id1"])).toEqual([new Uint8Array([1])]);
    expect(await store.getMany("vv", ["id1"])).toEqual([new Uint8Array([2])]);
  });
});

// ---------------------------------------------------------------------------
// FileSystemLocalCacheStore
// ---------------------------------------------------------------------------

describe("FileSystemLocalCacheStore", () => {
  let tmpDir: string;
  let store: FileSystemLocalCacheStore;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "mindoodb-cache-test-"));
    store = new FileSystemLocalCacheStore(tmpDir);
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it("should return null for missing keys", async () => {
    expect(await store.get("doc", "missing")).toBeNull();
  });

  it("should put and get values", async () => {
    const data = new Uint8Array([10, 20, 30]);
    await store.put("doc", "id1", data);
    const result = await store.get("doc", "id1");
    expect(result).toEqual(data);
  });

  it("should handle ids with slashes", async () => {
    const data = new Uint8Array([42]);
    await store.put("doc", "tenant/store/doc123", data);
    const result = await store.get("doc", "tenant/store/doc123");
    expect(result).toEqual(data);

    const ids = await store.list("doc");
    expect(ids).toEqual(["tenant/store/doc123"]);
  });

  it("should delete values", async () => {
    await store.put("doc", "id1", new Uint8Array([1]));
    await store.delete("doc", "id1");
    expect(await store.get("doc", "id1")).toBeNull();
  });

  it("should list ids by type", async () => {
    await store.put("doc", "a", new Uint8Array([1]));
    await store.put("doc", "b", new Uint8Array([2]));
    await store.put("vv", "c", new Uint8Array([3]));

    const docIds = await store.list("doc");
    expect(docIds.sort()).toEqual(["a", "b"]);
  });

  it("should return empty list for missing type directory", async () => {
    expect(await store.list("nonexistent")).toEqual([]);
  });

  it("should clear all data", async () => {
    await store.put("doc", "a", new Uint8Array([1]));
    await store.put("vv", "b", new Uint8Array([2]));
    await store.clear();
    expect(await store.get("doc", "a")).toBeNull();
    expect(await store.list("doc")).toEqual([]);
  });

  it("getMany returns values in input order with nulls for misses", async () => {
    await store.put("doc", "a", new Uint8Array([10]));
    await store.put("doc", "tenant/store/c", new Uint8Array([30]));

    const results = await store.getMany("doc", [
      "a",
      "missing",
      "tenant/store/c",
    ]);
    expect(results).toEqual([
      new Uint8Array([10]),
      null,
      new Uint8Array([30]),
    ]);
  });
});

// ---------------------------------------------------------------------------
// EncryptedLocalCacheStore
// ---------------------------------------------------------------------------

describe("EncryptedLocalCacheStore", () => {
  const crypto = new NodeCryptoAdapter();
  const password = "test-password-123";

  it("should encrypt and decrypt round-trip", async () => {
    const inner = new InMemoryLocalCacheStore();
    const store = new EncryptedLocalCacheStore(inner, password, crypto);

    const data = new Uint8Array([1, 2, 3, 4, 5]);
    await store.put("doc", "id1", data);

    const result = await store.get("doc", "id1");
    expect(result).toEqual(data);
  });

  it("should store encrypted data in inner store (not plaintext)", async () => {
    const inner = new InMemoryLocalCacheStore();
    const store = new EncryptedLocalCacheStore(inner, password, crypto);

    const data = new TextEncoder().encode("hello world");
    await store.put("doc", "id1", data);

    const rawStored = await inner.get("doc", "id1");
    expect(rawStored).not.toBeNull();
    expect(rawStored).not.toEqual(data);
    expect(rawStored!.length).toBeGreaterThan(data.length);
  });

  it("should return null when decryption fails (wrong password)", async () => {
    const inner = new InMemoryLocalCacheStore();
    const store1 = new EncryptedLocalCacheStore(inner, "password1", crypto);
    const store2 = new EncryptedLocalCacheStore(inner, "password2", crypto);

    await store1.put("doc", "id1", new Uint8Array([1, 2, 3]));
    const result = await store2.get("doc", "id1");
    expect(result).toBeNull();
  });

  it("should return null for missing keys", async () => {
    const inner = new InMemoryLocalCacheStore();
    const store = new EncryptedLocalCacheStore(inner, password, crypto);
    expect(await store.get("doc", "missing")).toBeNull();
  });

  it("should pass delete through", async () => {
    const inner = new InMemoryLocalCacheStore();
    const store = new EncryptedLocalCacheStore(inner, password, crypto);

    await store.put("doc", "id1", new Uint8Array([1]));
    await store.delete("doc", "id1");
    expect(await store.get("doc", "id1")).toBeNull();
  });

  it("should pass list through", async () => {
    const inner = new InMemoryLocalCacheStore();
    const store = new EncryptedLocalCacheStore(inner, password, crypto);

    await store.put("doc", "a", new Uint8Array([1]));
    await store.put("doc", "b", new Uint8Array([2]));

    const ids = await store.list("doc");
    expect(ids.sort()).toEqual(["a", "b"]);
  });

  it("should handle large data", async () => {
    const inner = new InMemoryLocalCacheStore();
    const store = new EncryptedLocalCacheStore(inner, password, crypto);

    const largeData = new Uint8Array(100_000);
    for (let i = 0; i < largeData.length; i++) {
      largeData[i] = i % 256;
    }

    await store.put("doc", "large", largeData);
    const result = await store.get("doc", "large");
    expect(result).toEqual(largeData);
  });

  it("getMany decrypts each entry and preserves order/nulls", async () => {
    const inner = new InMemoryLocalCacheStore();
    const store = new EncryptedLocalCacheStore(inner, password, crypto);

    const dataA = new Uint8Array([1, 2, 3]);
    const dataC = new TextEncoder().encode("hello world");
    await store.put("doc", "a", dataA);
    await store.put("doc", "c", dataC);

    const results = await store.getMany("doc", ["a", "missing", "c"]);
    expect(results).toEqual([dataA, null, dataC]);
  });

  it("getMany returns null for entries that fail to decrypt", async () => {
    const inner = new InMemoryLocalCacheStore();
    const writer = new EncryptedLocalCacheStore(inner, "passwordA", crypto);
    const reader = new EncryptedLocalCacheStore(inner, "passwordB", crypto);

    await writer.put("doc", "id1", new Uint8Array([1]));
    await writer.put("doc", "id2", new Uint8Array([2]));

    const results = await reader.getMany("doc", ["id1", "id2"]);
    expect(results).toEqual([null, null]);
  });

  it("getMany returns empty array for empty input without touching inner store", async () => {
    const inner = new InMemoryLocalCacheStore();
    const innerSpy = jest.spyOn(inner, "getMany");
    const store = new EncryptedLocalCacheStore(inner, password, crypto);

    expect(await store.getMany("doc", [])).toEqual([]);
    expect(innerSpy).not.toHaveBeenCalled();
  });

  it("refuses an empty password, whose key would be the same for everybody", async () => {
    const inner = new InMemoryLocalCacheStore();
    expect(() => new EncryptedLocalCacheStore(inner, "", crypto)).toThrow(/empty password/);
    await expect(EncryptedLocalCacheStore.deriveCacheKey("", crypto)).rejects.toThrow(/must not be empty/);
  });

  it("derives a different key per salt context", async () => {
    const inner = new InMemoryLocalCacheStore();
    const writer = new EncryptedLocalCacheStore(inner, password, crypto, undefined, "signing-key-a");
    const sameContext = new EncryptedLocalCacheStore(inner, password, crypto, undefined, "signing-key-a");
    const otherContext = new EncryptedLocalCacheStore(inner, password, crypto, undefined, "signing-key-b");
    const noContext = new EncryptedLocalCacheStore(inner, password, crypto);

    await writer.put("doc", "id1", new Uint8Array([7]));
    expect(await sameContext.get("doc", "id1")).toEqual(new Uint8Array([7]));
    expect(await otherContext.get("doc", "id1")).toBeNull();
    expect(await noContext.get("doc", "id1")).toBeNull();

    const derived = await EncryptedLocalCacheStore.deriveCacheKey(password, crypto, { saltContext: "signing-key-a" });
    const fromKey = new EncryptedLocalCacheStore(inner, { cacheKey: derived, cryptoAdapter: crypto });
    expect(await fromKey.get("doc", "id1")).toEqual(new Uint8Array([7]));
  });
});

// ---------------------------------------------------------------------------
// CacheManager
// ---------------------------------------------------------------------------

describe("CacheManager", () => {
  it("should register and deregister cacheables", async () => {
    const store = new InMemoryLocalCacheStore();
    const manager = new CacheManager(store, { flushIntervalMs: 100 });

    let flushed = false;
    const cacheable: ICacheable = {
      getCachePrefix: () => "test",
      hasDirtyState: () => true,
      clearDirty: () => { flushed = true; },
      flushToCache: async () => 1,
    };

    manager.register(cacheable);
    await manager.flush();
    expect(flushed).toBe(true);
  });

  it("should only flush dirty cacheables", async () => {
    const store = new InMemoryLocalCacheStore();
    const manager = new CacheManager(store, { flushIntervalMs: 100 });

    let flushCount = 0;
    const clean: ICacheable = {
      getCachePrefix: () => "clean",
      hasDirtyState: () => false,
      clearDirty: () => {},
      flushToCache: async () => { flushCount++; return 0; },
    };

    manager.register(clean);
    await manager.flush();
    expect(flushCount).toBe(0);
  });

  it("should flush on deregister if dirty", async () => {
    const store = new InMemoryLocalCacheStore();
    const manager = new CacheManager(store, { flushIntervalMs: 60000 });

    let flushed = false;
    const cacheable: ICacheable = {
      getCachePrefix: () => "test",
      hasDirtyState: () => true,
      clearDirty: () => {},
      flushToCache: async () => { flushed = true; return 1; },
    };

    manager.register(cacheable);
    await manager.deregister(cacheable);
    expect(flushed).toBe(true);
  });

  it("should schedule flush on markDirty", async () => {
    const store = new InMemoryLocalCacheStore();
    const manager = new CacheManager(store, { flushIntervalMs: 50 });

    let flushed = false;
    const cacheable: ICacheable = {
      getCachePrefix: () => "test",
      hasDirtyState: () => true,
      clearDirty: () => { flushed = true; },
      flushToCache: async () => 1,
    };

    manager.register(cacheable);
    manager.markDirty();

    // Wait for the scheduled flush
    await new Promise(r => setTimeout(r, 150));
    expect(flushed).toBe(true);

    await manager.dispose();
  });

  it("should flush all on dispose", async () => {
    const store = new InMemoryLocalCacheStore();
    const manager = new CacheManager(store, { flushIntervalMs: 60000 });

    let flushed = false;
    const cacheable: ICacheable = {
      getCachePrefix: () => "test",
      hasDirtyState: () => true,
      clearDirty: () => { flushed = true; },
      flushToCache: async () => 1,
    };

    manager.register(cacheable);
    await manager.dispose();
    expect(flushed).toBe(true);
  });

  it("should handle flush errors gracefully", async () => {
    const store = new InMemoryLocalCacheStore();
    const manager = new CacheManager(store, { flushIntervalMs: 100 });

    const cacheable: ICacheable = {
      getCachePrefix: () => "failing",
      hasDirtyState: () => true,
      clearDirty: () => {},
      flushToCache: async () => { throw new Error("disk full"); },
    };

    manager.register(cacheable);
    // Should not throw
    await manager.flush();
    await manager.dispose();
  });
});

describe("SqliteLocalCacheStore", () => {
  const { DatabaseSync } = require("node:sqlite");
  const { createNodeSqliteExecutor } = require("../node/appendonlystores/sqlite/NodeSqliteStore");
  const { SqliteLocalCacheStore } = require("../core/cache/SqliteLocalCacheStore");
  const bytes = (text: string) => new TextEncoder().encode(text);
  const text = (value: Uint8Array | null) => (value ? new TextDecoder().decode(value) : null);
  let store: LocalCacheStore;

  beforeEach(() => {
    store = new SqliteLocalCacheStore(createNodeSqliteExecutor(new DatabaseSync(":memory:")), { readBatchSize: 2 });
  });

  it("puts, overwrites, gets and deletes per type", async () => {
    expect(await store.get("doc", "a")).toBeNull();
    await store.put("doc", "a", bytes("1"));
    await store.put("doc", "a", bytes("2"));
    await store.put("vv", "a", bytes("other type"));
    expect(text(await store.get("doc", "a"))).toBe("2");
    await store.delete("doc", "a");
    expect(await store.get("doc", "a")).toBeNull();
    expect(text(await store.get("vv", "a"))).toBe("other type");
  });

  it("putMany writes and overwrites across batches, also through encryption", async () => {
    const records = Array.from({ length: 250 }, (_, n) => ({ type: n % 2 ? "doc" : "vv", id: `d${n}`, value: bytes(`v${n}`) }));
    await store.put("doc", "d1", bytes("old"));
    await store.putMany!(records);
    await store.putMany!([]);
    for (const { type, id, value } of records) expect(text(await store.get(type, id))).toBe(text(value));
    expect(await store.get("vv", "d1")).toBeNull();

    const encrypted = new EncryptedLocalCacheStore(store, "password", new NodeCryptoAdapter());
    await encrypted.putMany!(records.map((record) => ({ ...record, id: `e${record.id}` })));
    expect(text(await encrypted.get("doc", "ed1"))).toBe("v1");
    expect(text(await store.get("doc", "ed1"))).not.toBe("v1");
  });

  it("wrappers with extra tables pass putMany on", async () => {
    const { withDocStateTable } = require("../core/cache/DocStateTable");
    const { withSummaryTable } = require("../core/cache/SummaryTable");
    const { withFulltextTable } = require("../core/cache/FulltextTable");
    const { withHistoryTable } = require("../core/history/HistoryTable");
    const putMany = jest.spyOn(store, "putMany" as any);
    const wrapped = [withDocStateTable, withSummaryTable, withFulltextTable, withHistoryTable]
      .reduce((inner, wrap) => wrap(inner, {}), store) as LocalCacheStore;
    await wrapped.putMany!([{ type: "doc", id: "a", value: bytes("1") }, { type: "doc", id: "b", value: bytes("2") }]);
    expect(putMany).toHaveBeenCalledTimes(1);
    expect(text(await store.get("doc", "b"))).toBe("2");
  });

  it("getMany keeps the input order across batches, with nulls for misses", async () => {
    for (const id of ["a", "b", "c", "d"]) await store.put("doc", id, bytes(id));
    const values = await store.getMany("doc", ["d", "x", "a", "c", "a"]);
    expect(values.map(text)).toEqual(["d", null, "a", "c", "a"]);
    expect(await store.getMany("doc", [])).toEqual([]);
  });

  it("lists ids of a type and of a prefix", async () => {
    const ids = ["t/db1/a", "t/db1/b", "t/db10/a", "t/db1x", "t/db2/a", "t/db1/😀", "t/db1/￿"];
    for (const id of ids) await store.put("doc", id, bytes(id));
    await store.put("docd", "t/db1/a#1", bytes("delta"));
    expect((await store.list("doc")).sort()).toEqual([...ids].sort());
    expect((await store.listPrefix!("doc", "t/db1/")).sort()).toEqual(["t/db1/a", "t/db1/b", "t/db1/😀", "t/db1/￿"].sort());
    expect(await listCacheIds(store, "docd", "t/db1/")).toEqual(["t/db1/a#1"]);
    await store.clear();
    expect(await store.list("doc")).toEqual([]);
  });
});
