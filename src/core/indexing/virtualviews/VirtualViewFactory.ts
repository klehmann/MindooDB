import type { MindooDB, MindooDoc } from "../../types";
import type { MindooDBAppBooleanExpression } from "../../expressions/types";
import { VirtualView, type ViewDataSourceInfo } from "./VirtualView";
import { VirtualViewColumn, VirtualViewColumnOptions } from "./VirtualViewColumn";
import { VirtualViewEntryData } from "./VirtualViewEntryData";
import { VirtualViewNavigator } from "./VirtualViewNavigator";
import type { ViewEntry } from "./ViewEntry";
import type { MergedViewNavigator, ViewNavigator } from "./ViewNavigator";
import { SqlViewNavigator } from "./sql/SqlViewNavigator";
import { SqlViewMergedNavigator } from "./sql/SqlViewMergedNavigator";
import { VirtualViewMergedNavigator, type MergedNavigatorOptions } from "./VirtualViewMergedNavigator";
import type { IVirtualViewDataProvider } from "./IVirtualViewDataProvider";
import { MindooDBVirtualViewDataProvider, MindooDBVirtualViewDataProviderOptions } from "./MindooDBVirtualViewDataProvider";
import type { IViewEntryAccessCheck } from "./IViewEntryAccessCheck";
import { AllowAllAccessCheck, CallbackAccessCheck } from "./IViewEntryAccessCheck";
import { createViewDataProvider } from "../createViewDataProvider";
import { analyzeExpressionRequirements } from "../../expressions/evaluateExpression";
import { VirtualViewFilingJoin, type FilingStoreSource } from "./VirtualViewFilingJoin";
import {
  CategorizationStyle,
  ColumnSorting,
  TotalMode,
  WithCategories,
  WithDocuments,
  DocumentFilterFunction,
} from "./types";

/** Per-database options for {@link VirtualViewBuilder.withDB}. */
export interface WithDBOptions {
  /**
   * Force materialized documents for this database instead of the summary
   * buffer — the escape hatch for views that need data the summary cannot
   * deliver (decrypted fields, uncovered fields, per-document JS
   * evaluation). Expensive by design; without it `build()` /
   * `buildAndUpdate()` pick the summary buffer whenever the view
   * definition allows it.
   */
  useFullDocuments?: boolean;

  /**
   * Copy every (non-underscore) document field into the view entries.
   * Implies the full-document path (see
   * {@link MindooDBVirtualViewDataProviderOptions}).
   */
  includeAllDocumentFields?: boolean;

  /**
   * Restrict this source to documents whose id matches this prefix or one
   * of these prefixes (boundary-aware: `"m_r3"` matches `m_r3` and
   * `m_r3_…`). On the document path non-matching documents are skipped
   * before they are loaded or decrypted; see `createViewDataProvider`.
   */
  idPrefix?: string | readonly string[];
}

/** A `withDB` source awaiting summary-vs-documents resolution at build time. */
interface PendingDbSource {
  origin: string;
  db: MindooDB;
  filter?: MindooDBAppBooleanExpression | DocumentFilterFunction;
  options?: WithDBOptions;
}

/**
 * Builder for creating VirtualView instances with a fluent API
 */
export class VirtualViewBuilder {
  private columns: VirtualViewColumn[] = [];
  private categorizationStyle: CategorizationStyle = CategorizationStyle.DOCUMENT_THEN_CATEGORY;
  private dataProviders: IVirtualViewDataProvider[] = [];
  /**
   * `withDB` sources are resolved lazily at build time: `build()` decides
   * summary-vs-documents per source (summary-first).
   */
  private pendingDbSources: PendingDbSource[] = [];
  /** Filing stores joined via `withFilingStore`, or null. */
  private filingJoin: VirtualViewFilingJoin | null = null;

  /**
   * Add a column to the view
   */
  addColumn(column: VirtualViewColumn): this {
    this.columns.push(column);
    return this;
  }

  /**
   * Add a column using options
   */
  addColumnFromOptions(options: VirtualViewColumnOptions): this {
    this.columns.push(new VirtualViewColumn(options));
    return this;
  }

  /**
   * Add a category column
   */
  addCategoryColumn(
    name: string,
    options?: Partial<Omit<VirtualViewColumnOptions, "name" | "isCategory">>
  ): this {
    this.columns.push(VirtualViewColumn.category(name, options));
    return this;
  }

  /**
   * Add a sorted column
   */
  addSortedColumn(
    name: string,
    sorting: ColumnSorting = ColumnSorting.ASCENDING,
    options?: Partial<Omit<VirtualViewColumnOptions, "name" | "sorting">>
  ): this {
    this.columns.push(VirtualViewColumn.sorted(name, sorting, options));
    return this;
  }

  /**
   * Add a display-only column
   */
  addDisplayColumn(
    name: string,
    options?: Partial<Omit<VirtualViewColumnOptions, "name">>
  ): this {
    this.columns.push(VirtualViewColumn.display(name, options));
    return this;
  }

  /**
   * Add a total column
   */
  addTotalColumn(
    name: string,
    totalMode: TotalMode,
    options?: Partial<Omit<VirtualViewColumnOptions, "name" | "totalMode">>
  ): this {
    this.columns.push(VirtualViewColumn.total(name, totalMode, options));
    return this;
  }

  /**
   * Set the categorization style
   */
  withCategorizationStyle(style: CategorizationStyle): this {
    this.categorizationStyle = style;
    return this;
  }

  /**
   * Add a MindooDB data provider
   */
  withMindooDB(options: MindooDBVirtualViewDataProviderOptions): this {
    this.dataProviders.push(new MindooDBVirtualViewDataProvider(options));
    return this;
  }

  /**
   * Add a MindooDB with simplified options.
   *
   * The data source is chosen at build time: `build()` / `buildAndUpdate()`
   * read from the document summary buffer whenever the view definition
   * allows it (declarative expression/field columns, expression or no
   * filter, all referenced fields covered by the summary configuration) —
   * the fastest indexing path, since no documents are materialized. They
   * fall back to materialized documents otherwise, or when
   * `options.useFullDocuments` is set.
   *
   * @param filter Either a declarative expression (summary-capable) or a
   *   JS function receiving the materialized document (forces the
   *   full-document path).
   */
  withDB(
    origin: string,
    db: MindooDB,
    filter?: MindooDBAppBooleanExpression | DocumentFilterFunction,
    options?: WithDBOptions
  ): this {
    this.pendingDbSources.push({ origin, db, filter, options });
    return this;
  }

  /**
   * Join a filing store into the view under `name`: column and filter
   * expressions can then use `folders(name)` (the folder ids the document
   * is filed in — typically a multi-value category) and
   * `inFolder(name, folderId?)` (a selection, AND-combined with the rest of
   * the filter). Filing lives in sidecar documents of the filing database
   * (see `db.filing(store)`); when filing changes, exactly the affected
   * documents are re-evaluated. References to databases that are not a
   * data source of this view are ignored.
   *
   * @param source `{ db, store }` (optionally `decryptionKeyId`) or a
   *   filing store obtained from `db.filing(store)`.
   */
  withFilingStore(name: string, source: FilingStoreSource): this {
    if (!this.filingJoin) {
      this.filingJoin = new VirtualViewFilingJoin();
    }
    this.filingJoin.add(name, source);
    return this;
  }

  /** Every filing store name the columns and filters reference. */
  private collectReferencedFilingStores(): Set<string> {
    const names = new Set<string>();
    const visit = (expression: Parameters<typeof analyzeExpressionRequirements>[0] | undefined) => {
      if (!expression) return;
      for (const name of analyzeExpressionRequirements(expression).filingStores) {
        names.add(name);
      }
    };
    for (const column of this.columns) {
      visit(column.expression);
    }
    for (const source of this.pendingDbSources) {
      if (source.filter && typeof source.filter !== "function") {
        visit(source.filter);
      }
    }
    return names;
  }

  /**
   * Add a custom data provider
   */
  withDataProvider(provider: IVirtualViewDataProvider): this {
    this.dataProviders.push(provider);
    return this;
  }

  /**
   * Build the VirtualView, resolving each `withDB` source summary-first:
   * the summary buffer is used whenever the view definition allows it,
   * materialized documents otherwise (or when `useFullDocuments` was set
   * for that source).
   *
   * Async because choosing the summary buffer requires loading the
   * (possibly synced) summary configuration.
   */
  async build(): Promise<VirtualView> {
    for (const name of this.collectReferencedFilingStores()) {
      if (name !== "*" && !this.filingJoin?.has(name)) {
        throw new Error(
          `The view uses folders("${name}") / inFolder("${name}"), but no filing store "${name}" was ` +
          `registered — add .withFilingStore("${name}", { db, store }).`
        );
      }
    }
    const providers = [...this.dataProviders];
    const dataSourceInfos = new Map<string, ViewDataSourceInfo>();
    for (const source of this.pendingDbSources) {
      const { provider, source: chosenSource, fallbackReasons } = await createViewDataProvider({
        origin: source.origin,
        db: source.db,
        columns: this.columns,
        filter: source.filter,
        useFullDocuments: source.options?.useFullDocuments,
        includeAllDocumentFields: source.options?.includeAllDocumentFields,
        idPrefix: source.options?.idPrefix,
      });
      providers.push(provider);
      dataSourceInfos.set(source.origin, { source: chosenSource, fallbackReasons });
    }
    const view = this.assembleView(providers);
    for (const [origin, info] of dataSourceInfos) {
      view.setDataSourceInfo(origin, info);
    }
    return view;
  }

  private assembleView(providers: IVirtualViewDataProvider[]): VirtualView {
    if (this.columns.length === 0) {
      throw new Error("At least one column is required");
    }

    const view = new VirtualView(this.columns);
    view.setCategorizationStyle(this.categorizationStyle);
    view.setFilingJoin(this.filingJoin);

    for (const provider of providers) {
      provider.init(view);
      view.addDataProvider(provider);
    }

    return view;
  }

  /**
   * Build the VirtualView (summary-first, see `build`) and run the
   * initial update.
   */
  async buildAndUpdate(): Promise<VirtualView> {
    const view = await this.build();
    await view.update();
    return view;
  }
}

/**
 * Builder for creating VirtualViewNavigator instances
 */
export class VirtualViewNavigatorBuilder {
  private readonly view: VirtualView;
  private withCategories: WithCategories = WithCategories.YES;
  private withDocuments: WithDocuments = WithDocuments.YES;
  private accessCheck: IViewEntryAccessCheck | null = null;
  private dontShowEmptyCategories: boolean = false;
  private rootEntry: VirtualViewEntryData | null = null;
  /** For a view kept in SQLite: where to start (resolved by the navigator). */
  private sqlRoot: { categoryParts?: unknown[]; entry?: ViewEntry } | null = null;

  constructor(view: VirtualView) {
    this.view = view;
  }

  /**
   * Include only categories (no documents)
   */
  categoriesOnly(): this {
    this.withCategories = WithCategories.YES;
    this.withDocuments = WithDocuments.NO;
    return this;
  }

  /**
   * Include only documents (no categories)
   */
  documentsOnly(): this {
    this.withCategories = WithCategories.NO;
    this.withDocuments = WithDocuments.YES;
    return this;
  }

  /**
   * Don't show empty categories
   */
  hideEmptyCategories(): this {
    this.dontShowEmptyCategories = true;
    return this;
  }

  /**
   * Set a custom access check
   */
  withAccessCheck(check: IViewEntryAccessCheck): this {
    this.accessCheck = check;
    return this;
  }

  /**
   * Set a callback-based access check
   */
  withAccessCallback(callback: (entry: ViewEntry) => boolean): this {
    this.accessCheck = new CallbackAccessCheck(callback);
    return this;
  }

  /**
   * Start navigation from a specific category
   */
  fromCategory(categoryPath: string): this {
    if (this.view.isSqlBacked()) {
      this.sqlRoot = { categoryParts: categoryPath.split("\\") };
      return this;
    }
    // Navigate to category by path (e.g., "Sales\\2024")
    const root = this.view.getRoot();
    const parts = categoryPath.split("\\");
    
    let current = root;
    for (const part of parts) {
      const children = current.getChildCategories();
      const match = children.find(c => {
        const catValue = c.getCategoryValue();
        return catValue !== null && String(catValue) === part;
      });
      
      if (!match) {
        // Category not found - will start from root
        break;
      }
      current = match;
    }
    
    this.rootEntry = current;
    return this;
  }

  /**
   * Start navigation from a specific entry
   */
  fromEntry(entry: ViewEntry): this {
    if (this.view.isSqlBacked()) {
      this.sqlRoot = { entry };
      return this;
    }
    if (!(entry instanceof VirtualViewEntryData)) {
      throw new Error("fromEntry: the entry is not a node of this view's tree");
    }
    this.rootEntry = entry;
    return this;
  }

  /**
   * Build the navigator
   */
  build(): VirtualViewNavigator {
    const sqlIndex = this.view.getSqlIndex();
    if (sqlIndex) {
      throw new Error("This view is kept in SQLite: use buildNavigator()");
    }
    const topEntry = this.rootEntry ?? this.view.getRoot();
    
    return new VirtualViewNavigator(
      this.view,
      topEntry,
      this.withCategories,
      this.withDocuments,
      this.accessCheck,
      this.dontShowEmptyCategories
    );
  }

  /**
   * The navigator for the view: in memory (VirtualViewNavigator) or, for a
   * view kept in SQLite, a SqlViewNavigator. Both have the methods of
   * {@link ViewNavigator}.
   */
  buildNavigator(): ViewNavigator {
    const sqlIndex = this.view.getSqlIndex();
    if (!sqlIndex) {
      return this.build();
    }
    return new SqlViewNavigator(sqlIndex, sqlIndex.getExecutor(), {
      withCategories: this.withCategories === WithCategories.YES,
      withDocuments: this.withDocuments === WithDocuments.YES,
      accessCheck: this.accessCheck,
      dontShowEmptyCategories: this.dontShowEmptyCategories,
      rootCategoryParts: this.sqlRoot?.categoryParts,
      rootEntry: this.sqlRoot?.entry,
    });
  }
}

/**
 * Factory for creating VirtualView instances
 */
export class VirtualViewFactory {
  /**
   * Create a new VirtualView builder
   */
  static createView(): VirtualViewBuilder {
    return new VirtualViewBuilder();
  }

  /**
   * Create a VirtualView with columns directly
   */
  static createViewWithColumns(columns: VirtualViewColumn[]): VirtualView {
    return new VirtualView(columns);
  }

  /**
   * Create a navigator builder for a view
   */
  static createNavigator(view: VirtualView): VirtualViewNavigatorBuilder {
    return new VirtualViewNavigatorBuilder(view);
  }

  /**
   * Create a navigator that reads the documents of several categories as
   * one sorted, de-duplicated list (k-way merge over the document sort
   * columns) — e.g. the inbox folders of several accounts from one
   * "mail by folder" view. Each path is a category-value path from the
   * top, like `["acc1/inbox"]`; paths that do not exist are ignored.
   */
  static createMergedNavigator(
    view: VirtualView,
    rootCategoryPaths: unknown[][],
    options?: MergedNavigatorOptions
  ): VirtualViewMergedNavigator {
    if (view.isSqlBacked()) {
      throw new Error("This view is kept in SQLite: use createMergedViewNavigator()");
    }
    return new VirtualViewMergedNavigator(view, rootCategoryPaths, options);
  }

  /**
   * Like {@link createMergedNavigator}, for a view in memory or kept in
   * SQLite: the cursor methods both merged navigators have
   * ({@link MergedViewNavigator}).
   */
  static createMergedViewNavigator(
    view: VirtualView,
    rootCategoryPaths: unknown[][],
    options?: { accessCheck?: (entry: ViewEntry) => boolean },
  ): MergedViewNavigator {
    const sqlIndex = view.getSqlIndex();
    if (sqlIndex) {
      return new SqlViewMergedNavigator(sqlIndex, sqlIndex.getExecutor(), rootCategoryPaths, options);
    }
    return new VirtualViewMergedNavigator(
      view,
      rootCategoryPaths,
      options?.accessCheck ? { accessCheck: options.accessCheck as (entry: VirtualViewEntryData) => boolean } : undefined,
    );
  }

  /**
   * Create a simple navigator for a view (all categories and documents)
   */
  static createSimpleNavigator(view: VirtualView): VirtualViewNavigator {
    return new VirtualViewNavigatorBuilder(view).build();
  }
}
