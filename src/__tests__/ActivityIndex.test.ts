/**
 * Activity feed (src/core/activity): store entries → sessions per subject,
 * author and verb, from the app's point of view. Every case runs against the
 * in-memory and the SQLite table, which must behave the same.
 */

import { DatabaseSync } from "node:sqlite";

import {
  ActivityIndex,
  MemoryActivityTable,
  SqliteActivityTable,
  createSummaryRuleClassifier,
  type ActivityRules,
  type ActivitySource,
  type ActivityCursor,
  type ActivityTable,
} from "../core/activity";
import type { StoreEntryMetadata, StoreEntryType } from "../core/types";
import type { StoreScanCursor } from "../core/appendonlystores/types";
import { createNodeSqliteExecutor } from "../node/appendonlystores/sqlite/NodeSqliteStore";

const MIN = 60 * 1000;
const T0 = Date.UTC(2026, 11, 4, 9, 0, 0);
const ANNA = "-----BEGIN PUBLIC KEY-----anna";
const BERND = "-----BEGIN PUBLIC KEY-----bernd";

/** A store as the index sees it: entries in receipt order, plus keys and summary fields. */
class FakeSource implements ActivitySource {
  entries: StoreEntryMetadata[] = [];
  keys = new Set(["default"]);
  epochValue = "e1";
  fields = new Map<string, Record<string, unknown>>();
  private order = 0;

  add(input: {
    id: string;
    docId: string;
    type?: StoreEntryType;
    at: number;
    by?: string;
    deps?: string[];
    key?: string;
    receivedAt?: number;
  }): StoreEntryMetadata {
    const meta = {
      id: input.id,
      docId: input.docId,
      entryType: input.type ?? "doc_change",
      contentHash: input.id,
      dependencyIds: input.deps ?? [],
      createdAt: input.at,
      receiptOrder: ++this.order,
      createdByPublicKey: input.by ?? ANNA,
      decryptionKeyId: input.key ?? "default",
      signature: new Uint8Array(),
      encryptedSize: 1,
      ...(input.receivedAt !== undefined ? { receivedAt: input.receivedAt } : {}),
    } as StoreEntryMetadata;
    this.entries.push(meta);
    return meta;
  }

  /** The witness stamps an entry: it is found again after the cursor. */
  witness(id: string, receivedAt: number): void {
    const index = this.entries.findIndex((entry) => entry.id === id);
    const [entry] = this.entries.splice(index, 1);
    this.entries.push({ ...entry, receivedAt, receiptOrder: ++this.order });
  }

  async scan(cursor: StoreScanCursor | null, limit: number) {
    const after = this.entries.filter(
      (entry) => !cursor || entry.receiptOrder! > cursor.receiptOrder,
    );
    const page = after.slice(0, limit);
    const last = page[page.length - 1];
    return {
      entries: page,
      nextCursor: last ? { receiptOrder: last.receiptOrder!, id: last.id } : cursor,
      hasMore: after.length > limit,
    };
  }

  async epoch() {
    return this.epochValue;
  }

  async hasKey(keyId: string) {
    return this.keys.has(keyId);
  }

  readFields = async (docIds: readonly string[]) => {
    const result = new Map<string, Record<string, unknown>>();
    for (const id of docIds) {
      const fields = this.fields.get(id);
      if (fields) result.set(id, fields);
    }
    return result;
  };
}

const RULES: ActivityRules = {
  subjects: [
    { id: "word", match: { type: "word" }, fields: ["title"], report: ["create", "edit", "delete", "comment"] },
    {
      id: "deal",
      match: { type: "deal" },
      fields: ["title", "stage", "amount"],
      events: [
        { id: "won", when: { field: "stage", to: "won" }, highlight: true },
        { id: "lost", when: { field: "stage", to: "lost" } },
      ],
    },
  ],
  parts: [
    { match: { type: "wordChunk" }, subject: "parentId" },
    { match: { type: "wordComment" }, subject: "parentId", as: "comment" },
  ],
};

const tableKinds: Array<[string, () => ActivityTable]> = [
  ["memory", () => new MemoryActivityTable()],
  ["sqlite", () => new SqliteActivityTable(createNodeSqliteExecutor(new DatabaseSync(":memory:")))],
];

describe.each(tableKinds)("ActivityIndex (%s table)", (_name, makeTable) => {
  let source: FakeSource;
  let table: ActivityTable;
  let now: number;

  function index(rules: ActivityRules = RULES, feedKey = "t1/crm"): ActivityIndex {
    return new ActivityIndex({
      feedKey,
      source,
      table,
      classifier: createSummaryRuleClassifier(rules, source.readFields),
      pageSize: 3,
      now: () => now,
    });
  }

  function wordDoc(docId = "doc1", title = "Konzept X"): void {
    source.fields.set(docId, { type: "word", title });
    for (const chunk of ["c1", "c2", "c3"]) {
      source.fields.set(`${docId}-${chunk}`, { type: "wordChunk", parentId: docId });
    }
  }

  beforeEach(() => {
    source = new FakeSource();
    table = makeTable();
    now = T0 + 24 * 60 * MIN;
  });

  it("folds chunk edits of one sitting into one event of the Word document", async () => {
    wordDoc();
    source.add({ id: "e1", docId: "doc1-c1", at: T0 });
    source.add({ id: "e2", docId: "doc1-c1", at: T0 + 2 * MIN, deps: ["e1"] });
    source.add({ id: "e3", docId: "doc1-c2", at: T0 + 5 * MIN });
    source.add({ id: "e4", docId: "doc1-c1", at: T0 + 19 * MIN, deps: ["e2"] });

    const feed = index();
    const result = await feed.update();
    expect(result).toMatchObject({ scanned: 4, added: 4 });

    const { events } = await feed.query();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      subjectDocId: "doc1",
      kind: "word",
      verb: "edit",
      actorKey: ANNA,
      firstTime: T0,
      lastTime: T0 + 19 * MIN,
      entryCount: 4,
      trusted: false,
      fields: { title: "Konzept X" },
    });
    const c1 = events[0].docs.find((doc) => doc.docId === "doc1-c1")!;
    expect(c1).toEqual({ docId: "doc1-c1", before: [], after: ["e4"], entryCount: 3 });
    expect(events[0].docs.map((doc) => doc.docId).sort()).toEqual(["doc1-c1", "doc1-c2"]);
  });

  it("starts a new event after the session gap and for another author", async () => {
    wordDoc();
    source.add({ id: "e1", docId: "doc1-c1", at: T0 });
    source.add({ id: "e2", docId: "doc1-c1", at: T0 + 40 * MIN, deps: ["e1"] });
    source.add({ id: "e3", docId: "doc1-c2", at: T0 + 41 * MIN, by: BERND });
    const feed = index();
    await feed.update();

    const { events } = await feed.query();
    expect(events.map((event) => [event.actorKey, event.entryCount])).toEqual([
      [BERND, 1],
      [ANNA, 1],
      [ANNA, 1],
    ]);
    // The later sitting starts from the state the earlier one left.
    const later = events.find((event) => event.firstTime === T0 + 40 * MIN)!;
    expect(later.docs[0]).toMatchObject({ before: ["e1"], after: ["e2"] });
  });

  it("keeps creating and the first edits as one 'create' event", async () => {
    wordDoc();
    source.add({ id: "e1", docId: "doc1", type: "doc_create", at: T0 });
    source.add({ id: "e2", docId: "doc1-c1", type: "doc_create", at: T0 + MIN });
    source.add({ id: "e3", docId: "doc1-c1", at: T0 + 3 * MIN, deps: ["e2"] });
    await index().update();
    const { events } = await index().query();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ verb: "create", entryCount: 3 });
  });

  it("follows parts of parts, uses the part's verb and reports only listed verbs", async () => {
    wordDoc();
    source.fields.set("note1", { type: "wordComment", parentId: "doc1-c2" });
    // Not reported for "word": a part verb nobody listed.
    source.fields.set("x1", { type: "wordComment", parentId: "doc1" });
    source.add({ id: "e1", docId: "note1", type: "doc_create", at: T0 });
    await index().update();
    const { events } = await index().query();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ subjectDocId: "doc1", verb: "comment" });

    const noComments = index({ ...RULES, subjects: [{ ...RULES.subjects![0], report: ["edit"] }] }, "t1/other");
    await noComments.update();
    expect((await noComments.query()).events).toHaveLength(0);
  });

  it("keeps the fields of changed parts, so a line can name the nodes", async () => {
    source.fields.set("map1", { form: "veganode", nodeparentid: "", subject: "Projekt X" });
    source.fields.set("n1", { form: "veganode", nodeparentid: "map1", noderootid: "map1", subject: "Budget" });
    source.fields.set("n2", { form: "veganode", nodeparentid: "n1", noderootid: "map1", subject: "Termine" });
    source.add({ id: "e1", docId: "n1", at: T0 });
    source.add({ id: "e2", docId: "n2", at: T0 + MIN });
    const rules: ActivityRules = {
      subjects: [{ id: "map", match: { form: "veganode", nodeparentid: ["", null] }, fields: ["subject"] }],
      parts: [{ match: { form: "veganode" }, subject: "noderootid", fields: ["subject"] }],
    };
    const feed = index(rules);
    await feed.update();
    const [event] = (await feed.query()).events;
    expect(event).toMatchObject({ subjectDocId: "map1", fields: { subject: "Projekt X" } });
    expect(event.docs.map((doc) => [doc.docId, doc.fields])).toEqual([
      ["n1", { subject: "Budget" }],
      ["n2", { subject: "Termine" }],
    ]);
    // A node renamed later carries its new name; a deleted one keeps its old one.
    source.fields.set("n1", { ...source.fields.get("n1"), subject: "Budget 2027" });
    source.fields.delete("n2");
    source.add({ id: "e3", docId: "n1", at: T0 + 2 * MIN, deps: ["e1"] });
    source.add({ id: "e4", docId: "n2", type: "doc_delete", at: T0 + 3 * MIN, deps: ["e2"] });
    await feed.update();
    const [later] = (await feed.query()).events;
    expect(later.docs.map((doc) => [doc.docId, doc.fields])).toEqual([
      ["n1", { subject: "Budget 2027" }],
      ["n2", { subject: "Termine" }],
    ]);
  });

  it("leaves out what the reader cannot decrypt, technical documents and documents without a rule", async () => {
    wordDoc();
    source.fields.set("set1", { type: "settings" });
    source.add({ id: "e1", docId: "doc1-c1", at: T0, key: "secret-key" });
    source.add({ id: "e2", docId: "dbsetup", at: T0 });
    source.add({ id: "e3", docId: "$sealed:doc9", at: T0 });
    source.add({ id: "e4", docId: "set1", at: T0 });
    source.add({ id: "e5", docId: "doc1-c1", type: "doc_snapshot", at: T0 });
    const feed = index();
    expect(await feed.update()).toMatchObject({ scanned: 5, added: 0 });
    expect((await feed.query()).events).toEqual([]);
  });

  it("marks an event trusted once every entry is witnessed, without counting entries twice", async () => {
    wordDoc();
    source.add({ id: "e1", docId: "doc1-c1", at: T0 });
    source.add({ id: "e2", docId: "doc1-c1", at: T0 + MIN, deps: ["e1"] });
    const feed = index();
    await feed.update();
    expect((await feed.query()).events[0]).toMatchObject({ trusted: false, untrusted: 2 });

    source.witness("e1", T0 + 10);
    await feed.update();
    expect((await feed.query()).events[0]).toMatchObject({ trusted: false, untrusted: 1, entryCount: 2 });

    source.witness("e2", T0 + MIN + 10);
    await feed.update();
    expect((await feed.query()).events[0]).toMatchObject({ trusted: true, untrusted: 0, entryCount: 2 });
  });

  it("reports a deal that was won as a highlighted event of its own", async () => {
    source.fields.set("deal1", { type: "deal", title: "Müller GmbH", stage: "offer", amount: 12000 });
    source.add({ id: "e1", docId: "deal1", type: "doc_create", at: T0 });
    const feed = index();
    await feed.update();

    source.fields.set("deal1", { type: "deal", title: "Müller GmbH", stage: "won", amount: 12000 });
    source.add({ id: "e2", docId: "deal1", at: T0 + 60 * MIN, deps: ["e1"], by: BERND });
    await feed.update();

    const { events } = await feed.query();
    const won = events.find((event) => event.verb === "won")!;
    expect(won).toMatchObject({
      subjectDocId: "deal1",
      actorKey: BERND,
      highlight: true,
      fields: { title: "Müller GmbH", stage: "won", amount: 12000 },
    });
    expect(events.filter((event) => event.verb === "lost")).toHaveLength(0);
    // The ordinary edit is there as well.
    expect(events.map((event) => event.verb).sort()).toEqual(["create", "edit", "won"]);
  });

  it("names a deleted document by its last known title", async () => {
    wordDoc();
    source.add({ id: "e1", docId: "doc1", type: "doc_create", at: T0 });
    const feed = index();
    await feed.update();
    source.fields.delete("doc1");
    source.add({ id: "e2", docId: "doc1", type: "doc_delete", at: T0 + 60 * MIN, deps: ["e1"] });
    await feed.update();
    const deleted = (await feed.query()).events.find((event) => event.verb === "delete")!;
    expect(deleted).toMatchObject({ subjectDocId: "doc1", fields: { title: "Konzept X" } });
  });

  it("skips entries older than the initial window and pruned events", async () => {
    wordDoc();
    source.add({ id: "old", docId: "doc1-c1", at: T0 - 40 * 24 * 60 * MIN });
    source.add({ id: "e1", docId: "doc1-c1", at: T0 });
    source.add({ id: "e2", docId: "doc1-c2", at: T0 + 120 * MIN });
    const feed = index();
    await feed.update();
    expect((await feed.query()).events).toHaveLength(2);

    expect(await feed.prune(T0 + 60 * MIN)).toBe(1);
    // A rescan (new store epoch) must not bring the pruned entry back.
    source.epochValue = "e2";
    await feed.update();
    const { events } = await feed.query();
    expect(events.map((event) => event.firstTime)).toEqual([T0 + 120 * MIN]);
  });

  it("rescans after a store epoch change without counting entries twice", async () => {
    wordDoc();
    source.add({ id: "e1", docId: "doc1-c1", at: T0 });
    source.add({ id: "e2", docId: "doc1-c1", at: T0 + MIN, deps: ["e1"] });
    const feed = index();
    await feed.update();
    source.epochValue = "e2";
    await feed.update();
    expect((await feed.query()).events[0].entryCount).toBe(2);
  });

  it("pages feeds of several databases newest first", async () => {
    wordDoc();
    for (let i = 0; i < 5; i++) {
      source.fields.set(`d${i}`, { type: "word", title: `Doc ${i}` });
      source.add({ id: `e${i}`, docId: `d${i}`, type: "doc_create", at: T0 + i * MIN });
    }
    await index(RULES, "t1/a").update();
    await index(RULES, "t2/b").update();

    const seen: string[] = [];
    let after: ActivityCursor | null = null;
    for (;;) {
      const page = await table.query({ feedKeys: ["t1/a", "t2/b"], after, limit: 3 });
      seen.push(...page.events.map((event) => `${event.feedKey}:${event.subjectDocId}`));
      if (!page.nextCursor) break;
      after = page.nextCursor;
    }
    expect(seen).toEqual([
      "t2/b:d4", "t1/a:d4", "t2/b:d3", "t1/a:d3", "t2/b:d2",
      "t1/a:d2", "t2/b:d1", "t1/a:d1", "t2/b:d0", "t1/a:d0",
    ]);
    const anna = await table.query({ feedKeys: ["t1/a"], excludeActorKeys: [ANNA] });
    expect(anna.events).toEqual([]);
  });

  it("classifies again when the rules change", async () => {
    wordDoc();
    source.fields.set("set1", { type: "settings" });
    source.add({ id: "e1", docId: "set1", at: T0 });
    await index().update();
    expect((await index().query()).events).toHaveLength(0);

    source.add({ id: "e2", docId: "set1", at: T0 + 60 * MIN, deps: ["e1"] });
    const withSettings = index({ ...RULES, subjects: [...RULES.subjects!, { id: "settings", match: { type: "settings" } }] });
    await withSettings.update();
    expect((await withSettings.query()).events.map((event) => event.kind)).toEqual(["settings"]);
  });
});

describe("MemoryActivityTable snapshots", () => {
  it("exports and imports one feed", async () => {
    const source = new FakeSource();
    source.fields.set("doc1", { type: "word", title: "Konzept X" });
    source.add({ id: "e1", docId: "doc1", type: "doc_create", at: T0 });
    const table = new MemoryActivityTable();
    const feed = new ActivityIndex({ feedKey: "t/a", source, table, classifier: createSummaryRuleClassifier(RULES, source.readFields), now: () => T0 + MIN });
    await feed.update();
    const copy = new MemoryActivityTable();
    copy.importFeed("t/a", table.exportFeed("t/a")!);
    expect(await copy.query({})).toEqual(await table.query({}));
    expect(await copy.readState("t/a")).toEqual(await table.readState("t/a"));
    expect(copy.exportFeed("unknown")).toBeNull();
  });
});
