import type { MindooDB } from "../core/types";
import { createViewLanguage } from "../core/expressions";
import { MindooQueryError, type MindooQuery, type MindooQueryRow } from "../core/query/types";
import { createWitnessingTenant } from "./_helpers/witnessingTenant";

const v = createViewLanguage<Record<string, unknown>>();

/** Keyset paging (`after` / `nextCursor`) of `db.query()`. */
describe("MindooQuery keyset paging", () => {
  let db: MindooDB;

  beforeAll(async () => {
    const ctx = await createWitnessingTenant("test-tenant-keyset");
    db = await ctx.tenant.openDB("keyset-db");
    // Few distinct priorities, so most rows tie and the docId tie-breaker decides.
    await db.createDocuments(
      Array.from({ length: 95 }, (_, i) => ({
        id: `t_${String((i * 37) % 95).padStart(3, "0")}`,
        initialValues: { type: i % 5 === 0 ? "note" : "task", priority: i % 4, title: `Task ${i}` },
      })),
    );
  }, 60000);

  async function allPages(query: MindooQuery, limit: number): Promise<MindooQueryRow[]> {
    const rows: MindooQueryRow[] = [];
    let after: string | undefined;
    for (let guard = 0; guard < 1000; guard++) {
      const page = await db.query!({ ...query, limit, after });
      rows.push(...page.rows);
      expect(page.rows.length).toBeLessThanOrEqual(limit);
      if (!page.nextCursor) return rows;
      after = page.nextCursor;
    }
    throw new Error("paging did not end");
  }

  it("pages through the same rows as one unpaged query, ties included", async () => {
    const query: MindooQuery = {
      filter: v.eq(v.field("type"), "task"),
      sortBy: [{ field: "priority", direction: "descending" }],
    };
    const full = await db.query!(query);
    expect(full.nextCursor).toBeUndefined();
    for (const limit of [1, 7, 25, 76, 200]) {
      const paged = await allPages(query, limit);
      expect(paged.map((r) => r.docId)).toEqual(full.rows.map((r) => r.docId));
    }
  });

  it("orders a paged query without sortBy by document id", async () => {
    const all = await allPages({}, 10);
    const ids = all.map((r) => r.docId);
    expect(ids.length).toBe(95);
    expect(ids).toEqual([...ids].sort((a, b) => a.localeCompare(b)));
  });

  it("keeps total at the number of all matches and applies offset after the cursor", async () => {
    const query: MindooQuery = { sortBy: [{ field: "title" }] };
    const first = await db.query!({ ...query, limit: 10 });
    const full = await db.query!(query);
    const next = await db.query!({ ...query, limit: 5, offset: 3, after: first.nextCursor });
    expect(next.total).toBe(95);
    expect(next.rows.map((r) => r.docId)).toEqual(full.rows.slice(13, 18).map((r) => r.docId));
  });

  it("does not repeat rows when documents are added in front of the cursor", async () => {
    const query: MindooQuery = { sortBy: [{ field: "title" }], filter: v.eq(v.field("type"), "note") };
    const first = await db.query!({ ...query, limit: 5 });
    await db.createDocuments([{ id: "t_new", initialValues: { type: "note", priority: 0, title: "AAA first" } }]);
    const second = await db.query!({ ...query, limit: 100, after: first.nextCursor });
    const seen = new Set(first.rows.map((r) => r.docId));
    expect(second.rows.some((r) => seen.has(r.docId))).toBe(false);
    expect(second.rows.some((r) => r.docId === "t_new")).toBe(false);
    expect(first.rows.length + second.rows.length).toBe(19);
  });

  it("rejects a cursor of another sort order or a malformed one", async () => {
    const first = await db.query!({ sortBy: [{ field: "title" }], limit: 5 });
    await expect(db.query!({ sortBy: [{ field: "priority" }], limit: 5, after: first.nextCursor })).rejects.toThrow(
      MindooQueryError,
    );
    await expect(db.query!({ limit: 5, after: "garbage" })).rejects.toThrow(MindooQueryError);
  });

  it("also pages full-scan queries", async () => {
    const query: MindooQuery = { sortBy: [{ field: "priority" }, { field: "title", direction: "descending" }] };
    const full = await db.query!(query, { allowFullScan: true });
    const rows: string[] = [];
    let after: string | undefined;
    do {
      const page = await db.query!({ ...query, limit: 30, after }, { allowFullScan: true });
      rows.push(...page.rows.map((r) => r.docId));
      after = page.nextCursor;
    } while (after);
    expect(rows).toEqual(full.rows.map((r) => r.docId));
  });
});
