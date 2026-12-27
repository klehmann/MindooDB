/**
 * The view navigator contract: every check runs the same operations on the
 * navigator under test and on the synchronous tree cursor over the same
 * data (the oracle, today's in-memory behaviour), and compares the entries
 * they reach as data. Each backend (the view in memory, the view in SQLite)
 * registers the same checks with {@link describeAsyncNavigatorConformance};
 * navigators are built through the public builder
 * (`VirtualViewFactory.createNavigator(view).buildNavigator()`), so both
 * backends are reached the way applications reach them.
 *
 * The data has two category levels (the first one multi-valued and with
 * backslash sub-categories), a descending category, two origins that share
 * document ids, a sum and an average. The checks cover reading (all
 * directions, pages, expanded and collapsed, selection, access checks,
 * starting below a category, children and key ranges) and changes (random
 * change rounds, a cursor and pages kept across changes).
 */
import {
  CategorizationStyle,
  ColumnSorting,
  SelectedOnly,
  TotalMode,
  VirtualView,
  VirtualViewColumn,
  VirtualViewDataChange,
  VirtualViewFactory,
  WithCategories,
  WithDocuments,
  type ScopedDocId,
  type ViewEntry,
  type ViewNavigator,
} from "../../core/indexing/virtualviews";
import type { IViewEntryAccessCheck } from "../../core/indexing/virtualviews/IViewEntryAccessCheck";
import type { VirtualViewEntryData } from "../../core/indexing/virtualviews/VirtualViewEntryData";
import { VirtualViewTreeCursor } from "../../core/indexing/virtualviews/VirtualViewTreeCursor";

/** Sums may differ in the last bits by the order they were added in. */
function roundNumbers(values: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(values)) out[key] = typeof value === "number" && !Number.isInteger(value) ? Math.round(value * 1e6) / 1e6 : value;
  return out;
}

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
    columnValues: roundNumbers(entry.getColumnValues()),
    totals: entry.isCategory() ? roundNumbers(entry.getTotalValues()) : {},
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
  /** Defaults to {@link CONFORMANCE_ORIGIN}. */
  origin?: string;
}

export interface NavigatorOptions {
  withCategories: boolean;
  withDocuments: boolean;
  accessCheck?: IViewEntryAccessCheck | null;
  dontShowEmptyCategories?: boolean;
  /** Start below this category (`fromCategory`). */
  rootCategoryParts?: unknown[];
}

/** One origin's changes: removals first, then additions (an addition replaces a document). */
export interface ConformanceChange {
  origin: string;
  removals: string[];
  additions: ConformanceDoc[];
}

/** A backend under test: a view over the documents, and how to change them. */
export interface NavigatorBackend {
  /** The view; its navigators are built with `VirtualViewFactory.createNavigator(view).buildNavigator()`. */
  view: VirtualView;
  /** Applies a change and waits until navigators see it. */
  apply(change: ConformanceChange): Promise<void>;
}

/** The shape of the view the contract runs on: columns, order of documents and sub-categories, documents. */
export interface ConformanceVariant {
  columns: VirtualViewColumn[];
  /** Whether documents or sub-categories come first where a category has both. */
  style: CategorizationStyle;
  /** Adapts the generated documents (also those of later changes). */
  mapDoc(doc: ConformanceDoc): ConformanceDoc;
  /** Categories have documents next to sub-categories. */
  mixedLevels: boolean;
}

/** Builds a backend holding `docs` in a view of `variant`. */
export type NavigatorBackendFactory = (docs: ConformanceDoc[], variant: ConformanceVariant) => Promise<NavigatorBackend>;

export const CONFORMANCE_ORIGIN = "conformance";
export const SECOND_ORIGIN = "conformance2";

/** Two category levels (the first one multi-valued), a descending category, a sort column, a sum and an average. */
export function conformanceColumns(year = ColumnSorting.DESCENDING, subject = ColumnSorting.ASCENDING): VirtualViewColumn[] {
  return [
    VirtualViewColumn.category("folder", { sorting: ColumnSorting.ASCENDING }),
    VirtualViewColumn.category("year", { sorting: year }),
    VirtualViewColumn.sorted("subject", subject),
    VirtualViewColumn.total("amount", TotalMode.SUM),
    VirtualViewColumn.total("price", TotalMode.AVERAGE),
  ];
}

/** Documents only below the last category level. */
export const PLAIN_VARIANT: ConformanceVariant = {
  columns: conformanceColumns(),
  style: CategorizationStyle.DOCUMENT_THEN_CATEGORY,
  mapDoc: (doc) => doc,
  mixedLevels: false,
};

/**
 * Backslash values in the LAST category column: "2022" next to "2022\\H1"
 * and "2022\\H1\\März", so categories hold documents next to
 * sub-categories. Some documents are in both.
 */
export function mixedLevelsVariant(style: CategorizationStyle, year: ColumnSorting, subject: ColumnSorting): ConformanceVariant {
  return {
    columns: conformanceColumns(year, subject),
    style,
    mixedLevels: true,
    mapDoc: (doc) => {
      const value = String(doc.values.year);
      const values = [value, value, `${value}\\H1`, `${value}\\H1\\März`, `${value}\\H2`, [value, `${value}\\H1`]];
      const pick = [...doc.docId].reduce((sum, c) => sum + c.charCodeAt(0), Math.round(Number(doc.values.amount) * 10));
      return { ...doc, values: { ...doc.values, year: values[pick % values.length] } };
    },
  };
}

function pseudoRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    return state / 0x7fffffff;
  };
}

/** Deterministic pseudo-random documents, with umlauts, ties, empty values and multi-folder documents. */
export function conformanceDocs(count: number, seed = 1): ConformanceDoc[] {
  const random = pseudoRandom(seed);
  const folders = ["Inbox", "Archiv", "Ärger", "Zebra", "alpha", ""];
  const subjects = ["Alter", "Älter", "Ampel", "Arzt", "Ärzte", "Masse", "Maße", "Müller", "Mueller", "zeta", ""];
  return Array.from({ length: count }, (_, i) => {
    const folder =
      random() < 0.15
        ? [folders[Math.floor(random() * folders.length)], folders[Math.floor(random() * folders.length)]]
        : folders[Math.floor(random() * folders.length)];
    const values: Record<string, unknown> = {
      folder,
      year: 2020 + Math.floor(random() * 5),
      subject: `${subjects[Math.floor(random() * subjects.length)]} ${Math.floor(random() * 3)}`.trim(),
      amount: Math.round(random() * 1000) / 10,
    };
    // Every ninth document has no price (it still counts for the average's divisor).
    if ((i + seed) % 9 !== 0) values.price = ((i * 37 + seed) % 200) / 4;
    return { docId: `d${String(i).padStart(4, "0")}`, values };
  });
}

// "Projekte" alone puts its year categories next to the sub-categories Alpha and Beta.
const NESTED_FOLDERS = ["Projekte\\Alpha", "Projekte\\Beta\\Q1", "Projekte\\Beta\\Q2", "Projekte", ["Projekte\\Alpha", "Inbox"], "Projekte\\Gamma"];

/**
 * The contract's documents: {@link conformanceDocs}, documents of a second
 * origin (some with the same ids as the first one), and documents in
 * backslash sub-categories.
 */
export function contractDocs(): ConformanceDoc[] {
  const base = conformanceDocs(300);
  const second = conformanceDocs(120, 21).map((doc, i) => ({
    ...doc,
    origin: SECOND_ORIGIN,
    docId: i % 4 === 0 ? base[i].docId : `e${String(i).padStart(4, "0")}`,
  }));
  const nested = conformanceDocs(40, 33).map((doc, i) => ({
    ...doc,
    docId: `b${String(i).padStart(4, "0")}`,
    values: { ...doc.values, folder: NESTED_FOLDERS[i % NESTED_FOLDERS.length] },
  }));
  return [...base, ...second, ...nested];
}

/** The changes of `docs` per origin (as additions). */
export function additionsByOrigin(docs: ConformanceDoc[]): ConformanceChange[] {
  const byOrigin = new Map<string, ConformanceDoc[]>();
  for (const doc of docs) {
    const origin = doc.origin ?? CONFORMANCE_ORIGIN;
    if (!byOrigin.has(origin)) byOrigin.set(origin, []);
    byOrigin.get(origin)!.push(doc);
  }
  return [...byOrigin].map(([origin, additions]) => ({ origin, removals: [], additions }));
}

function applyToTree(view: VirtualView, change: ConformanceChange): void {
  const data = new VirtualViewDataChange(change.origin);
  for (const docId of change.removals) data.removeEntry(docId);
  for (const doc of change.additions) data.addEntry(doc.docId, doc.values);
  view.applyChanges(data);
}

/** The view over `docs`, in memory. */
export function buildConformanceView(docs: ConformanceDoc[], variant: ConformanceVariant = PLAIN_VARIANT): VirtualView {
  const view = new VirtualView(variant.columns).setCategorizationStyle(variant.style);
  for (const change of additionsByOrigin(docs)) applyToTree(view, change);
  return view;
}

/** The backend of a view in memory. */
export async function inMemoryBackend(docs: ConformanceDoc[], variant: ConformanceVariant): Promise<NavigatorBackend> {
  const view = buildConformanceView(docs, variant);
  return {
    view,
    apply: async (change) => applyToTree(view, change),
  };
}

/** The navigator for `options`, as applications build it. */
export function buildNavigator(view: VirtualView, options: NavigatorOptions): ViewNavigator {
  const builder = VirtualViewFactory.createNavigator(view);
  if (!options.withCategories) builder.documentsOnly();
  else if (!options.withDocuments) builder.categoriesOnly();
  if (options.accessCheck) builder.withAccessCheck(options.accessCheck);
  if (options.dontShowEmptyCategories) builder.hideEmptyCategories();
  if (options.rootCategoryParts) builder.fromCategory(options.rootCategoryParts.map(String).join("\\"));
  return builder.buildNavigator();
}

/** The oracle: synchronous tree cursors over its own copy of the data. */
export class ConformanceOracle {
  readonly view: VirtualView;
  constructor(docs: ConformanceDoc[], variant: ConformanceVariant = PLAIN_VARIANT) {
    this.view = buildConformanceView(docs, variant);
  }
  apply(change: ConformanceChange): void {
    applyToTree(this.view, change);
  }
  cursor(options: NavigatorOptions): VirtualViewTreeCursor {
    return new VirtualViewTreeCursor(
      this.view,
      this.root(options.rootCategoryParts),
      options.withCategories ? WithCategories.YES : WithCategories.NO,
      options.withDocuments ? WithDocuments.YES : WithDocuments.NO,
      options.accessCheck ?? null,
      options.dontShowEmptyCategories ?? false,
    );
  }
  /** Where `fromCategory` starts: the deepest category found along the path. */
  private root(parts: unknown[] | undefined): VirtualViewEntryData {
    let current = this.view.getRoot();
    for (const part of parts ?? []) {
      const match = current.getChildCategories().find((c) => c.getCategoryValue() !== null && String(c.getCategoryValue()) === String(part));
      if (!match) break;
      current = match;
    }
    return current;
  }
}

type Step = { name: string; sync: (nav: VirtualViewTreeCursor) => boolean; run: (nav: ViewNavigator) => Promise<boolean> };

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

const snap = (entry: ViewEntry | null | undefined): ViewEntrySnapshot | null => (entry ? snapshotViewEntry(entry) : null);
const snapAll = (entries: ViewEntry[]) => entries.map(snapshotViewEntry);
const current = (nav: VirtualViewTreeCursor) => snap(nav.getCurrentEntry());

/** Single steps of the oracle from first/last (or from where it is, `fromHere`). */
function oracleWalk(oracle: VirtualViewTreeCursor, backwards: boolean, selectedOnly = false, fromHere = false): ViewEntrySnapshot[] {
  const out: ViewEntrySnapshot[] = [];
  const step = () => (backwards ? (selectedOnly ? oracle.gotoPrevSelected() : oracle.gotoPrev()) : selectedOnly ? oracle.gotoNextSelected() : oracle.gotoNext());
  if (!fromHere) {
    if (!(backwards ? oracle.gotoLast() : oracle.gotoFirst())) return out;
    const first = oracle.getCurrentEntry();
    if (first && (!selectedOnly || oracle.isSelected(first.origin, first.docId))) out.push(snapshotViewEntry(first));
  }
  while (step()) out.push(current(oracle)!);
  return out;
}

/** The whole navigator in one page, from first/last. */
async function navWalk(nav: ViewNavigator, backwards: boolean, selectedOnly = false): Promise<ViewEntrySnapshot[]> {
  if (!(await (backwards ? nav.gotoLast() : nav.gotoFirst()))) return [];
  return snapAll(await nav.readEntries({ count: 1_000_000, backwards, includeCurrent: true, selectedOnly }));
}

/** Collapses the categories at `paths` in a navigator and in the oracle (each by its own category entry). */
async function collapseBoth(oracle: VirtualViewTreeCursor, nav: ViewNavigator, paths: unknown[][]): Promise<void> {
  for (const parts of paths) {
    const category = oracle.findCategoryEntryByParts(parts);
    if (category) oracle.collapse(category.origin, category.docId);
    const own = await nav.findCategoryEntryByParts(parts);
    if (own) nav.collapse(own.origin, own.docId);
    expect(snap(own)).toEqual(snap(category));
  }
}

function scoped(docs: ConformanceDoc[]): Set<ScopedDocId> {
  return new Set(docs.map((doc) => ({ origin: doc.origin ?? CONFORMANCE_ORIGIN, docId: doc.docId })));
}

/** Hides documents ending in 3 or 7, and every document filed in Zebra. */
export const HIDING_ACCESS_CHECK: IViewEntryAccessCheck = {
  isVisible: (entry) => !entry.isDocument() || !(/[37]$/.test(entry.docId) || entry.getCategoryPath()[0] === "Zebra"),
};

/** A round of random changes: edits (also moving folders), removals, new documents, in both origins. */
export function changeRound(
  round: number,
  live: Map<string, ConformanceDoc>,
  mapDoc: ConformanceVariant["mapDoc"] = PLAIN_VARIANT.mapDoc,
): ConformanceChange[] {
  const random = pseudoRandom(100 + round);
  const fresh = conformanceDocs(30, 200 + round);
  const folders = ["Inbox", "Archiv", "Neu", "Projekte\\Gamma", "Projekte\\Beta\\Q1", ["Zebra", "Neu"], ""];
  const changes = new Map<string, ConformanceChange>();
  const of = (origin: string) => {
    if (!changes.has(origin)) changes.set(origin, { origin, removals: [], additions: [] });
    return changes.get(origin)!;
  };
  const keys = [...live.keys()];
  for (const key of keys) {
    const doc = live.get(key)!;
    const origin = doc.origin ?? CONFORMANCE_ORIGIN;
    const r = random();
    if (r < 0.06) {
      of(origin).removals.push(doc.docId);
      live.delete(key);
    } else if (r < 0.16) {
      const replacement = fresh[Math.floor(random() * fresh.length)];
      const values = { ...replacement.values };
      if (random() < 0.4) values.folder = folders[Math.floor(random() * folders.length)];
      const changed = { ...doc, values };
      of(origin).additions.push(changed);
      live.set(key, changed);
    }
  }
  for (const [i, doc] of fresh.slice(0, 12).entries()) {
    const added = { ...doc, docId: `r${round}-${i}`, origin: i % 3 === 0 ? SECOND_ORIGIN : CONFORMANCE_ORIGIN };
    of(added.origin).additions.push(added);
    live.set(`${added.origin}/${added.docId}`, added);
  }
  return [...changes.values()].map((change) => ({ ...change, additions: change.additions.map(mapDoc) }));
}

/** Registers the contract for one backend (call inside `describe`). */
export function describeAsyncNavigatorConformance(factory: NavigatorBackendFactory, variant: ConformanceVariant = PLAIN_VARIANT): void {
  const docs = contractDocs().map(variant.mapDoc);
  const both = async (options: NavigatorOptions) => {
    const oracle = new ConformanceOracle(docs, variant);
    const backend = await factory(docs, variant);
    return { oracle: oracle.cursor(options), nav: buildNavigator(backend.view, options), oracleData: oracle, backend };
  };

  const ALL = { withCategories: true, withDocuments: true };
  const MODES: Array<{ label: string; options: NavigatorOptions }> = [
    { label: "categories+documents", options: ALL },
    { label: "categories", options: { withCategories: true, withDocuments: false } },
    { label: "documents", options: { withCategories: false, withDocuments: true } },
    { label: "access check, no empty categories", options: { ...ALL, accessCheck: HIDING_ACCESS_CHECK, dontShowEmptyCategories: true } },
    { label: "below Projekte", options: { ...ALL, rootCategoryParts: ["Projekte"] } },
  ];

  describe("reading", () => {
    for (const { label, options } of MODES) {
      it(`walks the whole view forwards and backwards (${label}, all expanded)`, async () => {
        const { oracle, nav } = await both(options);
        oracle.expandAll();
        nav.expandAll();
        // Backwards is forwards reversed (checked on its own, not only against the tree).
        const forwards = await navWalk(nav, false);
        expect(forwards.length).toBeGreaterThan(0);
        expect(await navWalk(nav, true)).toEqual([...forwards].reverse());
        for (const backwards of [false, true]) {
          expect(await navWalk(nav, backwards)).toEqual(oracleWalk(oracle, backwards));
        }
      });

      it(`follows random moves with collapsed categories and a selection (${label})`, async () => {
        const { oracle, nav } = await both(options);
        oracle.expandToLevel(1);
        nav.expandToLevel(1);
        await collapseBoth(oracle, nav, [["Ärger"], ["alpha"], ["Projekte", "Beta"]]);
        for (const doc of docs.filter((_, i) => i % 7 === 0)) {
          oracle.select(doc.origin ?? CONFORMANCE_ORIGIN, doc.docId, true);
          nav.select(doc.origin ?? CONFORMANCE_ORIGIN, doc.docId, true);
        }
        const random = pseudoRandom(7);
        expect(await nav.gotoFirst()).toBe(oracle.gotoFirst());
        for (let i = 0; i < 400; i++) {
          const step = STEPS[Math.floor(random() * STEPS.length)];
          const expectedMoved = step.sync(oracle);
          const moved = await step.run(nav);
          expect({ i, step: step.name, moved }).toEqual({ i, step: step.name, moved: expectedMoved });
          expect(snap(await nav.getCurrentEntry())).toEqual(current(oracle));
          if (!expectedMoved && random() < 0.5) {
            oracle.gotoFirst();
            await nav.gotoFirst();
          }
        }
      });

      it(`reads pages of 1, 7 and 64 like single steps, both ways (${label}, partly collapsed)`, async () => {
        const { oracle, nav } = await both(options);
        oracle.expandToLevel(1);
        nav.expandToLevel(1);
        await collapseBoth(oracle, nav, [["Archiv"], ["Zebra"], ["Projekte", "Alpha"]]);
        for (const backwards of [false, true]) {
          const expected = oracleWalk(oracle, backwards);
          for (const size of [1, 7, 64]) {
            const actual: ViewEntrySnapshot[] = [];
            if (await (backwards ? nav.gotoLast() : nav.gotoFirst())) {
              actual.push(...snapAll(await nav.readEntries({ count: 1, backwards, includeCurrent: true })));
              for (;;) {
                const page = await nav.readEntries({ count: size, backwards });
                actual.push(...snapAll(page));
                if (page.length < size) break;
              }
            }
            expect({ size, backwards, entries: actual }).toEqual({ size, backwards, entries: expected });
          }
        }
      });
    }

    it("pages from a position in the middle, both ways", async () => {
      const { oracle, nav } = await both(ALL);
      oracle.expandAll();
      nav.expandAll();
      const positions = oracleWalk(oracle, false).map((entry) => entry.position);
      for (const position of positions.filter((_, i) => i % 37 === 5)) {
        for (const backwards of [false, true]) {
          oracle.gotoPos(position);
          const expected = [current(oracle)!, ...oracleWalk(oracle, backwards, false, true)].slice(0, 30);
          expect(await nav.gotoPos(position)).toBe(true);
          expect(snapAll(await nav.readEntries({ count: 30, backwards, includeCurrent: true }))).toEqual(expected);
        }
      }
    });

    it("goes to positions and finds categories like the tree", async () => {
      const { oracle, nav } = await both(ALL);
      oracle.expandAll();
      nav.expandAll();
      const positions = oracleWalk(oracle, false).map((entry) => entry.position);
      for (const position of [...positions.filter((_, i) => i % 13 === 0), "99", "1.99", "1.1.999", "0", ""]) {
        expect(snap(await nav.getPos(position))).toEqual(snap(oracle.getPos(position)));
        expect(await nav.gotoPos(position)).toBe(oracle.gotoPos(position));
        expect(snap(await nav.getCurrentEntry())).toEqual(current(oracle));
        const array = position.split(".").map(Number);
        expect(snap(await nav.getPosArray(array))).toEqual(snap(oracle.getPosArray(array)));
        expect(await nav.gotoPosArray(array)).toBe(oracle.gotoPosArray(array));
        expect(snap(await nav.getCurrentEntry())).toEqual(current(oracle));
      }
      for (const parts of [["Inbox"], ["Ärger", 2022], ["Zebra", 2099], ["nope"], ["Projekte", "Beta", "Q2"], ["Projekte", "Beta", "Q1", 2023], [""], []]) {
        expect(snap(await nav.findCategoryEntryByParts(parts))).toEqual(snap(oracle.findCategoryEntryByParts(parts)));
      }
      for (const path of ["Inbox", "Ärger\\2022", "Projekte\\Beta", "Projekte\\Beta\\Q1\\2021", "nope", "Inbox\\nope"]) {
        expect(snap(await nav.findCategoryEntry(path))).toEqual(snap(oracle.findCategoryEntry(path)));
      }
    });

    it("selects all, deselects some, selects with parent categories, and walks the selection both ways", async () => {
      const { oracle, nav, backend } = await both(ALL);
      oracle.expandAll();
      nav.expandAll();
      oracle.selectAllEntries();
      nav.selectAllEntries();
      expect([nav.isSelectAllByDefault(), nav.isDeselectAllByDefault()]).toEqual([oracle.isSelectAllByDefault(), oracle.isDeselectAllByDefault()]);
      for (const doc of docs.filter((_, i) => i % 3 !== 0)) {
        oracle.deselect(doc.origin ?? CONFORMANCE_ORIGIN, doc.docId);
        nav.deselect(doc.origin ?? CONFORMANCE_ORIGIN, doc.docId);
      }
      for (const doc of docs) {
        const origin = doc.origin ?? CONFORMANCE_ORIGIN;
        expect({ doc: doc.docId, selected: nav.isSelected(origin, doc.docId) }).toEqual({ doc: doc.docId, selected: oracle.isSelected(origin, doc.docId) });
      }
      for (const backwards of [false, true]) {
        expect(await navWalk(nav, backwards, true)).toEqual(oracleWalk(oracle, backwards, true));
      }
      const forward: ViewEntrySnapshot[] = [];
      for await (const entry of nav.entriesForward(SelectedOnly.YES)) forward.push(snapshotViewEntry(entry));
      expect(forward).toEqual(oracleWalk(oracle, false, true));
      const backward: ViewEntrySnapshot[] = [];
      for await (const entry of nav.entriesBackward(SelectedOnly.YES)) backward.push(snapshotViewEntry(entry));
      expect(backward).toEqual(oracleWalk(oracle, true, true));

      // Selecting documents with their parent categories.
      const fresh = await both(ALL);
      fresh.oracle.expandAll();
      fresh.nav.expandAll();
      for (const doc of docs.filter((_, i) => i % 11 === 4)) {
        fresh.oracle.select(doc.origin ?? CONFORMANCE_ORIGIN, doc.docId, true);
        fresh.nav.select(doc.origin ?? CONFORMANCE_ORIGIN, doc.docId, true);
      }
      expect(await navWalk(fresh.nav, false, true)).toEqual(oracleWalk(fresh.oracle, false, true));

      // The selection state carries over to another navigator of the same view.
      const restored = buildNavigator(backend.view, ALL);
      restored.expandAll();
      restored.selectAllEntries();
      restored.setSelectedOrDeselectedEntries(nav.getSelectedOrDeselectedEntries());
      expect(await navWalk(restored, false, true)).toEqual(oracleWalk(oracle, false, true));
    });

    it("collapses all, expands single categories, reports expansion, and restores it in another navigator", async () => {
      const { oracle, nav, backend } = await both(ALL);
      oracle.collapseAll();
      nav.collapseAll();
      expect([nav.isExpandAllByDefault(), nav.isCollapseAllByDefault(), nav.getExpandLevel()]).toEqual([
        oracle.isExpandAllByDefault(),
        oracle.isCollapseAllByDefault(),
        oracle.getExpandLevel(),
      ]);
      expect(await navWalk(nav, false)).toEqual(oracleWalk(oracle, false));
      for (const parts of [["Inbox"], ["Inbox", 2022], ["Projekte"], ["Projekte", "Beta"], ["Ärger"], [null]]) {
        const category = oracle.findCategoryEntryByParts(parts);
        const own = await nav.findCategoryEntryByParts(parts);
        expect(snap(own)).toEqual(snap(category));
        if (category) oracle.expand(category.origin, category.docId);
        if (own) nav.expand(own.origin, own.docId);
      }
      expect(await navWalk(nav, false)).toEqual(oracleWalk(oracle, false));
      expect(await navWalk(nav, true)).toEqual(oracleWalk(oracle, true));

      // isExpanded / isExpandedByDocId on every category (of the fully expanded view).
      const all = new ConformanceOracle(docs, variant).cursor(ALL);
      all.expandAll();
      const expected: Array<[unknown[], boolean, boolean]> = [];
      const actual: Array<[unknown[], boolean, boolean]> = [];
      if (all.gotoFirst()) {
        do {
          const entry = all.getCurrentEntry()!;
          if (!entry.isCategory()) continue;
          // Ask each navigator about its own entry at the same place.
          const tree = entry;
          const own = (await buildNavigator(backend.view, ALL).expandAll().getPos(entry.getPositionStr()))!;
          expect(snap(own)).toEqual(snap(tree));
          expected.push([entry.getCategoryPath(), oracle.isExpanded(tree), oracle.isExpandedByDocId(tree.origin, tree.docId)]);
          actual.push([entry.getCategoryPath(), nav.isExpanded(own), nav.isExpandedByDocId(own.origin, own.docId)]);
        } while (all.gotoNext());
      }
      expect(actual.length).toBeGreaterThan(30);
      expect(actual).toEqual(expected);

      // The expansion state carries over to another navigator of the same view.
      const restored = buildNavigator(backend.view, ALL);
      restored.collapseAll();
      restored.setExpandedOrCollapsedEntries(nav.getExpandedOrCollapsedEntries());
      expect(await navWalk(restored, false)).toEqual(oracleWalk(oracle, false));

      // expandToLevel after single expansions.
      for (const level of [0, 1, 2, 3]) {
        oracle.expandToLevel(level);
        nav.expandToLevel(level);
        expect(nav.getExpandLevel()).toBe(oracle.getExpandLevel());
        expect({ level, entries: await navWalk(nav, false) }).toEqual({ level, entries: oracleWalk(oracle, false) });
      }
    });

    if (variant.mixedLevels) {
      it("shows every document of a category that also has sub-categories, in the order of the style", async () => {
        const { nav } = await both(ALL);
        nav.expandAll();
        const entries = await navWalk(nav, false);
        const mixed = entries.filter((entry) => entry.childCategoryCount > 0 && entry.childDocumentCount > 0);
        expect(mixed.length).toBeGreaterThan(10);
        for (const category of mixed) {
          const children = entries.filter((entry) => entry.parentPosition === category.position);
          expect(children.map((child) => child.siblingIndex)).toEqual(children.map((_, i) => i + 1));
          const documents = Array<string>(category.childDocumentCount).fill("document");
          const categories = Array<string>(category.childCategoryCount).fill("category");
          expect(children.map((child) => child.kind)).toEqual(
            variant.style === CategorizationStyle.CATEGORY_THEN_DOCUMENT ? [...categories, ...documents] : [...documents, ...categories],
          );
        }
        // Each row of a document once: as many as the top categories count.
        const top = entries.filter((entry) => entry.level === 0);
        expect(entries.filter((entry) => entry.kind === "document")).toHaveLength(top.reduce((sum, entry) => sum + entry.descendantDocumentCount, 0));
      });
    } else {
      it("orders sub-categories before the next column's categories, each in its column's direction", async () => {
        const { nav } = await both(ALL);
        const projekte = (await nav.findCategoryEntryByParts(["Projekte"]))!;
        const values = (await nav.childCategories(projekte)).map((entry) => entry.getCategoryValue());
        // Folder sub-categories ascending, then the year categories descending.
        const years = values.filter((value) => typeof value === "number") as number[];
        expect(values).toEqual(["Alpha", "Beta", "Gamma", ...years]);
        expect(years.length).toBeGreaterThan(1);
        expect(years).toEqual([...years].sort((a, b) => b - a));
      });
    }

    it("lists children of every category, both orders", async () => {
      const { oracle, nav } = await both(ALL);
      const root = oracle.getView().getRoot();
      for (const descending of [false, true]) {
        expect(snapAll(await nav.childEntries(null, descending))).toEqual(snapAll(oracle.childEntries(root, descending)));
        expect(snapAll(await nav.childCategories(null, descending))).toEqual(snapAll(oracle.childCategories(root, descending)));
        expect(snapAll(await nav.childDocuments(null, descending))).toEqual(snapAll(oracle.childDocuments(root, descending)));
      }
      oracle.expandAll();
      nav.expandAll();
      const categories = oracleWalk(oracle, false).filter((entry) => entry.kind === "category").map((entry) => entry.position);
      expect(categories.length).toBeGreaterThan(30);
      for (const [i, position] of categories.entries()) {
        const tree = oracle.getPos(position)!;
        const own = (await nav.getPos(position))!;
        const descending = i % 2 === 1;
        expect({ position, children: snapAll(await nav.childEntries(own, descending)) }).toEqual({ position, children: snapAll(oracle.childEntries(tree, descending)) });
        expect(snapAll(await nav.childCategories(own, descending))).toEqual(snapAll(oracle.childCategories(tree, descending)));
        expect(snapAll(await nav.childDocuments(own, descending))).toEqual(snapAll(oracle.childDocuments(tree, descending)));
      }
    });

    it("filters children by key ranges and prefixes like the tree", async () => {
      const { oracle, nav } = await both(ALL);
      const root = oracle.getView().getRoot();
      let matched = 0;
      for (const descending of [false, true]) {
        for (const [start, end] of [["A", "M"], ["Archiv", "Archiv"], ["", "z"], ["P", "Q"], ["z", "a"]] as const) {
          expect(snapAll(await nav.childCategoriesBetween(null, start, end, descending))).toEqual(
            snapAll(oracle.childCategoriesBetween(root, start, end, descending)),
          );
        }
        for (const [key, exact] of [["Ar", false], ["Archiv", true], ["Zebra", false], ["Proj", false], ["", false]] as const) {
          expect(snapAll(await nav.childCategoriesByKey(null, key, exact, descending))).toEqual(snapAll(oracle.childCategoriesByKey(root, key, exact, descending)));
        }
        // Year categories (descending column) below a folder, by number.
        const treeInbox = oracle.findCategoryEntryByParts(["Inbox"])!;
        const ownInbox = (await nav.findCategoryEntryByParts(["Inbox"]))!;
        for (const [start, end] of [[2021, 2023], [2023, 2021], [2099, 3000]] as const) {
          expect(snapAll(await nav.childCategoriesBetween(ownInbox, start, end, descending))).toEqual(
            snapAll(oracle.childCategoriesBetween(treeInbox, start, end, descending)),
          );
        }
        // Documents below year categories: by the first sort column (subject).
        for (const parts of [["Inbox", 2022], ["Ärger", 2020], ["Projekte", "Alpha", 2021]]) {
          const tree = oracle.findCategoryEntryByParts(parts);
          const own = await nav.findCategoryEntryByParts(parts);
          if (!tree || !own) continue;
          for (const [start, end] of [["A", "M"], ["Arzt", "Masse 9"], ["zeta", "zeta 9"], ["A", "￿"]] as const) {
            const expected = snapAll(oracle.childDocumentsBetween(tree, start, end, descending));
            matched += expected.length;
            expect(snapAll(await nav.childDocumentsBetween(own, start, end, descending))).toEqual(expected);
          }
          for (const [key, exact] of [["Ar", false], ["Müller 1", true], ["Ä", false], ["", false]] as const) {
            expect(snapAll(await nav.childDocumentsByKey(own, key, exact, descending))).toEqual(snapAll(oracle.childDocumentsByKey(tree, key, exact, descending)));
          }
        }
      }
      expect(matched).toBeGreaterThan(5);
    });

    it("sorts document ids by view position, per origin and across origins", async () => {
      const { oracle, nav } = await both(ALL);
      const wanted = docs.filter((_, i) => i % 5 === 0);
      expect(await nav.getSortedDocIdsScoped(scoped(wanted))).toEqual(oracle.getSortedDocIdsScoped(scoped(wanted)));
      for (const origin of [CONFORMANCE_ORIGIN, SECOND_ORIGIN]) {
        const ids = new Set(wanted.filter((doc) => (doc.origin ?? CONFORMANCE_ORIGIN) === origin).map((doc) => doc.docId));
        ids.add("missing");
        expect(await nav.getSortedDocIds(origin, ids)).toEqual(oracle.getSortedDocIds(origin, ids));
      }
    });

    for (const parts of [["Inbox"], ["Ärger", 2022], ["Projekte", "Beta"], ["Zebra", 2099], ["nope"]]) {
      it(`pages below a category by the positions its entries give (${parts.join("\\")})`, async () => {
        const { oracle, nav } = await both({ ...ALL, rootCategoryParts: parts });
        oracle.expandAll();
        nav.expandAll();
        const all = await navWalk(nav, false);
        const top = all[0].parentPosition;
        for (const { position } of all) {
          expect(snap(await nav.getPos(position))?.position).toBe(position);
          for (const own of [oracle, nav]) {
            expect(await own.gotoPos(position)).toBe(true);
            expect(snap((await own.getCurrentEntry()) as ViewEntry | null)?.position).toBe(position);
          }
        }
        for (const backwards of [false, true]) {
          const expected = backwards ? [...all].reverse() : all;
          const pages: ViewEntrySnapshot[] = [];
          for (let start: string | null = expected[0].position; start; ) {
            expect(await nav.gotoPos(start)).toBe(true);
            const read: ViewEntry[] = await nav.readEntries({ count: 4, backwards, includeCurrent: true });
            pages.push(...snapAll(read.slice(0, 3)));
            start = read[3]?.getPositionStr() ?? null;
          }
          expect(pages).toEqual(expected);
        }
        // The category itself and what lies outside of it are not part of the navigator.
        if (!top) return; // "nope" starts at the top of the view.
        const outside = (await navWalk(buildNavigator((await both(ALL)).backend.view, ALL).expandAll(), false))
          .map((entry) => entry.position)
          .filter((position) => !position.startsWith(`${top}.`));
        expect(outside).toContain(top);
        for (const position of outside.filter((at, i) => at === top || i % 11 === 0)) {
          expect(await nav.getPos(position)).toBeNull();
          expect(oracle.getPos(position)).toBeNull();
        }
      });

      it(`starts below a category like fromCategory (${parts.join("\\")})`, async () => {
        const options = { ...ALL, rootCategoryParts: parts };
        const { oracle, nav } = await both(options);
        oracle.expandAll();
        nav.expandAll();
        for (const backwards of [false, true]) expect(await navWalk(nav, backwards)).toEqual(oracleWalk(oracle, backwards));
        const random = pseudoRandom(11);
        oracle.gotoFirst();
        await nav.gotoFirst();
        for (let i = 0; i < 100; i++) {
          const step = STEPS[Math.floor(random() * 7)];
          expect({ i, step: step.name, moved: await step.run(nav) }).toEqual({ i, step: step.name, moved: step.sync(oracle) });
          expect(snap(await nav.getCurrentEntry())).toEqual(current(oracle));
        }
      });
    }
  });

  describe("changes", () => {
    const liveDocs = () => new Map(docs.map((doc) => [`${doc.origin ?? CONFORMANCE_ORIGIN}/${doc.docId}`, doc]));

    async function applyBoth(oracle: ConformanceOracle, backend: NavigatorBackend, changes: ConformanceChange[]) {
      for (const change of changes) {
        oracle.apply(change);
        await backend.apply(change);
      }
    }

    for (const { label, options } of MODES.slice(0, 4)) {
      it(`matches the tree after rounds of random changes (${label})`, async () => {
        const { oracle, nav, oracleData, backend } = await both(options);
        // Collapsed categories stay collapsed across changes.
        oracle.expandAll();
        nav.expandAll();
        await collapseBoth(oracle, nav, [["Archiv"], ["Projekte", "Beta"]]);
        const live = liveDocs();
        for (let round = 0; round < 8; round++) {
          await applyBoth(oracleData, backend, changeRound(round, live, variant.mapDoc));
          for (const backwards of [false, true]) {
            expect({ round, backwards, entries: await navWalk(nav, backwards) }).toEqual({ round, backwards, entries: oracleWalk(oracle, backwards) });
          }
          // A navigator built after the changes, all expanded.
          const freshNav = buildNavigator(backend.view, options);
          const freshOracle = oracleData.cursor(options);
          freshNav.expandAll();
          freshOracle.expandAll();
          expect(await navWalk(freshNav, false)).toEqual(oracleWalk(freshOracle, false));
        }
      });
    }

    it("removes every document and fills the view again", async () => {
      const { oracle, nav, oracleData, backend } = await both(ALL);
      nav.expandAll();
      oracle.expandAll();
      const removals = additionsByOrigin(docs).map((change) => ({ origin: change.origin, removals: change.additions.map((doc) => doc.docId), additions: [] }));
      await applyBoth(oracleData, backend, removals);
      expect(await nav.gotoFirst()).toBe(false);
      expect(await navWalk(nav, false)).toEqual([]);
      expect(snapAll(await nav.childEntries(null))).toEqual([]);
      await applyBoth(oracleData, backend, additionsByOrigin(docs.slice(0, 50)));
      expect(await navWalk(nav, false)).toEqual(oracleWalk(oracle, false));
    });

    type Edit = { name: string; make: (at: ViewEntry, live: Map<string, ConformanceDoc>) => ConformanceChange[] };
    const docOf = (live: Map<string, ConformanceDoc>, entry: ViewEntry) => live.get(`${entry.origin}/${entry.docId}`)!;
    const EDITS: Edit[] = [
      { name: "remove the current document", make: (at) => [{ origin: at.origin, removals: [at.docId], additions: [] }] },
      {
        name: "move the current document to another folder",
        make: (at, live) => [{ origin: at.origin, removals: [], additions: [{ ...docOf(live, at), values: { ...docOf(live, at).values, folder: "Neu" } }] }],
      },
      {
        name: "insert a document right after the current one",
        make: (at, live) => [{ origin: at.origin, removals: [], additions: [{ docId: `${at.docId}~after`, origin: at.origin, values: { ...docOf(live, at).values } }] }],
      },
      {
        name: "remove the current document's whole category",
        make: (at, live) => {
          const folder = at.getCategoryPath()[0];
          const byOrigin = new Map<string, string[]>();
          for (const doc of live.values()) {
            const folders = Array.isArray(doc.values.folder) ? doc.values.folder : [doc.values.folder];
            if (!folders.some((f) => String(f ?? "").split("\\")[0] === String(folder ?? ""))) continue;
            const origin = doc.origin ?? CONFORMANCE_ORIGIN;
            if (!byOrigin.has(origin)) byOrigin.set(origin, []);
            byOrigin.get(origin)!.push(doc.docId);
          }
          return [...byOrigin].map(([origin, removals]) => ({ origin, removals, additions: [] }));
        },
      },
    ];

    for (const edit of EDITS) {
      for (const withCategories of [true, false]) {
        it(`keeps moving like the tree after: ${edit.name} (${withCategories ? "categories+documents" : "documents"})`, async () => {
          const options = { withCategories, withDocuments: true };
          const oracle = new ConformanceOracle(docs, variant).cursor(options);
          oracle.expandAll();
          const positions = oracleWalk(oracle, false).filter((entry) => entry.kind === "document").map((entry) => entry.position);
          for (const position of positions.filter((_, i) => i % 97 === 13).slice(0, 4)) {
            const live = liveDocs();
            // Fresh data per position: the edits are not cumulative.
            const fresh = await both(options);
            fresh.oracle.expandAll();
            fresh.nav.expandAll();
            expect(await fresh.nav.gotoPos(position)).toBe(fresh.oracle.gotoPos(position));
            const at = fresh.oracle.getCurrentEntry()!;
            await applyBoth(fresh.oracleData, fresh.backend, edit.make(at, live));
            expect({ position, current: snap(await fresh.nav.getCurrentEntry()) }).toEqual({ position, current: current(fresh.oracle) });
            for (const step of ["next", "next", "prev", "prev", "prev", "next"] as const) {
              const moved = await (step === "next" ? fresh.nav.gotoNext() : fresh.nav.gotoPrev());
              const expectedMoved = step === "next" ? fresh.oracle.gotoNext() : fresh.oracle.gotoPrev();
              expect({ position, step, moved, entry: snap(await fresh.nav.getCurrentEntry()) }).toEqual({ position, step, moved: expectedMoved, entry: current(fresh.oracle) });
            }
          }
        });
      }
    }

    it("continues paging like the tree when the view changes between pages", async () => {
      const { oracle, nav, oracleData, backend } = await both(ALL);
      oracle.expandAll();
      nav.expandAll();
      const live = liveDocs();
      expect(await nav.gotoFirst()).toBe(oracle.gotoFirst());
      for (let round = 0; round < 8; round++) {
        const expected: ViewEntrySnapshot[] = [];
        while (expected.length < 25 && oracle.gotoNext()) expected.push(current(oracle)!);
        expect({ round, page: snapAll(await nav.readEntries({ count: 25 })) }).toEqual({ round, page: expected });
        await applyBoth(oracleData, backend, changeRound(round + 50, live, variant.mapDoc));
      }
    });
  });
}
