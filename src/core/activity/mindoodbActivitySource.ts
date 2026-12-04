import type { MindooDB } from "../types";
import type { ActivitySource } from "./ActivityIndex";
import type { ActivityFieldReader } from "./summaryRuleClassifier";

/**
 * The store of `db` as an {@link ActivitySource}: metadata scan in receipt
 * order, and the tenant's KeyBag for what the reader may see.
 */
export function createMindooDBActivitySource(db: MindooDB): ActivitySource {
  const store = db.getStore();
  const tenant = db.getTenant();
  if (typeof store.scanEntriesSince !== "function") {
    throw new Error(`The store of database "${store.getId()}" cannot scan its entries.`);
  }
  return {
    scan: (cursor, limit) => store.scanEntriesSince!(cursor, limit),
    epoch: async () => (store.getStoreHead ? (await store.getStoreHead()).epoch : null),
    hasKey: async (keyId) => (tenant.hasDecryptionKey ? tenant.hasDecryptionKey(keyId) : keyId === "default"),
  };
}

/**
 * Reads summary fields of `db` for rule classifiers: from the summary buffer
 * (no document is loaded). The summary must include the fields the rules use
 * (see `activityRuleFields`).
 */
export function createSummaryFieldReader(db: MindooDB): ActivityFieldReader {
  return async (docIds) => {
    const summary = db.getSummaryStore?.();
    const result = new Map<string, Record<string, unknown>>();
    if (!summary) return result;
    for (const [docId, entry] of await summary.getEntries(docIds)) result.set(docId, entry.fields);
    return result;
  };
}

/** Brings the summary of `db` up to date before an activity run classifies documents. */
export function summaryPrepare(db: MindooDB): () => Promise<void> {
  return async () => {
    await db.getSummaryStore?.().update();
  };
}
