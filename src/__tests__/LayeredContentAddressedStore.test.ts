/**
 * The store of a draft (docs/drafts.md): reads see the base and the
 * overlay, writes go to the overlay only, and a cursor scan pages through
 * both layers without losing or repeating entries, also when entries
 * arrive in either layer between two pages.
 */
import { InMemoryContentAddressedStore } from "../core/appendonlystores/InMemoryContentAddressedStore";
import { LayeredContentAddressedStore } from "../core/appendonlystores/LayeredContentAddressedStore";
import { StoreKind, type StoreScanCursor } from "../core/appendonlystores/types";
import type { StoreEntry } from "../core/types";

let counter = 0;
function entry(docId: string, deps: string[] = [], type: StoreEntry["entryType"] = "doc_change"): StoreEntry {
  const id = `e${String(++counter).padStart(4, "0")}`;
  return {
    entryType: type,
    id,
    contentHash: `h-${id}`,
    docId,
    dependencyIds: deps,
    createdAt: 1000 + counter,
    createdByPublicKey: "pk",
    decryptionKeyId: "default",
    signature: new Uint8Array([1]),
    originalSize: 1,
    encryptedSize: 3,
    encryptedData: new Uint8Array([counter & 255, 1, 2]),
  } as StoreEntry;
}

async function scanAll(store: LayeredContentAddressedStore, cursor: StoreScanCursor | null, limit: number) {
  const ids: string[] = [];
  for (;;) {
    const page = await store.scanEntriesSince(cursor, limit);
    for (const e of page.entries) ids.push(e.id);
    cursor = page.nextCursor;
    if (!page.hasMore) return { ids, cursor };
  }
}

describe("LayeredContentAddressedStore", () => {
  it("resolves a chain across the layers whose first entry names \"\" as its predecessor", async () => {
    const base = new InMemoryContentAddressedStore("db", StoreKind.attachments);
    const overlay = new InMemoryContentAddressedStore("draft.x.db", StoreKind.attachments);
    const first = entry("a", [""], "attachment_chunk");
    const second = entry("a", [first.id], "attachment_chunk");
    await base.putEntries([first]);
    await overlay.putEntries([second]);
    const layered = new LayeredContentAddressedStore(base, overlay);
    expect(await layered.resolveDependencies(second.id)).toEqual([first.id, second.id]);
  });

  it("reads both layers and writes only the overlay", async () => {
    const base = new InMemoryContentAddressedStore("db", StoreKind.docs);
    const overlay = new InMemoryContentAddressedStore("draft.x.db", StoreKind.docs);
    const written: string[] = [];
    const layered = new LayeredContentAddressedStore(base, overlay, "draft/x", (entries) => written.push(...entries.map((e) => e.id)));
    const a1 = entry("a", [], "doc_create");
    await base.putEntries([a1]);
    const a2 = entry("a", [a1.id]);
    const b1 = entry("b", [], "doc_create");
    await layered.putEntries([a2, b1, a1]);
    expect(written).toEqual([a2.id, b1.id]);
    expect((await base.getAllIds()).sort()).toEqual([a1.id]);
    expect((await overlay.getAllIds()).sort()).toEqual([a2.id, b1.id].sort());
    expect((await layered.getEntries([b1.id, a1.id, a2.id])).map((e) => e.id)).toEqual([b1.id, a1.id, a2.id]);
    expect((await layered.hasEntries([a1.id, "nope", b1.id]))).toEqual([a1.id, b1.id]);
    expect((await layered.findNewEntriesForDoc([], "a")).map((e) => e.id).sort()).toEqual([a1.id, a2.id].sort());
    expect(await layered.resolveDependencies(a2.id)).toEqual([a1.id, a2.id]);
    const plan = await layered.planDocumentMaterialization("a");
    expect(plan.entryIdsToApply).toEqual([a1.id, a2.id]);
    const batch = await layered.planDocumentMaterializationBatch(["b", "a"]);
    expect(batch.plans.map((p) => p.docId)).toEqual(["b", "a"]);
    expect(layered.getCacheIdentity()).toBe("db/draft/x");
    // Purges touch the overlay only.
    await layered.purgeDocHistory("a");
    expect(await base.getAllIds()).toEqual([a1.id]);
    expect(await overlay.getAllIds()).toEqual([b1.id]);
  });

  it("pages through both layers without losing or repeating entries", async () => {
    for (const limit of [1, 2, 3, 7, 1000]) {
      const base = new InMemoryContentAddressedStore("db", StoreKind.docs);
      const overlay = new InMemoryContentAddressedStore("draft.y.db", StoreKind.docs);
      const layered = new LayeredContentAddressedStore(base, overlay, "draft/y");
      const all: string[] = [];
      for (let i = 0; i < 5; i++) {
        const e = entry(`b${i}`, [], "doc_create");
        await base.putEntries([e]);
        all.push(e.id);
      }
      for (let i = 0; i < 4; i++) {
        const e = entry(`o${i}`, [], "doc_create");
        await layered.putEntries([e]);
        all.push(e.id);
      }
      const first = await scanAll(layered, null, limit);
      expect(first.ids.sort()).toEqual([...all].sort());
      // New entries in both layers come in the next scan, and only they.
      const later = [entry("b9", [], "doc_create"), entry("o9", [], "doc_create")];
      await base.putEntries([later[0]]);
      await layered.putEntries([later[1]]);
      const next = await scanAll(layered, first.cursor, limit);
      expect(next.ids.sort()).toEqual(later.map((e) => e.id).sort());
      expect((await scanAll(layered, next.cursor, limit)).ids).toEqual([]);
      // A plain base cursor (before the draft existed) reads the overlay from the start.
      const plain = (await base.scanEntriesSince!(null, 3)).nextCursor!;
      const fromPlain = await scanAll(layered, { receiptOrder: plain.receiptOrder, id: plain.id }, limit);
      expect(fromPlain.ids.length).toBe(all.length + later.length - 3);
    }
  });
});
