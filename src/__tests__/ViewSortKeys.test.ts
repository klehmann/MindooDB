/**
 * The keys of view rows (viewSortKeys.ts) order exactly like the view tree's
 * comparator, so a view kept in SQLite sorts like the view in memory.
 */
import { CategorizationStyle } from "../core/indexing/virtualviews/types";
import { DESCENDING_CATEGORY_KEY, ViewEntrySortKey } from "../core/indexing/virtualviews/ViewEntrySortKey";
import { ViewEntrySortKeyComparator } from "../core/indexing/virtualviews/ViewEntrySortKeyComparator";
import {
  viewCategoryKey,
  viewDocumentSortKey,
  viewKeyComponent,
  viewKeyPrefixSuccessor,
} from "../core/indexing/virtualviews/viewSortKeys";

const sign = (n: number) => (n < 0 ? -1 : n > 0 ? 1 : 0);
const binary = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

let state = 42;
const random = () => {
  state = (state * 1103515245 + 12345) & 0x7fffffff;
  return state / 0x7fffffff;
};
const pick = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)];

const STRINGS = ["Alter", "Älter", "alter", "Ampel", "Arzt", "Ärzte", "Masse", "Maße", "Müller", "Mueller", "zeta", "Zeta", "a", "ab", "abc", "", "10", "9", "Ölung", "éclair", "eclair"];
const VALUES: unknown[] = [
  ...STRINGS,
  null,
  undefined,
  0,
  -0.5,
  1,
  2,
  10,
  -1000,
  1e9,
  new Date(Date.UTC(2024, 0, 1)),
  new Date(Date.UTC(2023, 5, 15)),
  true,
];

describe("view sort keys", () => {
  it("order single values like compareValues, ascending and descending", () => {
    for (const descending of [false, true]) {
      const comparator = new ViewEntrySortKeyComparator(CategorizationStyle.CATEGORY_THEN_DOCUMENT, false, [descending]);
      for (let i = 0; i < 3000; i++) {
        const a = pick(VALUES);
        const b = pick(VALUES);
        const expected = sign(
          comparator.compare(ViewEntrySortKey.createSortKey(false, [a], "o", "d"), ViewEntrySortKey.createSortKey(false, [b], "o", "d")),
        );
        const ka = viewKeyComponent(a, descending, "root")!;
        const kb = viewKeyComponent(b, descending, "root")!;
        expect({ a, b, descending, order: binary(ka, kb) }).toEqual({ a, b, descending, order: expected });
      }
    }
  });

  it("order document rows like the comparator: several columns, mixed directions, then origin and id", () => {
    const directions = [false, true, false];
    const comparator = new ViewEntrySortKeyComparator(CategorizationStyle.CATEGORY_THEN_DOCUMENT, false, directions);
    const row = () => ({
      values: [pick(VALUES), pick(VALUES), pick(VALUES)],
      origin: pick(["a", "b", "B"]),
      docId: pick(["d1", "d2", "D1", "d10", "d_1"]),
    });
    for (let i = 0; i < 5000; i++) {
      const r1 = row();
      const r2 = row();
      const expected = sign(
        comparator.compare(
          ViewEntrySortKey.createSortKey(false, r1.values, r1.origin, r1.docId),
          ViewEntrySortKey.createSortKey(false, r2.values, r2.origin, r2.docId),
        ),
      );
      const k1 = viewDocumentSortKey(r1.values, directions, r1.origin, r1.docId, "root")!;
      const k2 = viewDocumentSortKey(r2.values, directions, r2.origin, r2.docId, "root")!;
      expect({ r1, r2, order: binary(k1, k2) }).toEqual({ r1, r2, order: expected });
    }
  });

  it("order categories like the comparator and keep subtrees together", () => {
    for (const descending of [false, true]) {
      const comparator = new ViewEntrySortKeyComparator(CategorizationStyle.CATEGORY_THEN_DOCUMENT, descending, []);
      for (let i = 0; i < 3000; i++) {
        const a = pick(VALUES);
        const b = pick(VALUES);
        let expected = sign(
          // A category's sort key carries its column's direction.
          comparator.compare(
            ViewEntrySortKey.createSortKey(true, [a], "o", descending ? DESCENDING_CATEGORY_KEY : ""),
            ViewEntrySortKey.createSortKey(true, [b], "o", descending ? DESCENDING_CATEGORY_KEY : ""),
          ),
        );
        const ka = viewCategoryKey([a], [descending], "root")!;
        const kb = viewCategoryKey([b], [descending], "root")!;
        // Equal category values are one category in the tree (the comparator
        // then breaks the tie by the categories' generated ids).
        if (ka === kb) expected = 0;
        expect({ a, b, descending, order: binary(ka, kb) }).toEqual({ a, b, descending, order: expected });
      }
    }
    // Every row below "ab" sorts after "ab" and before the successor of its prefix,
    // and the successor sorts before the next category.
    const prefix = viewCategoryKey(["ab"], [false], "root")!;
    const below = [
      viewCategoryKey(["ab", "zzz"], [false, true], "root")!,
      viewCategoryKey(["ab", null], [false, false], "root")!,
      viewCategoryKey(["ab", 5], [false, true], "root")!,
    ];
    const next = viewCategoryKey(["abc"], [false], "root")!;
    for (const key of below) {
      expect(key > prefix).toBe(true);
      expect(key < viewKeyPrefixSuccessor(prefix)).toBe(true);
    }
    expect(viewKeyPrefixSuccessor(prefix) < next).toBe(true);
  });

  it("has no key for NaN", () => {
    expect(viewKeyComponent(Number.NaN, false, "root")).toBeNull();
    expect(viewDocumentSortKey([1, Number.NaN], [false, false], "o", "d", "root")).toBeNull();
  });
});
