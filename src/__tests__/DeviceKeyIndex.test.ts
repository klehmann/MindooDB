/**
 * DeviceKeyIndex: signing key → tenants for device discovery, kept up to date
 * on write instead of loading every tenant per discovery.
 */
import { createHash } from "crypto";
import { describe, expect, jest, test } from "@jest/globals";
import { DeviceKeyIndex, DEVICE_KEY_INDEX_VERSION } from "../server/DeviceKeyIndex";
import { MemoryServerDataStore } from "../server/ServerDataStore";
import { DeviceDiscoveryService, type DeviceTenantMatch } from "../server/DeviceDiscoveryService";
import { NodeCryptoAdapter } from "../node/crypto/NodeCryptoAdapter";

const KEY_A = "-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----";
const KEY_B = "-----BEGIN PUBLIC KEY-----\nBBBB\n-----END PUBLIC KEY-----";
const KEY_C = "-----BEGIN PUBLIC KEY-----\nCCCC\n-----END PUBLIC KEY-----";

const sha256Hex = async (text: string) => createHash("sha256").update(text).digest("hex");

/** Collects background tasks so a test can wait for them. */
function backgroundRunner() {
  const tasks: Promise<unknown>[] = [];
  return {
    run: (task: Promise<unknown>) => {
      tasks.push(task);
    },
    async settle() {
      while (tasks.length > 0) await tasks.shift();
    },
  };
}

function setup(keysByTenant: Record<string, string[]>, options: { retryMs?: number } = {}) {
  const dataStore = new MemoryServerDataStore();
  const tenants = new Set(Object.keys(keysByTenant));
  for (const id of tenants) dataStore.writeText(`${id}/config.json`, "{}");
  const keys = { ...keysByTenant };
  const listTenantKeys = jest.fn(async (tenantId: string) => {
    const list = keys[tenantId];
    if (!list) throw new Error(`no tenant ${tenantId}`);
    return list;
  });
  const background = backgroundRunner();
  const make = () =>
    new DeviceKeyIndex({
      dataStore,
      listTenants: () => [...tenants].sort(),
      listTenantKeys,
      sha256Hex,
      runInBackground: background.run,
      retryMs: options.retryMs ?? 60_000,
    });
  return { dataStore, tenants, keys, listTenantKeys, background, make };
}

describe("DeviceKeyIndex", () => {
  test("unindexed tenants are pending, then only tenants holding the key are named", async () => {
    const env = setup({ t1: [KEY_A], t2: [KEY_A, KEY_B], t3: [KEY_C] });
    const index = env.make();

    // Before the background refresh: nothing is known, everything is pending.
    const first = await index.candidates(KEY_A);
    expect(first.indexed).toEqual([]);
    expect(first.pending.sort()).toEqual(["t1", "t2", "t3"]);
    await env.background.settle();

    expect(await index.candidates(KEY_A)).toEqual({ indexed: ["t1", "t2"], pending: [], unavailable: [] });
    expect(await index.candidates(KEY_B)).toEqual({ indexed: ["t2"], pending: [], unavailable: [] });
    // PEM line breaks do not matter.
    expect((await index.candidates(KEY_C.replace(/\n/g, "\r\n  "))).indexed).toEqual(["t3"]);
    expect(await index.candidates("-----BEGIN PUBLIC KEY-----\nZZZZ\n-----END PUBLIC KEY-----")).toEqual({
      indexed: [],
      pending: [],
      unavailable: [],
    });
    expect(env.listTenantKeys).toHaveBeenCalledTimes(3);
  });

  test("a stored index is reused after a restart without reading any tenant", async () => {
    const env = setup({ t1: [KEY_A], t2: [KEY_B] });
    const first = env.make();
    first.startBackfill();
    await env.background.settle();
    const stored = JSON.parse(env.dataStore.readText("t1/device-key-index.json")!);
    expect(stored.version).toBe(DEVICE_KEY_INDEX_VERSION);
    // Only hashes are stored, never the key itself.
    expect(JSON.stringify(stored)).not.toContain("AAAA");
    env.listTenantKeys.mockClear();

    const restarted = env.make();
    expect(await restarted.candidates(KEY_B)).toEqual({ indexed: ["t2"], pending: [], unavailable: [] });
    expect(env.listTenantKeys).not.toHaveBeenCalled();
  });

  test("an index of an older format is read again", async () => {
    const env = setup({ t1: [KEY_A] });
    env.dataStore.writeText(
      "t1/device-key-index.json",
      JSON.stringify({ version: DEVICE_KEY_INDEX_VERSION - 1, keys: [], updatedAt: 0 }),
    );
    const index = env.make();
    expect((await index.candidates(KEY_A)).pending).toEqual(["t1"]);
    await env.background.settle();
    expect(await index.candidates(KEY_A)).toEqual({ indexed: ["t1"], pending: [], unavailable: [] });
  });

  test("a directory write makes the tenant pending until its keys are read again", async () => {
    const env = setup({ t1: [KEY_A], t2: [KEY_B] });
    const index = env.make();
    index.startBackfill();
    await env.background.settle();

    // A grant for KEY_A is added in t2.
    env.keys.t2 = [KEY_B, KEY_A];
    index.markChanged("T2");
    // Right after the write, t2 is checked directly: no window where the new
    // device would not be found.
    expect(await index.candidates(KEY_A)).toEqual({ indexed: ["t1"], pending: ["t2"], unavailable: [] });
    await env.background.settle();
    expect(await index.candidates(KEY_A)).toEqual({ indexed: ["t1", "t2"], pending: [], unavailable: [] });

    // The key is removed again (revocation).
    env.keys.t2 = [KEY_B];
    index.markChanged("t2");
    await env.background.settle();
    expect(await index.candidates(KEY_A)).toEqual({ indexed: ["t1"], pending: [], unavailable: [] });
  });

  test("a change during a running refresh reads the tenant once more", async () => {
    const env = setup({ t1: [KEY_A] });
    const index = env.make();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    env.listTenantKeys.mockImplementationOnce(async () => {
      await gate;
      return [KEY_A];
    });
    index.startBackfill();
    env.keys.t1 = [KEY_A, KEY_B];
    index.markChanged("t1"); // while the first read is still running
    release();
    await env.background.settle();
    expect(await index.candidates(KEY_B)).toEqual({ indexed: ["t1"], pending: [], unavailable: [] });
    expect(env.listTenantKeys).toHaveBeenCalledTimes(2);
  });

  test("added and removed tenants are noticed", async () => {
    const env = setup({ t1: [KEY_A] });
    const index = env.make();
    index.startBackfill();
    await env.background.settle();

    env.tenants.add("t2");
    env.keys.t2 = [KEY_A];
    expect((await index.candidates(KEY_A)).pending).toEqual(["t2"]);
    await env.background.settle();
    expect(await index.candidates(KEY_A)).toEqual({ indexed: ["t1", "t2"], pending: [], unavailable: [] });

    env.tenants.delete("t1");
    expect(await index.candidates(KEY_A)).toEqual({ indexed: ["t2"], pending: [], unavailable: [] });
  });

  test("a tenant whose keys cannot be read stays pending and is not retried on every call", async () => {
    const env = setup({ t1: [KEY_A], t2: [KEY_B] });
    env.listTenantKeys.mockImplementation(async (tenantId: string) => {
      if (tenantId === "t2") throw new Error("directory broken");
      return [KEY_A];
    });
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const index = env.make();
      index.startBackfill();
      await env.background.settle();
      // It failed fast, so discovery still asks it directly.
      expect(await index.candidates(KEY_A)).toEqual({ indexed: ["t1"], pending: ["t2"], unavailable: [] });
      await env.background.settle();
      await index.candidates(KEY_A);
      await env.background.settle();
      expect(env.listTenantKeys.mock.calls.filter(([id]) => id === "t2")).toHaveLength(1);

      // A new write to its directory is worth another try right away.
      env.listTenantKeys.mockImplementation(async (tenantId: string) => (tenantId === "t2" ? [KEY_B] : [KEY_A]));
      index.markChanged("t2");
      await env.background.settle();
      expect(await index.candidates(KEY_B)).toEqual({ indexed: ["t2"], pending: [], unavailable: [] });
      index.stop();
    } finally {
      warn.mockRestore();
    }
  });
});

describe("DeviceKeyIndex time budget", () => {
  test("a tenant that never answers does not block the others", async () => {
    const env = setup({ t1: [KEY_A], t2: [KEY_B], t3: [KEY_C] });
    env.listTenantKeys.mockImplementation(async (tenantId: string) => {
      if (tenantId === "t1") return new Promise<string[]>(() => undefined);
      return tenantId === "t2" ? [KEY_B] : [KEY_C];
    });
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const index = new DeviceKeyIndex({
        dataStore: env.dataStore,
        listTenants: () => ["t1", "t2", "t3"],
        listTenantKeys: env.listTenantKeys,
        sha256Hex,
        runInBackground: env.background.run,
        refreshConcurrency: 1,
        refreshTimeoutMs: 50,
      });
      index.startBackfill();
      await env.background.settle();
      // It did not answer: discovery skips it instead of waiting for it again.
    expect(await index.candidates(KEY_C)).toEqual({ indexed: ["t3"], pending: [], unavailable: ["t1"] });
    expect(index.unavailableTenants()).toEqual(["t1"]);
    // A write to its directory: checked directly again until it is read.
    index.markChanged("t1");
    expect(index.unavailableTenants()).toEqual([]);
    expect((await index.candidates(KEY_C)).pending).toEqual(["t1"]);
      index.stop();
    } finally {
      warn.mockRestore();
    }
  });
});

describe("DeviceDiscoveryService with a key index", () => {
  test("asks only the tenants the index names", async () => {
    const cryptoAdapter = new NodeCryptoAdapter();
    const subtle = cryptoAdapter.getSubtle();
    const pair = (await subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const spki = new Uint8Array(await subtle.exportKey("spki", pair.publicKey));
    const b64 = Buffer.from(spki).toString("base64");
    const pem = `-----BEGIN PUBLIC KEY-----\n${b64.match(/.{1,64}/g)!.join("\n")}\n-----END PUBLIC KEY-----`;

    const tenantIds = Array.from({ length: 50 }, (_, i) => `tenant-${String(i).padStart(2, "0")}`);
    const keys: Record<string, string[]> = Object.fromEntries(tenantIds.map((id) => [id, [KEY_C]]));
    keys["tenant-07"] = [pem];
    keys["tenant-42"] = [KEY_C, pem];
    const env = setup(keys);
    const index = env.make();
    index.startBackfill();
    await env.background.settle();

    const asked: string[] = [];
    const lookupTenant = async (tenantId: string): Promise<DeviceTenantMatch | null> => {
      asked.push(tenantId);
      return {
        tenantId,
        adminSigningPublicKey: "admin-sign",
        adminEncryptionPublicKey: "admin-enc",
        encryptionPublicKey: "unused",
      };
    };
    const tenantManager = {
      listTenants: () => tenantIds,
      getPublicInfosKeysForTenant: async () => [] as Uint8Array[],
    };
    const service = new DeviceDiscoveryService(tenantManager as never, cryptoAdapter, {
      lookupTenant,
      keyIndex: index,
    });
    const challenge = service.createChallenge(pem);
    const signature = new Uint8Array(
      await subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(challenge)),
    );
    await service.discover(challenge, signature);
    expect(asked.sort()).toEqual(["tenant-07", "tenant-42"]);
  });
});
