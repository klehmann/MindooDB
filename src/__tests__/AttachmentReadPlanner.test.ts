import { planAttachmentReadByWalkingMetadata } from "../core/appendonlystores/AttachmentReadPlanner";
import type { ContentAddressedStore } from "../core/appendonlystores/types";

/** Chunks as `[id, size, id of the one before]`, the way their author declared them. */
function storeOf(chunks: Array<[string, number, string?]>) {
  const byId = new Map(
    chunks.map(([id, originalSize, before]) => [
      id,
      { id, entryType: "attachment_chunk", originalSize, dependencyIds: before ? [before] : [] },
    ]),
  );
  let reads = 0;
  const store = {
    getEntryMetadata: async (id: string) => {
      if (++reads > 100) throw new Error("reads on and on");
      return byId.get(id) ?? null;
    },
  } as unknown as ContentAddressedStore;
  return store;
}

describe("planAttachmentReadByWalkingMetadata", () => {
  it("plans the chunks of a range", async () => {
    const store = storeOf([["a", 10], ["b", 10, "a"], ["c", 5, "b"]]);
    const plan = await planAttachmentReadByWalkingMetadata(store, "c", 25, { startByte: 12, endByteExclusive: 22 });
    expect(plan.chunkPlans.map((c) => c.id)).toEqual(["b", "c"]);
    expect(plan.offsetInFirstChunk).toBe(2);
  });

  it("refuses a chunk that names itself as the one before", async () => {
    const store = storeOf([["a", 1, "a"]]);
    await expect(planAttachmentReadByWalkingMetadata(store, "a", 2 ** 52, { startByte: 0 })).rejects.toThrow(/leads back to chunk a/);
  });

  it("refuses chunks that go round in a circle", async () => {
    const store = storeOf([["a", 1, "c"], ["b", 1, "a"], ["c", 1, "b"]]);
    await expect(planAttachmentReadByWalkingMetadata(store, "c", 2 ** 52, { startByte: 0 })).rejects.toThrow(/leads back to chunk c/);
  });
});
