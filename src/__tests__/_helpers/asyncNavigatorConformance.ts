/**
 * Conformance checks for view navigators: every check runs the same
 * operations on the navigator under test and on the synchronous tree cursor
 * over the same data (the oracle, today's in-memory behaviour), and compares
 * the entries they reach as data. The navigator over a view in SQLite (B6)
 * plugs into the same checks as the in-memory one.
 */
import {
  ColumnSorting,
  TotalMode,
  VirtualView,
  VirtualViewColumn,
  VirtualViewDataChange,
  VirtualViewNavigator,
  WithCategories,
  WithDocuments,
  type ViewEntry,
} from "../../core/indexing/virtualviews";
import { VirtualViewTreeCursor } from "../../core/indexing/virtualviews/VirtualViewTreeCursor";

/** What the checks compare of an entry. */
export function snapshotViewEntry(entry: ViewEntry) {
  return {
    kind: entry.isCategory() ? "category" : "document",
    origin: entry.origin,
    // Category ids are generated (tree: a counter, SQL: a hash of the path).
    docId: entry.isCategory() ? "(category)" : entry.docId,
    level: entry.getLevel(),
    position: entry.getPositionStr(),
    parentPosition: entry.getParentPositionStr(),
    categoryPath: entry.getCategoryPath(),
    categoryValue: entry.isCategory() ? entry.getCategoryValue() : null,
    columnValues: entry.getColumnValues(),
    totals: entry.isCategory() ? entry.getTotalValues() : {},
    childCount: entry.getChildCount(),
    childCategoryCount: entry.getChildCategoryCount(),
    childDocumentCount: entry.getChildDocumentCount(),
    descendantCount: entry.getDescendantCount(),
    descendantCategoryCount: entry.getDescendantCategoryCount(),
    descendantDocumentCount: entry.getDescendantDocumentCount(),
    siblingCount: entry.getSiblingCount(),
    siblingIndex: entry.getSiblingIndex(),
  };
}
type ViewEntrySnapshot = ReturnType<typeof snapshotViewEntry>;

export interface ConformanceDoc {
  docId: string;
  values: Record<string, unknown>;
}

export interface NavigatorOptions {
  withCategories: boolean;
  withDocuments: boolean;
}

/** Builds the navigator under test for `docs` (same columns as {@link conformanceColumns}). */
/** What the checks use of a navigator (VirtualViewNavigator, SqlViewNavigator). */
export type NavigatorUnderTest = Pick<
  VirtualViewNavigator,
  | "getCurrentEntry"
  | "gotoFirst"
  | "gotoLast"
  | "gotoNext"
  | "gotoPrev"
  | "gotoNextSibling"
  | "gotoPrevSibling"
  | "gotoParent"
  | "gotoFirstChild"
  | "gotoLastChild"
  | "gotoNextSelected"
  | "gotoPrevSelected"
  | "gotoPos"
  | "getPos"
  | "findCategoryEntryByParts"
  | "readEntries"
  | "childEntries"
  | "getSortedDocIdsScoped"
  | "select"
  | "collapse"
  | "expandAll"
  | "expandToLevel"
>;

export type AsyncNavigatorFactory = (docs: ConformanceDoc[], options: NavigatorOptions) => Promise<NavigatorUnderTest>;

export const CONFORMANCE_ORIGIN = "conformance";

/** Two category levels (the first one multi-valued), a descending sort column, a total. */
export function conformanceColumns(): VirtualViewColumn[] {
  return [
    VirtualViewColumn.category("folder", { sorting: ColumnSorting.ASCENDING }),
    VirtualViewColumn.category("year", { sorting: ColumnSorting.DESCENDING }),
    VirtualViewColumn.sorted("subject", ColumnSorting.ASCENDING),
    VirtualViewColumn.total("amount", TotalMode.SUM),
  ];
}

/** Deterministic pseudo-random documents, with umlauts, ties, empty values and multi-folder documents. */
export function conformanceDocs(count: number, seed = 1): ConformanceDoc[] {
  let state = seed;
  const random = () => {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    return state / 0x7fffffff;
  };
  const folders = ["Inbox", "Archiv", "Ärger", "Zebra", "alpha", ""];
  const subjects = ["Alter", "Älter", "Ampel", "Arzt", "Ärzte", "Masse", "Maße", "Müller", "Mueller", "zeta", ""];
  return Array.from({ length: count }, (_, i) => {
    const folder =
      random() < 0.15
        ? [folders[Math.floor(random() * folders.length)], folders[Math.floor(random() * folders.length)]]
        : folders[Math.floor(random() * folders.length)];
    return {
      docId: `d${String(i).padStart(4, "0")}`,
      values: {
        folder,
        year: 2020 + Math.floor(random() * 5),
        subject: `${subjects[Math.floor(random() * subjects.length)]} ${Math.floor(random() * 3)}`.trim(),
        amount: Math.round(random() * 1000) / 10,
      },
    };
  });
}

/** The view over `docs`, in memory. */
export function buildConformanceView(docs: ConformanceDoc[]): VirtualView {
  const view = new VirtualView(conformanceColumns());
  const change = new VirtualViewDataChange(CONFORMANCE_ORIGIN);
  for (const doc of docs) change.addEntry(doc.docId, doc.values);
  view.applyChanges(change);
  return view;
}

/** The oracle: the synchronous tree cursor over `docs`. */
export function buildOracle(docs: ConformanceDoc[], options: NavigatorOptions): VirtualViewTreeCursor {
  const view = buildConformanceView(docs);
  return new VirtualViewTreeCursor(
    view,
    view.getRoot(),
    options.withCategories ? WithCategories.YES : WithCategories.NO,
    options.withDocuments ? WithDocuments.YES : WithDocuments.NO,
  );
}

type Step = { name: string; sync: (nav: VirtualViewTreeCursor) => boolean; run: (nav: NavigatorUnderTest) => Promise<boolean> };

const STEPS: Step[] = [
  { name: "next", sync: (n) => n.gotoNext(), run: (n) => n.gotoNext() },
  { name: "prev", sync: (n) => n.gotoPrev(), run: (n) => n.gotoPrev() },
  { name: "nextSibling", sync: (n) => n.gotoNextSibling(), run: (n) => n.gotoNextSibling() },
  { name: "prevSibling", sync: (n) => n.gotoPrevSibling(), run: (n) => n.gotoPrevSibling() },
  { name: "parent", sync: (n) => n.gotoParent(), run: (n) => n.gotoParent() },
  { name: "firstChild", sync: (n) => n.gotoFirstChild(), run: (n) => n.gotoFirstChild() },
  { name: "lastChild", sync: (n) => n.gotoLastChild(), run: (n) => n.gotoLastChild() },
  { name: "nextSelected", sync: (n) => n.gotoNextSelected(), run: (n) => n.gotoNextSelected() },
  { name: "prevSelected", sync: (n) => n.gotoPrevSelected(), run: (n) => n.gotoPrevSelected() },
];

const current = (nav: VirtualViewTreeCursor): ViewEntrySnapshot | null => {
  const entry = nav.getCurrentEntry();
  return entry ? snapshotViewEntry(entry) : null;
};

/** Registers the conformance tests for one implementation (call inside `describe`). */
export function describeAsyncNavigatorConformance(factory: AsyncNavigatorFactory): void {
  const docs = conformanceDocs(300);
  const both = async (options: NavigatorOptions) => ({ oracle: buildOracle(docs, options), nav: await factory(docs, options) });

  for (const options of [
    { withCategories: true, withDocuments: true },
    { withCategories: true, withDocuments: false },
    { withCategories: false, withDocuments: true },
  ]) {
    const label = `${options.withCategories ? "categories" : ""}${options.withCategories && options.withDocuments ? "+" : ""}${options.withDocuments ? "documents" : ""}`;

    it(`walks the whole view forwards and backwards (${label}, all expanded)`, async () => {
      const { oracle, nav } = await both(options);
      oracle.expandAll();
      nav.expandAll();
      for (const backwards of [false, true]) {
        const expected: ViewEntrySnapshot[] = [];
        if (backwards ? oracle.gotoLast() : oracle.gotoFirst()) {
          do {
            const entry = current(oracle);
            if (entry) expected.push(entry);
          } while (backwards ? oracle.gotoPrev() : oracle.gotoNext());
        }
        const actual: ViewEntrySnapshot[] = [];
        if (await (backwards ? nav.gotoLast() : nav.gotoFirst())) {
          actual.push(...(await nav.readEntries({ count: 100000, backwards, includeCurrent: true })).map(snapshotViewEntry));
        }
        expect(actual).toEqual(expected);
      }
    });

    it(`follows random moves with collapsed categories and a selection (${label})`, async () => {
      const { oracle, nav } = await both(options);
      // Expand to level 1, collapse a few categories, select some documents.
      oracle.expandToLevel(1);
      nav.expandToLevel(1);
      for (const folder of ["Ärger", "alpha"]) {
        const category = oracle.findCategoryEntryByParts([folder]);
        if (category) oracle.collapse(category.origin, category.docId);
        // Each navigator collapses its own category entry (the ids differ).
        const own = await nav.findCategoryEntryByParts([folder]);
        if (own) nav.collapse(own.origin, own.docId);
      }
      for (const doc of docs.filter((_, i) => i % 7 === 0)) {
        oracle.select(CONFORMANCE_ORIGIN, doc.docId, true);
        nav.select(CONFORMANCE_ORIGIN, doc.docId, true);
      }
      let state = 7;
      const random = () => {
        state = (state * 1103515245 + 12345) & 0x7fffffff;
        return state / 0x7fffffff;
      };
      expect(await nav.gotoFirst()).toBe(oracle.gotoFirst());
      for (let i = 0; i < 400; i++) {
        const step = STEPS[Math.floor(random() * STEPS.length)];
        const expectedMoved = step.sync(oracle);
        const moved = await step.run(nav);
        expect({ i, step: step.name, moved }).toEqual({ i, step: step.name, moved: expectedMoved });
        const now = await nav.getCurrentEntry();
        expect(now ? snapshotViewEntry(now) : null).toEqual(current(oracle));
        if (!expectedMoved && random() < 0.5) {
          oracle.gotoFirst();
          await nav.gotoFirst();
        }
      }
    });
  }

  it("goes to positions and finds categories like the synchronous navigator", async () => {
    const { oracle, nav } = await both({ withCategories: true, withDocuments: true });
    oracle.expandAll();
    nav.expandAll();
    const positions: string[] = [];
    if (oracle.gotoFirst()) {
      do positions.push(oracle.getCurrentEntry()!.getPositionStr());
      while (oracle.gotoNext());
    }
    for (const position of [...positions.filter((_, i) => i % 13 === 0), "99", "1.99", "1.1.999"]) {
      const at = await nav.getPos(position);
      expect(at ? snapshotViewEntry(at) : null).toEqual(oracle.getPos(position) ? snapshotViewEntry(oracle.getPos(position)!) : null);
      expect(await nav.gotoPos(position)).toBe(oracle.gotoPos(position));
      const now = await nav.getCurrentEntry();
      expect(now ? snapshotViewEntry(now) : null).toEqual(current(oracle));
    }
    for (const parts of [["Inbox"], ["Ärger", 2022], ["Zebra", 2099], ["nope"]]) {
      const expected = oracle.findCategoryEntryByParts(parts);
      const found = await nav.findCategoryEntryByParts(parts);
      expect(found ? snapshotViewEntry(found) : null).toEqual(expected ? snapshotViewEntry(expected) : null);
    }
  });

  it("lists children and sorts document ids by view position", async () => {
    const { oracle, nav } = await both({ withCategories: true, withDocuments: true });
    const root = oracle.getView().getRoot();
    expect((await nav.childEntries(null)).map(snapshotViewEntry)).toEqual(oracle.childEntries(root).map(snapshotViewEntry));
    const first = (await nav.childEntries(null))[0];
    expect((await nav.childEntries(first, true)).map(snapshotViewEntry)).toEqual(
      oracle.childEntries(root.getChildEntries()[0], true).map(snapshotViewEntry),
    );
    const wanted = new Set(docs.filter((_, i) => i % 5 === 0).map((doc) => ({ origin: CONFORMANCE_ORIGIN, docId: doc.docId })));
    expect(await nav.getSortedDocIdsScoped(wanted)).toEqual(oracle.getSortedDocIdsScoped(wanted));
  });

  it("reads pages of selected entries", async () => {
    const { oracle, nav } = await both({ withCategories: true, withDocuments: true });
    oracle.expandAll();
    nav.expandAll();
    for (const doc of docs.filter((_, i) => i % 3 === 0)) {
      oracle.select(CONFORMANCE_ORIGIN, doc.docId);
      nav.select(CONFORMANCE_ORIGIN, doc.docId);
    }
    const expected: ViewEntrySnapshot[] = [];
    oracle.gotoFirst();
    while (expected.length < 25 && oracle.gotoNextSelected()) expected.push(current(oracle)!);
    await nav.gotoFirst();
    expect((await nav.readEntries({ count: 25, selectedOnly: true })).map(snapshotViewEntry)).toEqual(expected);
  });
}
