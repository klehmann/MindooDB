/**
 * Activity feed against a real database: store scan, KeyBag visibility,
 * summary-based rules, and the revisions of an event leading back to the
 * states before and after it (what "Mehr" in Haven opens).
 */

import {
  ActivityIndex,
  MemoryActivityTable,
  activityRuleFields,
  createMindooDBActivitySource,
  createSummaryFieldReader,
  createSummaryRuleClassifier,
  summaryPrepare,
  type ActivityRules,
} from "../core/activity";
import type { MindooDB } from "../core/types";
import { createCopyTestTenant, type CopyTestTenant } from "./_helpers/copyTestHarness";

const RULES: ActivityRules = {
  subjects: [{ id: "word", match: { type: "word" }, fields: ["title"] }],
  parts: [{ match: { type: "wordChunk" }, subject: "parentId" }],
};

describe("ActivityIndex on a MindooDB", () => {
  let env: CopyTestTenant;
  let db: MindooDB;

  beforeAll(async () => {
    env = await createCopyTestTenant("activity-tenant", ["board-only"]);
    db = await env.openDB("crm");
  }, 30000);

  afterAll(async () => {
    await env.dispose();
  });

  it("reports chunk edits as edits of the Word document and leads back to the paragraph text", async () => {
    expect(activityRuleFields(RULES).sort()).toEqual(["parentId", "title", "type"]);
    const index = new ActivityIndex({
      feedKey: "activity-tenant/crm",
      source: createMindooDBActivitySource(db),
      table: new MemoryActivityTable(),
      classifier: createSummaryRuleClassifier(RULES, createSummaryFieldReader(db), { prepare: summaryPrepare(db) }),
    });

    const word = await db.createDocument({ initialValues: { type: "word", title: "Angebot Müller" } } as never);
    const chunk = await db.createDocument({
      initialValues: { type: "wordChunk", parentId: word.getId(), text: "Absatz eins" },
    } as never);
    await db.changeDoc(chunk, (d) => {
      d.getData().text = "Absatz eins, überarbeitet";
    });
    // A setting nobody reports.
    await db.createDocument({ initialValues: { type: "settings", theme: "dark" } } as never);

    const result = await index.update();
    expect(result.added).toBe(3);
    const { events } = await index.query();
    expect(events).toHaveLength(1);
    const [event] = events;
    expect(event).toMatchObject({
      subjectDocId: word.getId(),
      kind: "word",
      verb: "create",
      actorKey: env.signingPublicKey,
      entryCount: 3,
      fields: { title: "Angebot Müller" },
    });

    // The chunk's states around the event: none before (created in it), the edited text after.
    const chunkDoc = event.docs.find((doc) => doc.docId === chunk.getId())!;
    expect(chunkDoc.before).toEqual([]);
    const after = await db.materializeDocumentAtHeads(chunk.getId(), chunkDoc.after);
    expect(after?.doc.getData().text).toBe("Absatz eins, überarbeitet");

    // A later sitting starts where this one ended.
    const later = new ActivityIndex({
      feedKey: "activity-tenant/crm",
      source: createMindooDBActivitySource(db),
      table: (index as unknown as { table: MemoryActivityTable }).table,
      classifier: createSummaryRuleClassifier(RULES, createSummaryFieldReader(db), { prepare: summaryPrepare(db) }),
      sessionGapMs: 0,
      now: () => Date.now(),
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const current = await db.getDocument(chunk.getId());
    await db.changeDoc(current, (d) => {
      d.getData().text = "Absatz eins, final";
    });
    await later.update();
    const edit = (await later.query({ verbs: ["edit"] })).events[0];
    const editDoc = edit.docs[0];
    expect(editDoc.before).toEqual(chunkDoc.after);
    const before = await db.materializeDocumentAtHeads(chunk.getId(), editDoc.before);
    const afterEdit = await db.materializeDocumentAtHeads(chunk.getId(), editDoc.after);
    expect(before?.doc.getData().text).toBe("Absatz eins, überarbeitet");
    expect(afterEdit?.doc.getData().text).toBe("Absatz eins, final");
  });

  it("leaves out documents encrypted with a key the reader does not hold", async () => {
    const other = await env.openDB("board");
    const index = new ActivityIndex({
      feedKey: "activity-tenant/board",
      source: {
        ...createMindooDBActivitySource(other),
        hasKey: async (keyId) => keyId !== "board-only",
      },
      table: new MemoryActivityTable(),
      classifier: createSummaryRuleClassifier(RULES, createSummaryFieldReader(other), { prepare: summaryPrepare(other) }),
    });
    await other.createDocument({ initialValues: { type: "word", title: "Vorstand" }, decryptionKeyId: "board-only" } as never);
    await other.createDocument({ initialValues: { type: "word", title: "Alle" } } as never);
    await index.update();
    const { events } = await index.query();
    expect(events.map((event) => event.fields?.title)).toEqual(["Alle"]);
  });
});
