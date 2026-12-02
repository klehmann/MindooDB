/**
 * The summary buffer extracts locally written documents while they are in
 * memory, so its next update does not load them again (a bulk import writes
 * far more documents than the document cache holds).
 */
import type { MindooDB, MindooDoc } from "../core/types";
import type { DocumentSummaryStore } from "../core/indexing/summary/DocumentSummaryStore";
import { createWitnessingTenant } from "./_helpers/witnessingTenant";

/** Counts document loads from the store (cache misses) during `work`. */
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

describe("summary entries prepared on local writes", () => {
  async function openDb(name: string): Promise<{ db: MindooDB; summary: DocumentSummaryStore }> {
    const ctx = await createWitnessingTenant(`test-tenant-${name}`);
    const db = await ctx.tenant.openDB(name, { autoIndexing: false } as never);
    const summary = db.getSummaryStore!({ autoInclude: false, include: ["name", "n"] }) as DocumentSummaryStore;
    await summary.update();
    return { db, summary };
  }

  it("takes created and changed documents without loading them", async () => {
    const { db, summary } = await openDb("prepared-basic");
    const created = await db.createDocuments(
      Array.from({ length: 5 }, (_, n) => ({ initialValues: { name: `doc ${n}`, n, other: "x" } })),
    );
    const single = await db.createDocument();
    await db.changeDoc(single, (d: MindooDoc) => {
      d.getData().name = "changed";
      d.getData().n = 99;
    });
    // Evict everything: without prepared entries the update would load all six.
    clearDocumentCache(db);

    const loads = await countLoads(db, () => summary.update());
    expect(loads).toBe(0);
    expect(summary.getSize()).toBe(6);
    expect(summary.getEntry(created[3].getId())?.fields).toEqual({ name: "doc 3", n: 3 });
    expect(summary.getEntry(single.getId())?.fields).toEqual({ name: "changed", n: 99 });
  }, 30000);

  it("uses the latest write of a document", async () => {
    const { db, summary } = await openDb("prepared-latest");
    const [doc] = await db.createDocuments([{ initialValues: { name: "first", n: 1 } }]);
    for (const n of [2, 3]) {
      const current = await db.getDocument(doc.getId());
      await db.changeDoc(current, (d: MindooDoc) => {
        d.getData().n = n;
      });
    }
    clearDocumentCache(db);
    const loads = await countLoads(db, () => summary.update());
    expect(loads).toBe(0);
    expect(summary.getEntry(doc.getId())?.fields).toEqual({ name: "first", n: 3 });
  }, 30000);

  it("removes deleted documents and re-extracts after a configuration change", async () => {
    const { db, summary } = await openDb("prepared-config");
    const docs = await db.createDocuments([
      { initialValues: { name: "keep", n: 1, other: "a" } },
      { initialValues: { name: "gone", n: 2, other: "b" } },
    ]);
    await db.deleteDocument(docs[1].getId());
    // Prepared with include [name, n]; the run then works with [other].
    summary.setConfig({ autoInclude: false, include: ["other"] });
    await summary.update();
    expect(summary.getSize()).toBe(1);
    expect(summary.getEntry(docs[0].getId())?.fields).toEqual({ other: "a" });
    expect(summary.getEntry(docs[1].getId())).toBeUndefined();
  }, 30000);

  it("loads documents written before the summary existed as before", async () => {
    const ctx = await createWitnessingTenant("test-tenant-prepared-late");
    const db = await ctx.tenant.openDB("prepared-late", { autoIndexing: false } as never);
    await db.createDocuments([{ initialValues: { name: "early", n: 1 } }]);
    clearDocumentCache(db);
    const summary = db.getSummaryStore!({ autoInclude: false, include: ["name", "n"] });
    const loads = await countLoads(db, () => summary.update());
    expect(loads).toBe(1);
    expect(summary.getSize()).toBe(1);
  }, 30000);
});
