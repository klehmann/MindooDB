/**
 * Bulk passes (the summary build) can materialize documents in worker
 * threads (BaseMindooTenant.setMaterializationPool): the summary must come
 * out exactly as when every document is loaded in this thread.
 */
import { encodeVector } from "../core/indexing/fulltext/VectorIndex";
import * as path from "path";
import { buildSync } from "esbuild";

import { MindooValue } from "../core/values";
import type { MindooDB, MindooDoc } from "../core/types";
import type { DocumentSummaryStore } from "../core/indexing/summary/DocumentSummaryStore";
import { extractSummaryFields } from "../core/indexing/summary/extractSummaryFields";
import { InlineMaterializationPool, splitTasks, type MaterializationPool } from "../core/materialize/pool";
import { NodeMaterializationPool } from "../node/materialize/NodeMaterializationPool";
import { WorkerMaterializationPool, type MaterializeWorkerLike } from "../core/materialize/workerPool";
import { Worker } from "worker_threads";
import { createWitnessingTenant } from "./_helpers/witnessingTenant";

/** Counts document loads in this thread (cache misses) during `work`. */
async function countLoads(db: MindooDB, work: () => Promise<void>): Promise<number> {
  const internal = db as unknown as { loadDocumentInternal: (...args: unknown[]) => Promise<unknown> };
  const original = internal.loadDocumentInternal;
  let loads = 0;
  internal.loadDocumentInternal = async function (this: unknown, ...args: unknown[]) {
    loads++;
    return original.apply(this, args);
  };
  try {
    await work();
  } finally {
    internal.loadDocumentInternal = original;
  }
  return loads;
}

function clearDocumentCache(db: MindooDB): void {
  (db as unknown as { docCache: { clear(): void } }).docCache.clear();
}

/** A worker script, bundled from source (dependencies stay in node_modules). */
function bundleWorker(entry = path.join(__dirname, "..", "node", "materialize", "materializeWorker.ts")): string {
  const outfile = path.join(__dirname, "..", "..", ".tmp", "materialize-worker", path.basename(entry).replace(/\.ts$/, ".js"));
  buildSync({
    entryPoints: [entry],
    bundle: true,
    platform: "node",
    format: "cjs",
    packages: "external",
    outfile,
    logLevel: "silent",
  });
  return outfile;
}

async function seed(db: MindooDB, count: number): Promise<string[]> {
  const docs = await db.createDocuments(
    Array.from({ length: count }, (_, n) => ({
      initialValues: {
        subject: MindooValue.atomic(`Subject ${n}`),
        folder: n % 3 === 0 ? "Inbox" : "Archive",
        n,
        when: new Date(Date.UTC(2026, 0, 1 + n)),
        tags: ["a", `t${n % 4}`],
        nested: { owner: `owner ${n % 5}`, level: n % 2 },
        body: "x".repeat(n % 7 === 0 ? 5000 : 20),
      },
    })),
  );
  // Several changes on some documents, one deleted.
  for (const doc of docs.slice(0, 6)) {
    for (const step of [1, 2]) {
      const current = await db.getDocument(doc.getId());
      await db.changeDoc(current, (d: MindooDoc) => {
        d.getData().n = (d.getData().n as number) * 100 + step;
        d.getData().folder = step === 2 ? "Projects" : "Inbox";
      });
    }
  }
  await db.deleteDocument(docs[7].getId());
  return docs.map((doc) => doc.getId());
}

describe("materialization pool", () => {
  async function runWith(pool: MaterializationPool | null, name: string) {
    const ctx = await createWitnessingTenant(`test-tenant-${name}`);
    const db = await ctx.tenant.openDB(name, { autoIndexing: false } as never);
    const ids = await seed(db, 60);
    // The summary only exists now: every document has to be loaded (or materialized in the pool).
    const summary = db.getSummaryStore!({ include: ["nested.owner"] }) as DocumentSummaryStore;
    clearDocumentCache(db);
    ctx.tenant.setMaterializationPool!(pool);
    const loads = await countLoads(db, () => summary.update());
    ctx.tenant.setMaterializationPool!(null);
    // What loading each document here gives.
    const expected = new Map<string, unknown>();
    for (const id of ids) {
      const doc = await db.getDocument(id).catch(() => null);
      if (doc && !doc.isDeleted()) {
        expected.set(id, { fields: extractSummaryFields(doc.getData(), summary.getConfig()), lastModified: doc.getLastModified() });
      }
    }
    return { summary, loads, expected, ids };
  }

  function expectSameSummary(summary: DocumentSummaryStore, expected: Map<string, unknown>, ids: string[]) {
    expect(summary.getSize()).toBe(expected.size);
    for (const id of ids) {
      const entry = summary.getEntry(id);
      const want = expected.get(id) as { fields: unknown; lastModified: number } | undefined;
      if (!want) {
        expect(entry).toBeUndefined();
        continue;
      }
      expect(entry?.fields).toEqual(want.fields);
      expect(entry?.lastModified).toBe(want.lastModified);
    }
  }

  it("builds the same summary without loading documents in this thread (inline pool)", async () => {
    const { summary, loads, expected, ids } = await runWith(new InlineMaterializationPool(globalThis.crypto.subtle), "pool-inline");
    expectSameSummary(summary, expected, ids);
    // Only what the pool hands back (setup document, small windows) is loaded here.
    expect(loads).toBeLessThan(10);
  }, 60000);

  it("builds the same summary as the main thread", async () => {
    const { summary, loads, expected, ids } = await runWith(null, "pool-none");
    expectSameSummary(summary, expected, ids);
    expect(loads).toBeGreaterThan(50);
  }, 60000);

  it("builds the same summary in worker threads", async () => {
    const pool = new NodeMaterializationPool({ size: 3, workerScript: bundleWorker() });
    try {
      const { summary, loads, expected, ids } = await runWith(pool, "pool-workers");
      expectSameSummary(summary, expected, ids);
      expect(loads).toBeLessThan(10);
    } finally {
      await pool.close();
    }
  }, 60000);

  it("builds the same summary with the Web Worker pool", async () => {
    const script = bundleWorker(path.join(__dirname, "_helpers", "webWorkerShim.ts"));
    const pool = new WorkerMaterializationPool({
      size: 2,
      createWorker: (): MaterializeWorkerLike => {
        const worker = new Worker(script);
        return {
          postMessage: (message) => worker.postMessage(message),
          addEventListener: (type: string, listener: (event: { data: unknown }) => void) =>
            type === "message" ? worker.on("message", (data) => listener({ data })) : worker.on("error", listener),
          terminate: () => void worker.terminate(),
        } as MaterializeWorkerLike;
      },
    });
    try {
      const { summary, loads, expected, ids } = await runWith(pool, "pool-web-workers");
      expectSameSummary(summary, expected, ids);
      expect(loads).toBeLessThan(10);
    } finally {
      await pool.close();
    }
  }, 60000);

  it("loads a document in this thread when the pool cannot do it", async () => {
    const failing: MaterializationPool = {
      size: 1,
      run: async (tasks) => tasks.map((task) => ({ docId: task.docId, ok: false as const, reason: "test" })),
      close: async () => {},
    };
    const { summary, loads, expected, ids } = await runWith(failing, "pool-failing");
    expectSameSummary(summary, expected, ids);
    expect(loads).toBeGreaterThan(50);
  }, 60000);

  it("builds the same full-text index in worker threads", async () => {
    const run = async (pool: MaterializationPool | null, name: string) => {
      const ctx = await createWitnessingTenant(`test-tenant-${name}`);
      const db = await ctx.tenant.openDB(name, { autoIndexing: false } as never);
      await seed(db, 60);
      const [withAttachment] = await db.createDocuments([{ initialValues: { subject: "attachment holder", meaning: encodeVector([1, 2, 3]) } }]);
      await db.changeDoc(await db.getDocument(withAttachment.getId()), async (d: MindooDoc) => {
        const ref = await d.addAttachment(new TextEncoder().encode("pdf bytes"), "scan.pdf", "application/pdf");
        d.setAttachmentExtractedText(ref.attachmentId, { text: "zebra invoice from the scanner" });
      });
      const index = db.getFullTextIndex!({ enabled: true, vectors: ["meaning"] });
      clearDocumentCache(db);
      ctx.tenant.setMaterializationPool!(pool);
      const loads = await countLoads(db, () => index.update());
      ctx.tenant.setMaterializationPool!(null);
      const hits = async (q: string) => (await index.searchHits(q, { limit: 1000 })).map((h) => h.docId).sort();
      const near = (await index.nearest({ field: "meaning", vector: [2, 4, 6] })).map((h) => Math.round(h.nearness * 100));
      return { loads, near, subject: await hits("Subject"), owner: await hits("owner"), zebra: await hits("zebra"), body: await hits("xxxxxxxxxxxxxxxxxxxx") };
    };
    const plain = await run(null, "fts-none");
    const pooled = await run(new InlineMaterializationPool(globalThis.crypto.subtle), "fts-inline");
    expect(plain.loads).toBeGreaterThan(50);
    expect(pooled.loads).toBeLessThan(10);
    expect(pooled.subject.length).toBeGreaterThan(50);
    expect(pooled.zebra).toHaveLength(1);
    expect([plain.near, pooled.near]).toEqual([[100], [100]]);
    // Same documents per term (ids differ between the two databases: compare counts).
    expect([pooled.subject.length, pooled.owner.length, pooled.zebra.length, pooled.body.length]).toEqual([
      plain.subject.length,
      plain.owner.length,
      plain.zebra.length,
      plain.body.length,
    ]);
  }, 60000);

  it("splits tasks into slices of similar size", () => {
    const task = (docId: string, size: number) => ({
      docId,
      entries: [{ meta: {} as never, data: new Uint8Array(size), requireMetadataSignature: false }],
      keys: {},
    });
    const tasks = [task("a", 1000), task("b", 1000), task("c", 1000), task("d", 1000)];
    const slices = splitTasks(tasks, 2);
    expect(slices.map((slice) => slice.map((t) => t.docId))).toEqual([["a", "b"], ["c", "d"]]);
    expect(splitTasks(tasks, 8).flat()).toHaveLength(4);
  });
});
