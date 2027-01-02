/**
 * Stage 0 of the "one million documents" work: the helpers and store paths
 * that must not load or spread everything at once.
 */
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import * as path from "path";
import { maxOf, minOf, pushAll } from "../core/utils/largeArrays";
import { selectTopK } from "../core/query/topK";
import { createIdBloomSummary, bloomMightContainId } from "../core/appendonlystores/bloom";
import { SqliteContentAddressedStore } from "../core/appendonlystores/sqlite/SqliteContentAddressedStore";
import { createMemorySqliteBackend } from "../core/appendonlystores/sqlite/SqliteDriver";
import { openNodeSqliteStore } from "../node/appendonlystores/sqlite/NodeSqliteStore";
import { computeBatchMaterializationPlan } from "../core/appendonlystores/MaterializationPlanner";
import { StoreKind, type ContentAddressedStore } from "../core/appendonlystores/types";
import type { StoreEntry } from "../core/types";

const quietLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  createChild: () => quietLogger,
} as never;

/** Deterministic pseudo-random numbers (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function entry(
  docId: string,
  id: string,
  entryType: StoreEntry["entryType"],
  createdAt: number,
  dependencyIds: string[] = [],
): StoreEntry {
  const encryptedData = new Uint8Array([1, 2, 3]);
  return {
    entryType,
    id,
    contentHash: `hash-${id}`,
    docId,
    dependencyIds,
    createdAt,
    createdByPublicKey: "pk",
    decryptionKeyId: "default",
    signature: new Uint8Array([9]),
    originalSize: 3,
    encryptedSize: 3,
    encryptedData,
  };
}

/** `docs` documents, each a create plus `changes` changes, created at increasing times. */
function corpus(docs: number, changes: number): StoreEntry[] {
  const entries: StoreEntry[] = [];
  let t = 1_700_000_000_000;
  for (let d = 0; d < docs; d++) {
    const docId = `doc-${String(d).padStart(6, "0")}`;
    let prev = `${docId}_d_0_create`;
    entries.push(entry(docId, prev, "doc_create", t++));
    for (let c = 0; c < changes; c++) {
      const id = `${docId}_d_${c}_change`;
      entries.push(entry(docId, id, "doc_change", t++, [prev]));
      prev = id;
    }
  }
  return entries;
}

describe("largeArrays helpers", () => {
  // Above every engine's argument limit: Math.max(...values) throws here.
  const values = Array.from({ length: 300_000 }, (_, i) => (i * 7919) % 300_007);

  test("maxOf/minOf match Math.max/Math.min without spreading", () => {
    expect(() => Math.max(...values)).toThrow(RangeError);
    let max = -Infinity;
    let min = Infinity;
    for (const v of values) {
      max = Math.max(max, v);
      min = Math.min(min, v);
    }
    expect(maxOf(values, (v) => v)).toBe(max);
    expect(minOf(values, (v) => v)).toBe(min);
  });

  test("empty input returns the fallback", () => {
    expect(maxOf([], (v: number) => v, 0)).toBe(0);
    expect(minOf([], (v: number) => v)).toBe(Infinity);
  });

  test("pushAll appends large arrays", () => {
    const target = [1];
    pushAll(target, values);
    expect(target.length).toBe(values.length + 1);
    expect(target[target.length - 1]).toBe(values[values.length - 1]);
  });
});

describe("selectTopK", () => {
  test("equals a stable full sort, ties included", () => {
    const next = rng(42);
    // Few distinct keys, so most comparisons tie and stability matters.
    const items = Array.from({ length: 5_000 }, (_, i) => ({ key: Math.floor(next() * 20), i }));
    const compare = (a: { key: number }, b: { key: number }) => a.key - b.key;
    const sorted = items.slice().sort(compare);
    for (const k of [0, 1, 7, 50, 999, 4_999, 5_000, 6_000]) {
      expect(selectTopK(items, k, compare)).toEqual(sorted.slice(0, k));
    }
  });

  test("descending comparator", () => {
    const next = rng(7);
    const items = Array.from({ length: 2_000 }, () => next());
    const compare = (a: number, b: number) => b - a;
    expect(selectTopK(items, 25, compare)).toEqual(items.slice().sort(compare).slice(0, 25));
  });
});

describe("SQLite store without full loads", () => {
  const entries = corpus(300, 3); // 1,200 entries
  const dirs: string[] = [];

  async function stores(): Promise<Array<[string, ContentAddressedStore]>> {
    const dir = mkdtempSync(path.join(tmpdir(), "mindoodb-stage0-"));
    dirs.push(dir);
    const memory = new SqliteContentAddressedStore("mem", StoreKind.docs, createMemorySqliteBackend());
    const node = openNodeSqliteStore(dir, "node", StoreKind.docs, quietLogger).store;
    for (const store of [memory, node]) {
      await store.putEntries(entries);
    }
    return [["memory backend", memory], ["node:sqlite backend", node]];
  }

  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  test("paged bloom summary equals the one built from all ids", async () => {
    for (const [, store] of await stores()) {
      const paged = await store.getIdBloomSummary!();
      const full = createIdBloomSummary(await store.getAllIds());
      expect(paged).toEqual(full);
      for (const e of entries.slice(0, 50)) {
        expect(bloomMightContainId(paged, e.id)).toBe(true);
      }
    }
  });

  test("a bloom summary is decoded once for all ids that are checked against it", () => {
    const present = entries.map((e) => e.id);
    const summary = createIdBloomSummary(present);
    const decode = jest.spyOn(globalThis, "atob");
    try {
      expect(present.every((id) => bloomMightContainId(summary, id))).toBe(true);
      expect(present.filter((id) => bloomMightContainId(summary, `other-${id}`)).length).toBeLessThan(present.length / 10);
      expect(decode).toHaveBeenCalledTimes(1);

      // Another filter in the same object is read anew.
      Object.assign(summary, createIdBloomSummary(["only-this"]));
      expect(bloomMightContainId(summary, "only-this")).toBe(true);
      expect(present.every((id) => bloomMightContainId(summary, id))).toBe(false);
      expect(decode).toHaveBeenCalledTimes(2);
    } finally {
      decode.mockRestore();
    }
  });

  test("batch plan reads only the requested documents and matches the full-scan plan", async () => {
    for (const [name, store] of await stores()) {
      const all = await store.findNewEntries([]);
      const docIds = ["doc-000003", "doc-000150", "doc-000299", "doc-000150", "missing-doc"];
      const expected = computeBatchMaterializationPlan(all, docIds);
      const actual = await store.planDocumentMaterializationBatch!(docIds);
      expect({ name, plans: actual.plans }).toEqual({ name, plans: expected.plans });
    }
  });

  test("findEntries by type and creation window matches a filtered full scan", async () => {
    const from = entries[100].createdAt;
    const until = entries[900].createdAt;
    for (const [, store] of await stores()) {
      const all = await store.findNewEntries([]);
      for (const [type, f, u] of [
        ["doc_create", null, null],
        ["doc_change", from, until],
        ["doc_delete", null, null],
      ] as const) {
        const expected = all
          .filter((m) => m.entryType === type && (f === null || m.createdAt >= f) && (u === null || m.createdAt < u))
          .map((m) => m.id)
          .sort();
        const actual = (await store.findEntries(type, f, u)).map((m) => m.id).sort();
        expect(actual).toEqual(expected);
      }
    }
  });
});
