/** Taking uploads from the request stream (src/cloudflare/uploadStream.ts), without a Worker. */
import {
  BINARY_PUT_ENTRIES_FORMAT,
  decodeBinaryEntryMessage,
  encodeBinaryEntryMessage,
} from "../core/appendonlystores/network/binaryEntryFraming";
import { ByteBudget, ByteReader, peekUploadDbId, storeUploadInBatches } from "../cloudflare/uploadStream";

const header = { format: BINARY_PUT_ENTRIES_FORMAT, dbId: "photos" };
const entries = (count: number, bytes: number) =>
  Array.from({ length: count }, (_, i) => ({ meta: { id: `e${i}` }, payload: new Uint8Array(bytes).fill(i) }));

/** The bytes in pieces of `size`, so that prefixes and payloads are cut anywhere. */
function stream(bytes: Uint8Array, size: number): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream({
    pull(controller) {
      if (offset >= bytes.byteLength) return controller.close();
      controller.enqueue(bytes.slice(offset, offset + size));
      offset += size;
    },
  });
}

describe("uploads from the request stream", () => {
  test.each([1, 7, 1000, 1_000_000])("the same entries arrive in batches (pieces of %i bytes)", async (size) => {
    const sent = entries(10, 500);
    const batches: string[][] = [];
    const reader = new ByteReader(stream(encodeBinaryEntryMessage({ header, entries: sent }), size), null);
    await storeUploadInBatches(reader, new ByteBudget(100_000), 1200, async (message) => {
      const decoded = decodeBinaryEntryMessage(message);
      expect(decoded.header).toEqual(header);
      for (const entry of decoded.entries) {
        expect(entry.payload).toEqual(sent[Number(String(entry.meta.id).slice(1))].payload);
      }
      batches.push(decoded.entries.map((entry) => String(entry.meta.id)));
      return true;
    });
    expect(batches.flat()).toEqual(sent.map((entry) => entry.meta.id));
    expect(batches.length).toBe(4);
  });

  test("a message without entries is stored once", async () => {
    const store = jest.fn(async () => true);
    const reader = new ByteReader(stream(encodeBinaryEntryMessage({ header, entries: [] }), 9), null);
    await storeUploadInBatches(reader, new ByteBudget(1000), 1000, store);
    expect(store).toHaveBeenCalledTimes(1);
  });

  test("stops at the first refused batch", async () => {
    const store = jest.fn(async () => false);
    const reader = new ByteReader(stream(encodeBinaryEntryMessage({ header, entries: entries(10, 500) }), 64), null);
    await storeUploadInBatches(reader, new ByteBudget(100_000), 600, store);
    expect(store).toHaveBeenCalledTimes(1);
  });

  test("truncated and oversized bodies are refused, and free the budget", async () => {
    const budget = new ByteBudget(10_000);
    const message = encodeBinaryEntryMessage({ header, entries: entries(4, 500) });
    const run = (bytes: Uint8Array, limit: number | null) =>
      storeUploadInBatches(new ByteReader(stream(bytes, 64), limit), budget, 5000, async () => true);
    await expect(run(message.subarray(0, message.length - 10), null)).rejects.toMatchObject({ status: 400 });
    await expect(run(message, 1000)).rejects.toMatchObject({ status: 413 });
    // A length that is only claimed.
    const claimed = message.slice();
    new DataView(claimed.buffer).setUint32(4 + JSON.stringify(header).length, 0xfffffff0, false);
    await expect(run(claimed, 1_000_000)).rejects.toMatchObject({ status: 413 });
    expect(budget.tryReserve(10_000)).toBe(true);
  });

  test("many uploads share a small budget without blocking each other", async () => {
    const budget = new ByteBudget(3000);
    let stored = 0;
    const upload = () =>
      storeUploadInBatches(
        new ByteReader(stream(encodeBinaryEntryMessage({ header, entries: entries(8, 1000) }), 333), null),
        budget,
        10_000,
        async (message) => {
          await new Promise((resolve) => setTimeout(resolve, 1));
          stored += decodeBinaryEntryMessage(message).entries.length;
          return true;
        },
      );
    await Promise.all(Array.from({ length: 20 }, upload));
    expect(stored).toBe(160);
    expect(budget.tryReserve(3000)).toBe(true);
  });

  test("an entry larger than the budget is stored on its own", async () => {
    const store = jest.fn(async () => true);
    const reader = new ByteReader(stream(encodeBinaryEntryMessage({ header, entries: entries(2, 5000) }), 999), null);
    await storeUploadInBatches(reader, new ByteBudget(1000), 100_000, store);
    expect(store).toHaveBeenCalledTimes(2);
  });

  test.each([1, 10, 5000])("the database is read from the header, the body stays complete (pieces of %i bytes)", async (size) => {
    const message = encodeBinaryEntryMessage({ header, entries: entries(3, 700) });
    const peeked = await peekUploadDbId(stream(message, size), message.length);
    expect(peeked.dbId).toBe("photos");
    expect(new Uint8Array(await new Response(peeked.body).arrayBuffer())).toEqual(message);
  });

  test("a body that is no message names no database", async () => {
    expect(await peekUploadDbId(stream(new Uint8Array(100).fill(255), 10), 100)).toEqual({ dbId: undefined, body: null });
  });
});
