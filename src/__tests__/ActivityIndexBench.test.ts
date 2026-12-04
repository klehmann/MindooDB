/**
 * Throughput of the activity index (opt-in: ACTIVITY_BENCH=<entries>).
 * Simulates a day of writing: 40 Word documents with 40 chunks each, edited
 * by 5 people, one store entry per flush.
 */
import { DatabaseSync } from "node:sqlite";

import { ActivityIndex, SqliteActivityTable, createSummaryRuleClassifier, type ActivitySource } from "../core/activity";
import type { StoreEntryMetadata } from "../core/types";
import { createNodeSqliteExecutor } from "../node/appendonlystores/sqlite/NodeSqliteStore";

const total = Number(process.env.ACTIVITY_BENCH ?? 0);
const maybe = total > 0 ? it : it.skip;

describe("ActivityIndex throughput", () => {
  maybe(`indexes ${total} entries`, async () => {
    const entries: StoreEntryMetadata[] = [];
    const fields = new Map<string, Record<string, unknown>>();
    const t0 = Date.now() - 12 * 3600 * 1000;
    const last = new Map<string, string>();
    for (let d = 0; d < 40; d++) {
      fields.set(`doc${d}`, { type: "word", title: `Dokument ${d}` });
      for (let c = 0; c < 40; c++) fields.set(`doc${d}-c${c}`, { type: "wordChunk", parentId: `doc${d}` });
    }
    for (let i = 0; i < total; i++) {
      const doc = (i * 7) % 40;
      const chunk = `doc${doc}-c${(i * 13) % 40}`;
      const prev = last.get(chunk);
      const id = `e${i}`;
      last.set(chunk, id);
      entries.push({
        id, docId: chunk, entryType: prev ? "doc_change" : "doc_create", contentHash: id,
        dependencyIds: prev ? [prev] : [], createdAt: t0 + i * 400, receiptOrder: i + 1,
        createdByPublicKey: `actor${doc % 5}`, decryptionKeyId: "default",
        signature: new Uint8Array(), encryptedSize: 1,
      } as StoreEntryMetadata);
    }
    const source: ActivitySource = {
      scan: async (cursor, limit) => {
        const start = cursor ? cursor.receiptOrder : 0;
        const page = entries.slice(start, start + limit);
        const lastEntry = page[page.length - 1];
        return { entries: page, nextCursor: lastEntry ? { receiptOrder: lastEntry.receiptOrder!, id: lastEntry.id } : cursor, hasMore: start + limit < entries.length };
      },
      hasKey: async () => true,
    };
    const readFields = async (ids: readonly string[]) => new Map(ids.filter((id) => fields.has(id)).map((id) => [id, fields.get(id)!]));
    const table = new SqliteActivityTable(createNodeSqliteExecutor(new DatabaseSync(":memory:")));
    const index = new ActivityIndex({
      feedKey: "t/db", source, table,
      classifier: createSummaryRuleClassifier({ subjects: [{ id: "word", match: { type: "word" }, fields: ["title"] }], parts: [{ match: { type: "wordChunk" }, subject: "parentId" }] }, readFields),
    });
    const start = performance.now();
    const result = await index.update();
    const ms = performance.now() - start;
    const page = await index.query({ limit: 50 });
    // eslint-disable-next-line no-console
    console.info(`ActivityIndex: ${result.added} entries → ${page.events.length}+ events in ${ms.toFixed(0)} ms (${((ms / total) * 1000).toFixed(1)} µs/entry)`);
    expect(result.added).toBe(total);
  }, 600000);
});
