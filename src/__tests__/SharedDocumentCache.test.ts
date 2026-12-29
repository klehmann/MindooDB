/**
 * Several objects of one tenant over the same stores and the same cache, as in a host
 * whose apps each open the tenant on their own: whatever the order in which they write
 * their cache, the next start shows what the stores hold.
 */
import { DatabaseSync } from "node:sqlite";

import { BaseMindooTenantFactory } from "../core/BaseMindooTenantFactory";
import { InMemoryContentAddressedStore } from "../core/appendonlystores/InMemoryContentAddressedStore";
import { InMemoryLocalCacheStore } from "../core/cache/LocalCacheStore";
import { SqliteDocStateTable, withDocStateTable } from "../core/cache/DocStateTable";
import {
  StoreKind,
  type ContentAddressedStoreFactory,
  type CreateStoreResult,
  type MindooDB,
  type MindooTenant,
  type OpenStoreOptions,
} from "../core/types";
import { createNodeSqliteExecutor } from "../node/appendonlystores/sqlite/NodeSqliteStore";
import { NodeCryptoAdapter } from "../node/crypto/NodeCryptoAdapter";

class SharedStores implements ContentAddressedStoreFactory {
  readonly stores = new Map<string, CreateStoreResult>();
  createStore(dbId: string, options?: OpenStoreOptions): CreateStoreResult {
    let created = this.stores.get(dbId);
    if (!created) {
      created = {
        docStore: new InMemoryContentAddressedStore(dbId, StoreKind.docs, undefined, options),
        attachmentStore: new InMemoryContentAddressedStore(dbId, StoreKind.attachments, undefined, options),
      };
      this.stores.set(dbId, created);
    }
    return created;
  }
}

function random(seed: number): () => number {
  let state = seed;
  return () => (state = (state * 1103515245 + 12345) % 2147483648) / 2147483648;
}

describe.each(["checkpoint", "rows"])("a document cache shared by several objects of a tenant (%s)", (backend) => {
  const crypto = new NodeCryptoAdapter();
  let open: (cached?: boolean) => Promise<MindooTenant>;
  const opened: MindooTenant[] = [];
  let tenants: MindooTenant[];

  beforeAll(async () => {
    const stores = new SharedStores();
    const plain = new InMemoryLocalCacheStore();
    const cache = backend === "checkpoint"
      ? plain
      : withDocStateTable(plain, new SqliteDocStateTable(createNodeSqliteExecutor(new DatabaseSync(":memory:"))));
    const made = await new BaseMindooTenantFactory(stores, crypto, undefined, cache).createTenant({
      tenantId: "shared-cache",
      adminName: "CN=admin/O=test",
      adminPassword: "adminpw",
      userName: "CN=anna/O=test",
      userPassword: "userpw",
    });
    opened.push(made.tenant);
    open = async (cached = true) => {
      const factory = new BaseMindooTenantFactory(stores, crypto, undefined, cached ? cache : undefined);
      const tenant = await factory.openTenant("shared-cache", made.adminUser.userSigningKeyPair.publicKey as string, made.adminUser.userEncryptionKeyPair.publicKey as string, made.appUser, "userpw", made.keyBag);
      opened.push(tenant);
      return tenant;
    };
    tenants = [await open(), await open()];
  }, 30000);

  afterAll(async () => {
    for (const tenant of opened.splice(0)) await (tenant as any).disposeCacheManager?.();
  });

  const flush = (tenant: MindooTenant) => (tenant as any).cacheManager.flush({ force: true });
  const contents = async (db: MindooDB) => {
    const out: Record<string, unknown> = {};
    for (const id of (await db.getAllDocumentIds()).sort()) {
      const { _lastModified, _attachments, ...fields } = (await db.getDocument(id)).getData();
      out[id] = fields;
    }
    return out;
  };

  it.each(Array.from({ length: 40 }, (_, i) => i + 1))("shows what the stores hold after a restart (seed %i)", async (seed) => {
    const next = random(seed * 7919);
    const name = `crm${seed}`;
    const dbs = [await tenants[0].openDB(name), await tenants[1].openDB(name)];
    const ids: string[] = [];
    for (let step = 0; step < 24; step++) {
      const which = next() < 0.5 ? 0 : 1;
      const db = dbs[which];
      const action = next();
      if (ids.length === 0 || action < 0.15) {
        const doc = await db.createDocument();
        await db.changeDoc(doc, (d) => void (d.getData().n = step));
        ids.push(doc.getId());
      } else if (action < 0.55) {
        await db.syncStoreChanges();
        const id = ids[Math.floor(next() * ids.length)];
        await db.changeDoc(await db.getDocument(id), (d) => void (d.getData()[`f${step % 5}`] = step));
      } else if (action < 0.7) {
        await db.syncStoreChanges();
      } else if (action < 0.85) {
        await contents(db);
      } else {
        await flush(tenants[which]);
      }
    }
    const first = next() < 0.5 ? 0 : 1;
    await flush(tenants[first]);
    await flush(tenants[1 - first]);
    const restarted = await (await open()).openDB(name);
    await restarted.syncStoreChanges();
    const truth = await contents(await (await open(false)).openDB(name));
    expect(await contents(restarted)).toEqual(truth);
  }, 30000);
});
