/**
 * Device discovery: challenge / discover without a tenant id in the path.
 */
import { describe, expect, jest, test } from "@jest/globals";
import { DeviceDiscoveryAuthError, DeviceDiscoveryService } from "../server/DeviceDiscoveryService";
import { NodeCryptoAdapter } from "../node/crypto/NodeCryptoAdapter";
import { BaseMindooTenantFactory } from "../core/BaseMindooTenantFactory";
import { InMemoryContentAddressedStoreFactory } from "../appendonlystores/InMemoryContentAddressedStoreFactory";
import { decryptPrivateKey } from "../core/crypto/privateKeyEncryption";
import { isValidTenantId } from "../core/tenantIdValidation";

function arrayBufferToPem(buffer: ArrayBuffer, label: string): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  const b64 = btoa(binary);
  const lines = b64.match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----`;
}

describe("DeviceDiscoveryService", () => {
  test("device is reserved so it cannot collide with /device routes", () => {
    expect(isValidTenantId("device")).toBe(false);
  });

  test("returns empty tenants when the signing key has no grant", async () => {
    const cryptoAdapter = new NodeCryptoAdapter();
    const factory = new BaseMindooTenantFactory(
      new InMemoryContentAddressedStoreFactory(),
      cryptoAdapter,
    );
    const user = await factory.createUserId("cn=bob/o=discover", "bob-pass-123");
    const subtle = cryptoAdapter.getSubtle();
    const signingPrivate = await decryptPrivateKey(
      cryptoAdapter,
      user.userSigningKeyPair.privateKey,
      "bob-pass-123",
      "signing",
    );
    const signingKey = await subtle.importKey(
      "pkcs8",
      signingPrivate,
      { name: "Ed25519" },
      false,
      ["sign"],
    );

    const tenantManager = {
      listTenants: () => [] as string[],
      getTenant: async () => {
        throw new Error("unexpected getTenant");
      },
      getPublicInfosKeysForTenant: async () => [] as Uint8Array[],
    };

    const service = new DeviceDiscoveryService(tenantManager as never, cryptoAdapter);
    const challenge = service.createChallenge(user.userSigningKeyPair.publicKey);
    const sigBuf = await subtle.sign(
      "Ed25519",
      signingKey,
      new TextEncoder().encode(challenge),
    );
    const result = await service.discover(challenge, new Uint8Array(sigBuf));
    expect(result.tenants).toEqual([]);

    await expect(service.discover(challenge, new Uint8Array(sigBuf))).rejects.toBeInstanceOf(
      DeviceDiscoveryAuthError,
    );
  }, 60000);

  test("forwards wrappedJoinResponse from the grant lookup", async () => {
    const cryptoAdapter = new NodeCryptoAdapter();
    const factory = new BaseMindooTenantFactory(
      new InMemoryContentAddressedStoreFactory(),
      cryptoAdapter,
    );
    const user = await factory.createUserId("cn=bob/o=discover", "bob-pass-123");
    const subtle = cryptoAdapter.getSubtle();
    const signingPrivate = await decryptPrivateKey(
      cryptoAdapter,
      user.userSigningKeyPair.privateKey,
      "bob-pass-123",
      "signing",
    );
    const signingKey = await subtle.importKey(
      "pkcs8",
      signingPrivate,
      { name: "Ed25519" },
      false,
      ["sign"],
    );
    const aesKey = cryptoAdapter.getRandomValues(new Uint8Array(32));

    const service = new DeviceDiscoveryService(
      {
        listTenants: () => ["tenant-a"],
        getTenant: async () => ({
          directory: {
            getUserBySigningPublicKey: async () => ({
              username: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
              signingPublicKey: user.userSigningKeyPair.publicKey,
              encryptionPublicKey: user.userEncryptionKeyPair.publicKey,
              details: null,
              joinResponseWrapped: "device-join-blob",
            }),
          },
          context: {
            config: {
              adminSigningPublicKey: "admin-sign",
              adminEncryptionPublicKey: "admin-enc",
            },
          },
        }),
        getPublicInfosKeysForTenant: async () => [aesKey],
      } as never,
      cryptoAdapter,
    );
    const challenge = service.createChallenge(user.userSigningKeyPair.publicKey);
    const sigBuf = await subtle.sign(
      "Ed25519",
      signingKey,
      new TextEncoder().encode(challenge),
    );
    const result = await service.discover(challenge, new Uint8Array(sigBuf));
    expect(result.tenants).toHaveLength(1);
    expect(result.tenants[0]?.tenantId).toBe("tenant-a");
    expect(result.tenants[0]?.wrappedJoinResponse).toBe("device-join-blob");
    expect(result.tenants[0]?.wrappedPublicInfosKey).toBeTruthy();
  }, 60000);

  test("a tenant whose lookup hangs is skipped instead of holding the answer", async () => {
    const cryptoAdapter = new NodeCryptoAdapter();
    const factory = new BaseMindooTenantFactory(
      new InMemoryContentAddressedStoreFactory(),
      cryptoAdapter,
    );
    const user = await factory.createUserId("cn=bob/o=discover", "bob-pass-123");
    const subtle = cryptoAdapter.getSubtle();
    const signingKey = await subtle.importKey(
      "pkcs8",
      await decryptPrivateKey(cryptoAdapter, user.userSigningKeyPair.privateKey, "bob-pass-123", "signing"),
      { name: "Ed25519" },
      false,
      ["sign"],
    );
    const aesKey = cryptoAdapter.getRandomValues(new Uint8Array(32));
    const granted = {
      directory: {
        getUserBySigningPublicKey: async () => ({
          username: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          signingPublicKey: user.userSigningKeyPair.publicKey,
          encryptionPublicKey: user.userEncryptionKeyPair.publicKey,
          details: null,
        }),
      },
      context: { config: { adminSigningPublicKey: "admin-sign", adminEncryptionPublicKey: "admin-enc" } },
    };
    const hanging = {
      directory: { getUserBySigningPublicKey: () => new Promise(() => {}) },
      context: granted.context,
    };
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const service = new DeviceDiscoveryService(
        {
          listTenants: () => ["tenant-hangs", "tenant-a"],
          getTenant: async (id: string) => (id === "tenant-hangs" ? hanging : granted),
          getPublicInfosKeysForTenant: async () => [aesKey],
        } as never,
        cryptoAdapter,
        { tenantLookupTimeoutMs: 200 },
      );
      const challenge = service.createChallenge(user.userSigningKeyPair.publicKey);
      const sigBuf = await subtle.sign("Ed25519", signingKey, new TextEncoder().encode(challenge));
      const started = Date.now();
      const result = await service.discover(challenge, new Uint8Array(sigBuf));
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(result.tenants.map((t) => t.tenantId)).toEqual(["tenant-a"]);
      expect(warn.mock.calls.some(([line]) => String(line).includes("tenant-hangs: skipped"))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  }, 60000);

  test("a tenant still stuck from an earlier request is skipped without waiting again", async () => {
    const cryptoAdapter = new NodeCryptoAdapter();
    const factory = new BaseMindooTenantFactory(
      new InMemoryContentAddressedStoreFactory(),
      cryptoAdapter,
    );
    const user = await factory.createUserId("cn=carol/o=discover", "carol-pass-123");
    const subtle = cryptoAdapter.getSubtle();
    const signingKey = await subtle.importKey(
      "pkcs8",
      await decryptPrivateKey(cryptoAdapter, user.userSigningKeyPair.privateKey, "carol-pass-123", "signing"),
      { name: "Ed25519" },
      false,
      ["sign"],
    );
    let finishStuck: (value: null) => void = () => {};
    const stuck = new Promise<null>((resolve) => {
      finishStuck = resolve;
    });
    let stuckCalls = 0;
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const service = new DeviceDiscoveryService(
        {
          listTenants: () => ["tenant-stuck"],
          getTenant: async () => {
            throw new Error("unused");
          },
          getPublicInfosKeysForTenant: async () => [],
        } as never,
        cryptoAdapter,
        {
          tenantLookupTimeoutMs: 300,
          lookupTenant: () => {
            stuckCalls += 1;
            return stuck;
          },
        },
      );
      const ask = async () => {
        const challenge = service.createChallenge(user.userSigningKeyPair.publicKey);
        const sig = await subtle.sign("Ed25519", signingKey, new TextEncoder().encode(challenge));
        const started = Date.now();
        const result = await service.discover(challenge, new Uint8Array(sig));
        return { result, ms: Date.now() - started };
      };

      const first = await ask();
      expect(first.ms).toBeGreaterThanOrEqual(250);
      expect(first.result.tenants).toEqual([]);

      // Still stuck: answered at once, the tenant is not asked again.
      const second = await ask();
      expect(second.ms).toBeLessThan(250);
      expect(stuckCalls).toBe(1);

      // Once that lookup ends, the tenant is checked again.
      finishStuck(null);
      await new Promise((resolve) => setTimeout(resolve, 0));
      await ask();
      expect(stuckCalls).toBe(2);
    } finally {
      warn.mockRestore();
    }
  }, 60000);

  test("rejects invalid signatures", async () => {
    const cryptoAdapter = new NodeCryptoAdapter();
    const subtle = cryptoAdapter.getSubtle();
    const keyPair = (await subtle.generateKey(
      { name: "Ed25519" },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const pubPem = arrayBufferToPem(await subtle.exportKey("spki", keyPair.publicKey), "PUBLIC KEY");

    const service = new DeviceDiscoveryService(
      {
        listTenants: () => [],
        getTenant: async () => {
          throw new Error("unused");
        },
        getPublicInfosKeysForTenant: async () => [],
      } as never,
      cryptoAdapter,
    );
    const challenge = service.createChallenge(pubPem);
    await expect(service.discover(challenge, new Uint8Array(16))).rejects.toBeInstanceOf(
      DeviceDiscoveryAuthError,
    );
  });
});
