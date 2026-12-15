/**
 * A directory whose entries predate metadata signatures (v1: no
 * `metadataSignature`, no `entryVersion`) must not deadlock.
 *
 * Verifying such an entry asks for the tenant's storage-format floor
 * (`getRequireMetadataSignatureSince`), which reads the directory-state head.
 * When that happens while the time-travel pass is building the head, the
 * lookup queued behind the running pass and the pass waited for the lookup:
 * every later directory call on that tenant hung forever. On demo-server1 this
 * made ten old tenants never answer device discovery.
 */
import { describe, expect, test } from "@jest/globals";
import { BaseMindooTenantFactory } from "../core/BaseMindooTenantFactory";
import { InMemoryContentAddressedStore } from "../core/appendonlystores/InMemoryContentAddressedStore";
import { NodeCryptoAdapter } from "../node/crypto/NodeCryptoAdapter";
import {
  StoreKind,
  type ContentAddressedStoreFactory,
  type CreateStoreResult,
  type OpenStoreOptions,
} from "../core/types";
import type { BaseMindooTenantDirectory } from "../core/BaseMindooTenantDirectory";

/** Remove the v2 fields from whatever a store read returns. */
function stripV2(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripV2);
  if (value && typeof value === "object" && !(value instanceof Uint8Array)) {
    const record = value as Record<string, unknown>;
    if ("metadataSignature" in record || "entryVersion" in record) {
      const { metadataSignature: _m, entryVersion: _v, ...rest } = record;
      return rest;
    }
    if (Array.isArray(record.entries)) return { ...record, entries: stripV2(record.entries) };
  }
  return value;
}

/**
 * Stores shared across tenant instances; once `legacy` is on, reads of the
 * directory look like a tenant written before metadata signatures existed.
 */
class LegacyDirectoryStoreFactory implements ContentAddressedStoreFactory {
  legacy = false;
  private readonly stores = new Map<string, CreateStoreResult>();

  createStore(dbId: string, options?: OpenStoreOptions): CreateStoreResult {
    let result = this.stores.get(dbId);
    if (!result) {
      result = {
        docStore: new InMemoryContentAddressedStore(dbId, StoreKind.docs, undefined, options),
        attachmentStore: new InMemoryContentAddressedStore(dbId, StoreKind.attachments, undefined, options),
      };
      this.stores.set(dbId, result);
    }
    if (dbId !== "directory") return result;
    const factory = this;
    const docStore = new Proxy(result.docStore, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          const out = (value as (...a: unknown[]) => unknown).apply(target, args);
          if (!factory.legacy) return out;
          return out instanceof Promise ? out.then(stripV2) : stripV2(out);
        };
      },
    });
    return { ...result, docStore };
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | "timeout"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

describe("directory with legacy (v1) entries", () => {
  test("an unknown signing key is answered instead of hanging", async () => {
    const cryptoAdapter = new NodeCryptoAdapter();
    const stores = new LegacyDirectoryStoreFactory();
    const factory = new BaseMindooTenantFactory(stores, cryptoAdapter);
    const password = "legacy-pass-123";
    const adminUser = await factory.createUserId("cn=admin/o=legacy", password);
    const appUser = await factory.createUserId("cn=user/o=legacy", password);
    const created = await factory.createTenant({
      tenantId: `legacy-${Date.now().toString(16)}`,
      adminUser,
      adminPassword: password,
      appUser,
      userPassword: password,
    });

    // A fresh instance over the same stores, as a server loads a tenant.
    stores.legacy = true;
    const reopened = await factory.openTenant(
      created.tenant.getId(),
      adminUser.userSigningKeyPair.publicKey,
      adminUser.userEncryptionKeyPair.publicKey,
      appUser,
      password,
      created.keyBag,
    );
    const directory = (await reopened.openDirectory()) as BaseMindooTenantDirectory;

    const stranger = await factory.createUserId("cn=stranger/o=legacy", password);
    const unknown = await withTimeout(
      directory.getUserBySigningPublicKey(stranger.userSigningKeyPair.publicKey),
      15_000,
    );
    expect(unknown).toBeNull();

    // The known user is still found, and the head is usable afterwards.
    const known = await withTimeout(directory.getUserBySigningPublicKey(appUser.userSigningKeyPair.publicKey), 15_000);
    expect(known).not.toBe("timeout");
    expect(known).not.toBeNull();
    expect(await withTimeout(directory.getDirectoryStateHead(), 15_000)).not.toBe("timeout");
  }, 60_000);
});
