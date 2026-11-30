/**
 * Benchmark: what one L2 cache flush of a large document costs after a small
 * change (time spent in `flushToCache` and bytes handed to the cache store),
 * and what reading the document back from L2 costs afterwards.
 *
 * Skipped unless MINDOODB_BENCH=1:
 *
 *   MINDOODB_BENCH=1 npx jest DocCacheFlushBench --runInBand
 *
 * Optional: BENCH_SIZES=1,5,10 (approximate Automerge size in MB),
 * BENCH_EDITS=30 (small changes, one flush each).
 */
import * as Automerge from "@automerge/automerge";

import { BaseMindooTenantFactory } from "../core/BaseMindooTenantFactory";
import { InMemoryContentAddressedStore } from "../core/appendonlystores/InMemoryContentAddressedStore";
import { CacheManager } from "../core/cache/CacheManager";
import { InMemoryLocalCacheStore } from "../core/cache/LocalCacheStore";
import {
  ContentAddressedStoreFactory,
  CreateStoreResult,
  MindooDoc,
  OpenStoreOptions,
  StoreKind,
} from "../core/types";
import { NodeCryptoAdapter } from "../node/crypto/NodeCryptoAdapter";

const enabled = process.env.MINDOODB_BENCH === "1";
const SIZES = (process.env.BENCH_SIZES ?? "1,5,10").split(",").map(Number);
const EDITS = Number(process.env.BENCH_EDITS ?? 30);

class PersistentInMemoryStoreFactory implements ContentAddressedStoreFactory {
  private stores = new Map<string, CreateStoreResult>();
  createStore(dbId: string, options?: OpenStoreOptions): CreateStoreResult {
    let result = this.stores.get(dbId);
    if (!result) {
      result = {
        docStore: new InMemoryContentAddressedStore(dbId, StoreKind.docs, undefined, options),
        attachmentStore: new InMemoryContentAddressedStore(dbId, StoreKind.attachments, undefined, options),
      };
      this.stores.set(dbId, result);
    }
    return result;
  }
}

/** Counts what reaches the (plain) cache store, i.e. after encryption. */
class CountingCacheStore extends InMemoryLocalCacheStore {
  putBytes = 0;
  puts = 0;
  async put(type: string, id: string, value: Uint8Array): Promise<void> {
    this.putBytes += value.byteLength;
    this.puts += 1;
    return super.put(type, id, value);
  }
  reset() {
    this.putBytes = 0;
    this.puts = 0;
  }
}

// Text that compresses like prose (deflate ~2-3x), not like a repeated phrase.
let rng = 12345;
const rand = () => (rng = (rng * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
const syllables = "ka lo mi ne ra to su vi pe da qu ba ze fo gi hu ja le mo ni".split(" ");
const words = Array.from({ length: 5000 }, () =>
  Array.from({ length: 1 + Math.floor(rand() * 4) }, () => syllables[Math.floor(rand() * syllables.length)]).join(""),
);
function text(n: number): string {
  const parts: string[] = [];
  let len = 0;
  while (len < n) {
    const w = words[Math.floor(rand() * words.length)];
    parts.push(w);
    len += w.length + 1;
  }
  return parts.join(" ").padEnd(n, ".").slice(0, n);
}

interface Scenario {
  /** Fill the document in a few changes. */
  fill(db: any, doc: MindooDoc, mb: number): Promise<void>;
  /** One small change, e.g. a flag or a cell. */
  edit(d: MindooDoc, i: number, mb: number): void;
}

const scenarios: Record<string, Scenario> = {
  // A mail thread: messages with long bodies (atomic strings); an edit flags one.
  "mail-thread": {
    async fill(db, doc, mb) {
      const count = Math.round(mb * 600);
      for (let b = 0; b < count; b += 100) {
        await db.changeDoc(doc, (d: MindooDoc) => {
          const data = d.getData() as any;
          if (!data.messages) data.messages = [];
          for (let i = b; i < Math.min(count, b + 100); i++) {
            data.messages.push({
              from: new Automerge.ImmutableString(`user${i}@example.com`),
              body: new Automerge.ImmutableString(text(5000)),
              read: false,
            });
          }
        });
      }
    },
    edit(d, i, mb) {
      const messages = (d.getData() as any).messages;
      const m = messages[(i * 7919) % Math.round(mb * 600)];
      m.read = !m.read;
    },
  },
  // TeamGrid-like: many rows of cells; an edit sets one cell.
  grid: {
    async fill(db, doc, mb) {
      const rows = Math.round(mb * 16000);
      for (let b = 0; b < rows; b += 2000) {
        await db.changeDoc(doc, (d: MindooDoc) => {
          const data = d.getData() as any;
          if (!data.rows) data.rows = [];
          for (let r = b; r < Math.min(rows, b + 2000); r++) {
            data.rows.push({
              a: r,
              b: new Automerge.ImmutableString(`Item ${r}`),
              c: r * 1.5,
              d: new Automerge.ImmutableString(text(150)),
              e: true,
            });
          }
        });
      }
    },
    edit(d, i, mb) {
      (d.getData() as any).rows[(i * 7919) % Math.round(mb * 16000)].c = i;
    },
  },
};

const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
const fmt = (n: number) =>
  n >= 1e6 ? `${(n / 1e6).toFixed(2)} MB` : n >= 1e3 ? `${(n / 1e3).toFixed(1)} kB` : `${n} B`;

(enabled ? describe : describe.skip)("L2 cache flush benchmark", () => {
  const crypto = new NodeCryptoAdapter();
  const rows: Record<string, string>[] = [];

  afterAll(() => {
    // eslint-disable-next-line no-console
    console.table(rows);
  });

  for (const [name, scenario] of Object.entries(scenarios)) {
    for (const mb of SIZES) {
      it(`${name} ~${mb} MB`, async () => {
        const cacheStore = new CountingCacheStore();
        const factory = new BaseMindooTenantFactory(new PersistentInMemoryStoreFactory(), crypto, undefined, cacheStore);
        const { tenant } = await factory.createTenant({
          tenantId: `bench-${name}-${mb}`,
          adminName: "CN=admin/O=bench",
          adminPassword: "adminpw",
          userName: "CN=user/O=bench",
          userPassword: "userpw",
        });
        const t = tenant as any;
        const manager = t.cacheManager as CacheManager;
        clearTimeout((manager as any).timer);
        (manager as any).disposed = true;
        t.cacheManager = new CacheManager(manager.getStore(), { flushIntervalMs: 3_600_000 });
        const cm = t.cacheManager as CacheManager;

        const db = await tenant.openDB("bench");
        const doc = await db.createDocument();
        await scenario.fill(db, doc, mb);
        await cm.flush();
        const size = Automerge.save((db as any).docCache.get(doc.getId()).doc).byteLength;

        const ms: number[] = [];
        const bytes: number[] = [];
        let current = await db.getDocument(doc.getId());
        for (let i = 0; i < EDITS; i++) {
          await db.changeDoc(current, (d: MindooDoc) => scenario.edit(d, i, mb));
          current = await db.getDocument(doc.getId());
          cacheStore.reset();
          const start = performance.now();
          await cm.flush();
          ms.push(performance.now() - start);
          bytes.push(cacheStore.putBytes);
        }
        const heads = Automerge.getHeads((db as any).docCache.get(doc.getId()).doc);

        // Restart and read the document back from L2.
        clearTimeout((cm as any).timer);
        (cm as any).disposed = true;
        t.cacheManager = new CacheManager(cm.getStore(), { flushIntervalMs: 3_600_000 });
        t.databaseCache.clear();
        const db2 = await tenant.openDB("bench", { documentCacheConfig: { restoreToL2: true } } as any);
        const start = performance.now();
        const reloaded = await db2.getDocument(doc.getId());
        const loadMs = performance.now() - start;
        const reloadedHeads = Automerge.getHeads((db2 as any).docCache.get(reloaded.getId()).doc);
        expect(reloadedHeads).toEqual(heads);

        rows.push({
          scenario: name,
          docSize: fmt(size),
          flushMsMedian: median(ms).toFixed(1),
          flushMsTotal: sum(ms).toFixed(0),
          bytesPerFlushMedian: fmt(median(bytes)),
          bytesTotal: fmt(sum(bytes)),
          loadFromL2Ms: loadMs.toFixed(0),
        });
        await t.disposeCacheManager?.();
      }, 600_000);
    }
  }
});
