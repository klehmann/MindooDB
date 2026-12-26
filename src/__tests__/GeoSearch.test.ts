/**
 * Queries with a `geo` clause: documents in a circle or box on the map
 * (docs/geo-search.md). Each test runs on rows in SQLite with an index on
 * the coordinates, and on the summary in memory; the expected documents
 * come from a plain loop over all places.
 */
import { DatabaseSync } from "node:sqlite";

import { BaseMindooTenantFactory } from "../core/BaseMindooTenantFactory";
import { InMemoryContentAddressedStore } from "../core/appendonlystores/InMemoryContentAddressedStore";
import { InMemoryLocalCacheStore, type LocalCacheStore } from "../core/cache/LocalCacheStore";
import { SqliteSummaryTable } from "../core/cache/SummaryTable";
import { MindooDB, MindooTenant, ContentAddressedStoreFactory, CreateStoreResult, OpenStoreOptions, StoreKind } from "../core/types";
import { NodeCryptoAdapter } from "../node/crypto/NodeCryptoAdapter";
import { createNodeSqliteExecutor } from "../node/appendonlystores/sqlite/NodeSqliteStore";
import { createViewLanguage } from "../core/expressions";
import { queryAcross } from "../core/query/queryAcross";
import { setSummarySqlMinEntries } from "../core/query/executeQuery";
import { distanceBetween, prepareGeo } from "../core/query/geo";
import type { MindooGeoBox, MindooQuery, MindooQueryGeoClause } from "../core/query/types";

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

describe("distances and boxes", () => {
  const berlin = { lat: 52.520008, lng: 13.404954 };
  const paris = { lat: 48.856613, lng: 2.352222 };
  const allows = (geo: MindooQueryGeoClause, lat: unknown, lng: unknown) => prepareGeo(geo)!.test({ lat, lng }) !== null;

  it("knows how far places are from each other", () => {
    expect(distanceBetween(berlin, paris)).toBeCloseTo(877464, -3);
    expect(distanceBetween(berlin, berlin)).toBe(0);
    expect(distanceBetween({ lat: 0, lng: 0 }, { lat: 0, lng: 180 })).toBeCloseTo(Math.PI * 6371008.8, 0);
    // Across the 180th meridian, and over a pole.
    expect(distanceBetween({ lat: 0, lng: 179.5 }, { lat: 0, lng: -179.5 })).toBeCloseTo(111195, -1);
    expect(distanceBetween({ lat: 89.5, lng: 0 }, { lat: 89.5, lng: 180 })).toBeCloseTo(111195, -1);
  });

  it("takes boxes across the 180th meridian in both ways to write them", () => {
    const boxes: MindooGeoBox[] = [
      { south: -20, north: 0, west: 170, east: -170 },
      { south: -20, north: 0, west: 170, east: 190 },
      { south: -20, north: 0, west: -190, east: -170 },
    ];
    for (const within of boxes) {
      expect([170, 175, 180, -180, -175, -170].map((lng) => allows({ within }, -10, lng))).toEqual(new Array(6).fill(true));
      expect([169.9, -169.9, 0].map((lng) => allows({ within }, -10, lng))).toEqual([false, false, false]);
      expect(allows({ within }, 0.1, 175)).toBe(false);
    }
    const all = { south: -90, north: 90, west: -180, east: 180 };
    expect([-180, 0, 180].map((lng) => allows({ within: all }, 90, lng))).toEqual([true, true, true]);
    // The edges belong to the box, and a box can be a single place.
    expect(allows({ within: { south: 52.520008, north: 52.520008, west: 13.404954, east: 13.404954 } }, berlin.lat, berlin.lng)).toBe(true);
  });

  it("leaves out what is no place, and refuses clauses without sense", () => {
    const anywhere = { around: berlin };
    for (const [lat, lng] of [[undefined, 1], ["52", "13"], [null, null], [91, 0], [0, 181], [NaN, 0]]) {
      expect(allows(anywhere, lat, lng)).toBe(false);
    }
    const wrong: unknown[] = [
      {},
      { around: { lat: 91, lng: 0 } },
      { around: { lat: 1 } },
      { around: { ...berlin, radius: -1 } },
      { around: { ...berlin, radius: "5" } },
      { within: { south: 1, north: 0, west: 0, east: 1 } },
      { within: { south: 0, north: 1, west: 0 } },
      { fields: { lat: "a" , lng: 5 }, around: berlin },
    ];
    for (const clause of wrong) expect(() => prepareGeo(clause as MindooQueryGeoClause)).toThrow("geo clause");
  });
});

for (const inTable of [true, false]) describe(`geo clause, summary ${inTable ? "in SQLite" : "in memory"}`, () => {
  let tenant: MindooTenant;
  const COUNT = 400;
  const random = randomNumbers(3);
  /** Around Berlin, around the 180th meridian, and all over the world. */
  const places = Array.from({ length: COUNT }, (_, i) =>
    i % 4 === 3
      ? { lat: random() * 180 - 90, lng: random() * 360 - 180 }
      : i % 4 === 2
        ? { lat: -17 + random(), lng: ((179 + random() * 2 + 180) % 360) - 180 }
        : { lat: 52.5 + (random() - 0.5) / 5, lng: 13.4 + (random() - 0.5) / 3 },
  );
  const id = (i: number) => `${i % 3 === 0 ? "a" : "b"}_${String(i).padStart(4, "0")}`;
  const berlin = { lat: 52.52, lng: 13.405 };
  const fiji = { lat: -16.5, lng: 180 };
  const expected = (center: typeof berlin, radius = Infinity, allowed: (i: number) => boolean = () => true) =>
    places
      .map((place, i) => ({ i, far: distanceBetween(center, place) }))
      .filter(({ i, far }) => far <= radius && allowed(i))
      .sort((a, b) => a.far - b.far)
      .map(({ i }) => id(i));

  beforeEach(async () => {
    const summaryTable = new SqliteSummaryTable(createNodeSqliteExecutor(new DatabaseSync(":memory:")), { collation: "root" });
    const plain = new InMemoryLocalCacheStore();
    const cacheStore = Object.assign(
      {
        get: (type, key) => plain.get(type, key),
        getMany: (type, keys) => plain.getMany(type, keys),
        put: (type, key, value) => plain.put(type, key, value),
        delete: (type, key) => plain.delete(type, key),
        list: (type) => plain.list(type),
        clear: () => plain.clear(),
      } satisfies LocalCacheStore,
      inTable ? { getSummaryTable: () => summaryTable } : {},
    );
    const factory = new BaseMindooTenantFactory(new StoreFactory(), new NodeCryptoAdapter(), undefined, cacheStore);
    const created = await factory.createTenant({
      tenantId: "geo-tenant",
      adminName: "CN=admin/O=test",
      adminPassword: "adminpw",
      userName: "CN=user/O=test",
      userPassword: "userpw",
    });
    tenant = created.tenant;
    setSummarySqlMinEntries(inTable ? 0 : Infinity);
  }, 30000);
  afterEach(async () => {
    setSummarySqlMinEntries(2000);
    await (tenant as unknown as { disposeCacheManager?(): Promise<void> }).disposeCacheManager?.();
  });

  async function openSeeded(name = "sites", from = 0, to = COUNT): Promise<MindooDB> {
    const db = await tenant.openDB(name);
    await db.setSummarySetup!({ include: ["place.lat", "place.lng"], indexes: [["lat", "lng"]] });
    await db.createDocuments(
      places.slice(from, to).map((place, n) => ({
        id: id(from + n),
        initialValues: { kind: (from + n) % 5 === 0 ? "tree" : "bench", ...place, place: { lat: place.lat, lng: place.lng } },
      })),
    );
    await db.createDocuments([{ initialValues: { kind: "bench" } }, { initialValues: { kind: "tree", lat: "52.5", lng: "13.4" } }]);
    return db;
  }
  const ids = async (db: MindooDB, query: MindooQuery) => (await db.query!(query)).rows.map((row) => row.docId);

  it("finds what is in a circle, the nearest first", async () => {
    const db = await openSeeded();
    const near = await db.query!({ geo: { around: { ...berlin, radius: 5000 } } });
    expect(near.rows.length).toBeGreaterThan(20);
    expect(near.rows.map((row) => row.docId)).toEqual(expected(berlin, 5000));
    expect(near.total).toBe(near.rows.length);
    expect(near.rows[0].distance).toBeCloseTo(distanceBetween(berlin, near.rows[0].fields as never), 6);
    expect(await ids(db, { geo: { around: { ...fiji, radius: 60000 } } })).toEqual(expected(fiji, 60000));
    expect(expected(fiji, 60000).length).toBeGreaterThan(20);
    // At a pole, and all of the earth.
    expect(await ids(db, { geo: { around: { lat: 89, lng: 10, radius: 3e6 } } })).toEqual(expected({ lat: 89, lng: 10 }, 3e6));
    expect((await db.query!({ geo: { around: berlin } })).total).toBe(COUNT);

    const twenty = await db.query!({ geo: { around: berlin }, limit: 20 });
    expect(twenty.rows.map((row) => row.docId)).toEqual(expected(berlin).slice(0, 20));
    const next = await db.query!({ geo: { around: berlin }, limit: 20, after: twenty.nextCursor });
    expect(next.rows.map((row) => row.docId)).toEqual(expected(berlin).slice(20, 40));
    expect((await ids(db, { geo: { around: berlin }, sortBy: [{ special: "distance", direction: "descending" }], limit: 3 }))).toEqual(
      expected(berlin).reverse().slice(0, 3),
    );
  }, 60000);

  it("combines with filters, id prefixes, boxes, other fields and a full scan", async () => {
    const db = await openSeeded();
    const around = { ...berlin, radius: 8000 };
    const tree = v.eq(v.field("kind"), "tree");
    expect(await ids(db, { geo: { around }, filter: tree })).toEqual(expected(berlin, 8000, (i) => i % 5 === 0));
    expect(await ids(db, { geo: { around }, idPrefix: "a" })).toEqual(expected(berlin, 8000, (i) => i % 3 === 0));
    const fields = { lat: "place.lat", lng: "place.lng" };
    expect(await ids(db, { geo: { fields, around } })).toEqual(expected(berlin, 8000));
    const north = { south: 52.52, north: 53, west: 13, east: 14 };
    expect(await ids(db, { geo: { around, within: north } })).toEqual(expected(berlin, 8000, (i) => places[i].lat >= 52.52));

    const date = { south: -17, north: -16, west: 179.5, east: -179.5 };
    const inBox = await db.query!({ geo: { within: date }, sortBy: [{ field: "lat" }], fields: ["lat"] });
    const wanted = places.map((place, i) => ({ ...place, i })).filter((p) => p.lat >= -17 && p.lat <= -16 && Math.abs(p.lng) >= 179.5);
    expect(wanted.length).toBeGreaterThan(20);
    expect(inBox.rows.map((row) => row.docId)).toEqual(wanted.sort((a, b) => a.lat - b.lat).map(({ i }) => id(i)));
    expect(inBox.rows[0]).toEqual({ docId: expect.any(String), fields: { lat: expect.any(Number) }, lastModified: expect.any(Number) });

    const scanned = await db.query!({ geo: { around }, filter: tree }, { allowFullScan: true });
    expect(scanned.rows.map((row) => row.docId)).toEqual(expected(berlin, 8000, (i) => i % 5 === 0));
    expect(scanned.rows[0].distance).toBeGreaterThan(0);

    await expect(db.query!({ geo: { fields: { lat: "other.lat", lng: "lng" }, around } })).rejects.toThrow("not covered");
    await expect(db.query!({ sortBy: [{ special: "distance" }] })).rejects.toThrow("geo clause");
    await expect(db.query!({ geo: { within: north }, sortBy: [{ special: "distance" }] })).rejects.toThrow("around");
  }, 60000);

  it("works with words, vectors, drafts and across databases", async () => {
    const db = await openSeeded("sites", 0, 200);
    await db.setFulltextSetup!({ enabled: true, include: ["kind"], vectors: ["look"] });
    const around = { ...berlin, radius: 8000 };
    const first = (i: number) => i < 200;
    expect(await ids(db, { geo: { around }, text: { query: "tree" }, sortBy: [{ special: "distance" }] })).toEqual(
      expected(berlin, 8000, (i) => first(i) && i % 5 === 0),
    );
    const [far, close] = [expected(berlin, Infinity, first).slice(-1)[0], expected(berlin, 8000, first)[3]];
    for (const docId of [far, close]) {
      await db.changeDoc(await db.getDocument(docId), (d) => {
        d.getData().look = [1, 2, 3];
      });
    }
    const near = { field: "look", vector: [1, 2, 3], limit: 1 };
    const alike = await db.query!({ geo: { around }, near });
    expect(alike.rows.map((row) => row.docId)).toEqual([close]);
    expect([alike.rows[0].nearness, alike.rows[0].distance]).toEqual([expect.closeTo(1, 1), expect.any(Number)]);

    const draft = await tenant.createDraft!({ label: "Moved" });
    const inDraft = await draft.openDB("sites");
    await inDraft.changeDoc(await inDraft.getDocument(far), (d) => {
      Object.assign(d.getData(), berlin);
    });
    expect(await ids(inDraft, { geo: { around } })).toEqual([far, ...expected(berlin, 8000, first)]);
    expect(await ids(db, { geo: { around } })).toEqual(expected(berlin, 8000, first));

    const more = await openSeeded("more", 200);
    const sources = [{ db, origin: "sites" }, { db: more, origin: "more" }];
    const page = await queryAcross(sources, { geo: { around }, limit: 15 });
    expect(page.rows.map((row) => row.docId)).toEqual(expected(berlin, 8000).slice(0, 15));
    expect(page.total).toBe(expected(berlin, 8000).length);
    expect(page.rows[0].distance).toBeGreaterThan(0);
    const rest = await queryAcross(sources, { geo: { around }, limit: 100, after: page.nextCursor });
    expect(rest.rows.map((row) => row.docId)).toEqual(expected(berlin, 8000).slice(15));
  }, 60000);
});
