/**
 * Queries with a `near` clause: the documents with the nearest vectors, of
 * those that everything else in the query allows (docs/vector-search.md).
 * Each test runs with the index in SQLite and in memory; the expected
 * documents come from an exact comparison of all vectors.
 */
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";

import { BaseMindooTenantFactory } from "../core/BaseMindooTenantFactory";
import { InMemoryContentAddressedStore } from "../core/appendonlystores/InMemoryContentAddressedStore";
import { InMemoryLocalCacheStore, type LocalCacheStore } from "../core/cache/LocalCacheStore";
import { SqliteSummaryTable } from "../core/cache/SummaryTable";
import { SqliteFulltextTable } from "../core/cache/FulltextTable";
import { MindooDB, MindooTenant, ContentAddressedStoreFactory, CreateStoreResult, OpenStoreOptions, StoreKind } from "../core/types";
import { NodeCryptoAdapter } from "../node/crypto/NodeCryptoAdapter";
import { createNodeSqliteExecutor } from "../node/appendonlystores/sqlite/NodeSqliteStore";
import { createViewLanguage } from "../core/expressions";
import { queryAcross } from "../core/query/queryAcross";
import { setSummarySqlMinEntries } from "../core/query/executeQuery";
import type { MindooQuery } from "../core/query/types";
import { DocumentFullTextIndex } from "../core/indexing/fulltext/DocumentFullTextIndex";
import { decodeVector, encodeVector, extractVectorRows, VectorIndex } from "../core/indexing/fulltext/VectorIndex";

const v = createViewLanguage<Record<string, unknown>>();

class StoreFactory implements ContentAddressedStoreFactory {
  private stores = new Map<string, CreateStoreResult>();
  createStore(dbId: string, options?: OpenStoreOptions): CreateStoreResult {
    let found = this.stores.get(dbId);
    if (!found) {
      found = {
        docStore: new InMemoryContentAddressedStore(dbId, StoreKind.docs, undefined, options),
        attachmentStore: new InMemoryContentAddressedStore(dbId, StoreKind.attachments, undefined, options),
      };
      this.stores.set(dbId, found);
    }
    return found;
  }
}

/** The same numbers in every run (mulberry32). */
function randomNumbers(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
/** Around a few centers, as embeddings are around topics. */
function vectors(count: number, size: number): Float32Array[] {
  const random = randomNumbers(7);
  const centers = Array.from({ length: 12 }, () => Array.from({ length: size }, () => random() - 0.5));
  return Array.from({ length: count }, (_, i) => Float32Array.from(centers[i % 12], (x) => x + (random() - 0.5) * 0.9));
}
function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let [ab, aa, bb] = [0, 0, 0];
  for (let i = 0; i < a.length; i++) {
    ab += a[i] * b[i];
    aa += a[i] * a[i];
    bb += b[i] * b[i];
  }
  return ab / Math.sqrt(aa * bb);
}
function exact(all: Iterable<[string, ArrayLike<number>]>, wanted: ArrayLike<number>, limit: number): string[] {
  return [...all]
    .map(([id, vector]) => ({ id, near: cosine(vector, wanted) }))
    .sort((a, b) => b.near - a.near)
    .slice(0, limit)
    .map(({ id }) => id);
}

describe("VectorIndex", () => {
  it("finds nearly all that an exact comparison finds among many vectors", async () => {
    const all = vectors(6000, 256);
    const index = new VectorIndex(["meaning"], false);
    all.forEach((vector, i) => index.put(`d${i}`, extractVectorRows({ meaning: encodeVector(vector) }, ["meaning"])));
    let right = 0;
    const named = all.map((vector, i): [string, Float32Array] => [`d${i}`, vector]);
    for (let q = 0; q < 20; q++) {
      const wanted = all[q * 31].map((x, i) => x + Math.sin(i * q) * 0.2);
      const found = (await index.nearest({ field: "meaning", vector: wanted, limit: 10 }, null, null)).map((hit) => hit.docId);
      expect(found).toHaveLength(10);
      right += exact(named, wanted, 10).filter((id) => found.includes(id)).length;
    }
    expect(right).toBeGreaterThanOrEqual(194);

    // The same from its stored form, also after changes.
    index.put("d1", []);
    index.put("new", extractVectorRows({ meaning: [...all[1]] }, ["meaning"]));
    const restored = new VectorIndex(["meaning"], false);
    restored.restore(index.serialize());
    const search = { field: "meaning", vector: all[1], limit: 5 };
    const hits = await restored.nearest(search, null, null);
    expect(hits).toEqual(await index.nearest(search, null, null));
    expect(hits[0].docId).toBe("new");
    expect(hits[0].nearness).toBeCloseTo(1, 2);
    expect(() => restored.restore(index.serialize().slice(0, -1))).toThrow();
  });

  it("only takes what is a vector", () => {
    const rows = (value: unknown) => extractVectorRows({ a: { b: value } }, ["a.b"]).length;
    expect([[1, 2], [0.5], encodeVector([3, 4, 5])].map(rows)).toEqual([1, 1, 1]);
    const none = [undefined, null, "text", 5, [], [0, 0], [1, "2"], [1, NaN], [Infinity], new Uint8Array(5), new Uint8Array(0), new Array(8193).fill(1)];
    expect(none.map(rows)).toEqual(none.map(() => 0));
    expect([...decodeVector(encodeVector([1.5, -2]))]).toEqual([1.5, -2]);
  });
});

for (const inTable of [true, false]) describe(`near clause, index ${inTable ? "in SQLite" : "in memory"}`, () => {
  const SIZE = 48;
  const COUNT = 120;
  const all = vectors(COUNT + 10, SIZE);
  const wanted = Array.from(all[COUNT + 1]);
  const near = { field: "meaning", vector: wanted, limit: 8 };
  const id = (i: number) => `${i % 2 === 0 ? "a" : "b"}_${String(i).padStart(4, "0")}`;
  const expected = (allowed: (i: number) => boolean, limit = 8, changed: Record<number, ArrayLike<number>> = {}) =>
    exact(
      all.slice(0, COUNT).flatMap((vector, i): Array<[string, ArrayLike<number>]> => (allowed(i) ? [[id(i), changed[i] ?? vector]] : [])),
      wanted,
      limit,
    );
  let dir: string;
  let tenant: MindooTenant;
  let plain: InMemoryLocalCacheStore;
  let fulltextTable: SqliteFulltextTable;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "vectors-"));
    const file = path.join(dir, "cache.db");
    const summaryTable = new SqliteSummaryTable(createNodeSqliteExecutor(new DatabaseSync(file)), { collation: "root" });
    fulltextTable = new SqliteFulltextTable(createNodeSqliteExecutor(new DatabaseSync(file)));
    plain = new InMemoryLocalCacheStore();
    const cacheStore = Object.assign(
      {
        get: (type, key) => plain.get(type, key),
        getMany: (type, keys) => plain.getMany(type, keys),
        put: (type, key, value) => plain.put(type, key, value),
        delete: (type, key) => plain.delete(type, key),
        list: (type) => plain.list(type),
        clear: () => plain.clear(),
      } satisfies LocalCacheStore,
      inTable ? { getSummaryTable: () => summaryTable, getFulltextTable: () => fulltextTable } : {},
    );
    const factory = new BaseMindooTenantFactory(new StoreFactory(), new NodeCryptoAdapter(), undefined, cacheStore);
    const created = await factory.createTenant({
      tenantId: "vector-tenant",
      adminName: "CN=admin/O=test",
      adminPassword: "adminpw",
      userName: "CN=user/O=test",
      userPassword: "userpw",
    });
    tenant = created.tenant;
    setSummarySqlMinEntries(inTable ? 0 : 2000);
  }, 30000);
  afterEach(async () => {
    setSummarySqlMinEntries(2000);
    await (tenant as unknown as { disposeCacheManager?(): Promise<void> }).disposeCacheManager?.();
    rmSync(dir, { recursive: true, force: true });
  });

  async function openSeeded(name = "films", from = 0, to = COUNT): Promise<MindooDB> {
    const db = await tenant.openDB(name);
    await db.setFulltextSetup!({ vectors: ["meaning"], include: ["title"], enabled: true });
    await db.createDocuments(
      all.slice(from, to).map((vector, n) => {
        const i = from + n;
        return {
          id: id(i),
          initialValues: { title: i % 3 === 0 ? "sea report" : "mountain", year: 2000 + (i % 20), meaning: i % 5 === 0 ? [...vector] : encodeVector(vector) },
        };
      }),
    );
    return db;
  }
  const ids = async (db: MindooDB, query: MindooQuery) => (await db.query!(query)).rows.map((row) => row.docId);

  it("finds the nearest, together with filters, words, id prefixes and pages", async () => {
    const db = await openSeeded();
    const plain = await db.query!({ near, fields: ["title"] });
    expect(plain.rows.map((row) => row.docId)).toEqual(expected(() => true));
    expect(plain.total).toBe(8);
    expect(plain.rows[0].nearness).toBeCloseTo(cosine(all[Number(plain.rows[0].docId.slice(2))], wanted), 2);
    expect(plain.rows[0].fields).toEqual({ title: expect.any(String) });
    // A list of numbers is a vector, too; without a limit there are 100.
    expect((await db.query!({ near: { field: "meaning", vector: Float32Array.from(wanted) } })).total).toBe(100);

    const late = v.gt(v.field("year"), 2010);
    expect(await ids(db, { near, filter: late })).toEqual(expected((i) => i % 20 > 10));
    expect(await ids(db, { near, filter: v.contains(v.field("title"), "ounta") })).toEqual(expected((i) => i % 3 !== 0));
    expect(await ids(db, { near, idPrefix: "a" })).toEqual(expected((i) => i % 2 === 0));
    const words = await db.query!({ near, text: { query: "report" }, filter: late, idPrefix: "b" });
    expect(words.rows.map((row) => row.docId)).toEqual(expected((i) => i % 3 === 0 && i % 20 > 10 && i % 2 === 1));
    expect(words.rows.every((row) => row.textScore! > 0 && row.nearness! > -1)).toBe(true);
    expect((await db.query!({ near, text: { query: "nowhere" } })).total).toBe(0);

    // Pages go through the documents that were found, in any order.
    const first = await db.query!({ near, limit: 5 });
    expect([first.rows.length, first.total]).toEqual([5, 8]);
    const second = await ids(db, { near, limit: 5, after: first.nextCursor });
    expect([...first.rows.map((row) => row.docId), ...second]).toEqual(expected(() => true));
    const byYear = await db.query!({ near, sortBy: [{ field: "year" }] });
    expect(byYear.rows.map((row) => row.docId).sort()).toEqual(expected(() => true).sort());
    const years = byYear.rows.map((row) => row.fields.year as number);
    expect(years).toEqual([...years].sort((a, b) => a - b));
    const related = { rest: { filter: 'v.eq(v.field("year"), v.parent("year"))', require: "none" as const } };
    expect((await db.query!({ near, related })).total).toBe(0);
  }, 60000);

  it("follows changes, deletions and a restart", async () => {
    const db = await openSeeded();
    const [best, next] = await ids(db, { near });
    await db.changeDoc(await db.getDocument(best), (d) => {
      d.getData().meaning = encodeVector(wanted.map((x) => -x));
    });
    await db.deleteDocument(next);
    const far = expected(() => true, COUNT).slice(-1)[0];
    await db.changeDoc(await db.getDocument(far), (d) => {
      d.getData().meaning = wanted;
    });
    // Without a vector, and with one of another size.
    const [third, fourth] = expected((i) => ![best, next, far].includes(id(i)));
    await db.changeDoc(await db.getDocument(third), (d) => {
      delete d.getData().meaning;
    });
    await db.changeDoc(await db.getDocument(fourth), (d) => {
      d.getData().meaning = [1, 2, 3];
    });
    const now = [far, ...expected((i) => ![best, next, far, third, fourth].includes(id(i)), 7)];
    expect(await ids(db, { near })).toEqual(now);
    expect(await ids(db, { near: { field: "meaning", vector: [1, 2, 3] } })).toEqual([fourth]);

    // Another instance continues the stored index.
    const manager = (tenant as unknown as { cacheManager: { flush(): Promise<void> } }).cacheManager;
    await manager.flush();
    const used = db.getFullTextIndex!();
    const again = new DocumentFullTextIndex(db, used.getConfig());
    again.attachCache(manager as never, used.getCachePrefix(), { useTable: inTable });
    const steps: number[] = [];
    await again.update({ onProgress: ({ processed }) => void steps.push(processed) });
    expect(Math.max(...steps)).toBe(0);
    expect((await again.nearest(near)).map((hit) => hit.docId)).toEqual(now);

    // Without the field in the setup its vectors are gone.
    await db.setFulltextSetup!({ enabled: true });
    await expect(db.query!({ near })).rejects.toMatchObject({ code: "fulltext-not-enabled" });
    if (!inTable) {
      expect(await plain.list("fulltext")).toEqual(expect.arrayContaining([expect.stringMatching(/\/vectors$/)]));
      await manager.flush();
      expect((await plain.list("fulltext")).filter((key) => key.endsWith("/vectors"))).toEqual([]);
    }
    if (inTable) {
      await db.getFullTextIndex!().searchHits("report");
      expect(await fulltextTable.readVectorBits(used.getCachePrefix(), "meaning", null, 10)).toEqual([]);
    }
  }, 60000);

  it("needs no words, and says what is missing", async () => {
    const db = await tenant.openDB("plain");
    await db.createDocuments(all.slice(0, 20).map((vector, i) => ({ id: id(i), initialValues: { title: "sea", meaning: encodeVector(vector) } })));
    await expect(db.query!({ near })).rejects.toMatchObject({ code: "fulltext-not-enabled" });
    await db.setFulltextSetup!({ vectors: ["meaning"] });
    expect(await db.getFulltextSetup!()).toEqual({ vectors: ["meaning"] });
    expect(await ids(db, { near })).toEqual(expected((i) => i < 20));
    await expect(db.query!({ text: { query: "sea" } })).rejects.toMatchObject({ code: "fulltext-not-enabled" });
    await expect(db.query!({ near: { field: "title", vector: wanted } })).rejects.toMatchObject({ code: "fulltext-not-enabled" });
    await expect(db.query!({ near: { field: "meaning", vector: [] } })).rejects.toThrow("numbers");
    await expect(db.query!({ near }, { allowFullScan: true })).rejects.toThrow("allowFullScan");
    await expect(db.query!({ sortBy: [{ special: "nearness" }] })).rejects.toThrow("nearness");
  }, 60000);

  it("works in a draft and across databases", async () => {
    const db = await openSeeded();
    const best = (await ids(db, { near }))[0];
    const draft = await tenant.createDraft!({ label: "New vectors" });
    const inDraft = await draft.openDB("films");
    await inDraft.changeDoc(await inDraft.getDocument(best), (d) => {
      d.getData().meaning = encodeVector(wanted.map((x) => -x));
    });
    const added = await inDraft.createDocument({ id: "a_new" });
    await inDraft.changeDoc(added, (d) => {
      d.getData().meaning = encodeVector(wanted);
    });
    const others = expected((i) => id(i) !== best, 7);
    expect(await ids(inDraft, { near })).toEqual(["a_new", ...others]);
    expect(await ids(inDraft, { near, filter: v.gt(v.field("year"), 0) })).toEqual(others.concat(expected((i) => ![best, ...others].includes(id(i)), 1)));
    expect(await ids(db, { near })).toEqual(expected(() => true));

    const more = await openSeeded("more", COUNT, COUNT + 10);
    const found = await queryAcross([{ db, origin: "films" }, { db: more, origin: "more" }], { near, limit: 5 });
    const everything = all.map((vector, i): [string, Float32Array] => [id(i), vector]);
    expect(found.rows.map((row) => row.docId)).toEqual(exact(everything, wanted, 5));
    expect([found.total, found.rows[0].origin]).toEqual([8, "more"]);
  }, 60000);
});
