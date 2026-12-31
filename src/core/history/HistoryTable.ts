/**
 * Storage of the history index (docs/history-index.md): the versions of
 * every indexed document, and the same data as one span per field and
 * value, for the temporal queries.
 *
 * Two implementations with the same contract: {@link SqliteHistoryTable}
 * (compact tables in the device's encrypted SQLite database, attached to the
 * cache store with {@link withHistoryTable}) and {@link MemoryHistoryTable}
 * (hosts without SQLite; rebuilt in every session).
 */
import type { SqliteExecutor, SqliteValue } from "../appendonlystores/sqlite/SqliteDriver";
import { migrateSchema } from "../appendonlystores/sqlite/sqliteSchema";
import { listCacheIds, putCacheRecords, type LocalCacheRecord, type LocalCacheStore } from "../cache/LocalCacheStore";
import { canonicalJson } from "../query/compareAt";
import type { HistoryAgent, HistoryDocument, HistoryRunRecord, HistoryVersion } from "./types";

/** One field's value over a time span (derived from adjacent versions). */
export interface HistorySpan {
  /** Index of the field in the index's field list. */
  field: number;
  from: number;
  to: number | null;
  value: unknown;
  author: string | null;
  /**
   * The span of the same field this one directly follows (its `to` is this
   * span's `from`), or `null` when the field got a value here for the first
   * time (document created or undeleted, field set). Transitions and change
   * counts read it without a self-join.
   */
  previous?: { from: number; value: unknown } | null;
  /** The agent behind the change that set the value (from its version). */
  agent?: HistoryAgent;
}

/** Sizes of one history key. */
export interface HistoryTableStats {
  docs: number;
  versions: number;
  /** Field spans. */
  rows: number;
  sizeBytes: number | null;
}

export interface HistoryTable {
  readonly storage: "sqlite" | "memory";
  /** The meta record (cursor, config fingerprint, …) and the fields of the rows. */
  readMeta(historyKey: string): Promise<{ metaJson: string; fields: string[] } | null>;
  /** Drop every row of the key and start over with these fields. */
  reset(historyKey: string, fields: string[], metaJson: string): Promise<void>;
  /**
   * Replace the rows of `docs` (all versions of each) and remove those of
   * `removeDocIds`, then store `metaJson`, in one transaction.
   */
  writeDocuments(historyKey: string, docs: HistoryDocument[], removeDocIds: string[], metaJson: string): Promise<void>;
  /** The stored versions of one document, or `null`. */
  readDocument(historyKey: string, docId: string): Promise<HistoryDocument | null>;
  /** Up to `limit` documents ordered by id, after `afterDocId` (`null` = from the start). */
  readDocuments(historyKey: string, afterDocId: string | null, limit: number): Promise<HistoryDocument[]>;
  /** Remove the versions and spans that ended at or before `cutoff`. */
  pruneEndedBefore(historyKey: string, cutoff: number): Promise<void>;
  /** Counts; with `withSize` also the bytes (SQLite `dbstat`, a pass over the whole file). */
  stats(historyKey: string, options?: { withSize?: boolean }): Promise<HistoryTableStats>;
  /** Remove the key with all its rows. */
  clear(historyKey: string): Promise<void>;
  clearAll(): Promise<void>;
}

/**
 * The field spans of a document's versions: a span runs while the value
 * stays equal over adjacent versions; a gap (deleted document) ends it.
 */
export function versionsToSpans(fieldCount: number, versions: readonly HistoryVersion[]): HistorySpan[] {
  const spans: HistorySpan[] = [];
  for (let field = 0; field < fieldCount; field++) {
    let open: HistorySpan | null = null;
    let openKey = "";
    let previousTo: number | null | undefined;
    for (const version of versions) {
      const value = version.values[field];
      const key = value === undefined ? "" : canonicalJson(value);
      const adjacent = open !== null && previousTo === version.from;
      let before: { from: number; value: unknown } | null = null;
      if (open && (!adjacent || key !== openKey)) {
        open.to = adjacent ? version.from : previousTo ?? null;
        if (adjacent) before = { from: open.from, value: open.value };
        open = null;
      }
      if (!open && value !== undefined) {
        open = { field, from: version.from, to: null, value, author: version.author, previous: before, ...(version.agent ? { agent: version.agent } : {}) };
        openKey = key;
        spans.push(open);
      }
      previousTo = version.to;
    }
    if (open) open.to = previousTo ?? null;
  }
  return spans;
}

/**
 * Dictionary text of an agent attribution without its run id (few distinct
 * values: channel, app, tool, model, confirmed); the run id is stored as its
 * own dictionary number (`r:<runId>`, shared with the run index).
 */
export function agentText(agent: HistoryAgent): string {
  const { runId: _runId, ...label } = agent;
  return `g:${canonicalJson(label)}`;
}

/** The agent of a row from its two dictionary numbers. */
export function decodeAgent(label: unknown, run: unknown, dict: Map<number, string>): HistoryAgent | undefined {
  if (label === null || label === undefined) return undefined;
  const agent = JSON.parse((dict.get(Number(label)) ?? "g:{}").slice(2)) as HistoryAgent;
  if (run !== null && run !== undefined) agent.runId = (dict.get(Number(run)) ?? "r:").slice(2);
  return agent;
}

/** The run index row's details (everything but run key, document, times and author). */
function encodeRunInfo(run: HistoryRunRecord): string {
  return JSON.stringify({
    v: run.via,
    ...(run.app ? { a: run.app } : {}),
    ...(run.model ? { m: run.model } : {}),
    t: run.tools,
    f: run.fields,
    n: run.entries,
    ...(run.confirmed ? { c: 1 } : {}),
  });
}

/** A run index row back as a record. */
export function decodeRunInfo(run: string, from: number, to: number, author: string | null, info: string): HistoryRunRecord {
  const raw = JSON.parse(info) as { v: string; a?: string; m?: string; t: string[]; f: string[]; n: number; c?: number };
  return {
    run,
    // Run keys of changes without a run id start with "~" (`~<entry id>`).
    runId: run.startsWith("~") ? null : run,
    from,
    to,
    author,
    via: raw.v,
    ...(raw.a ? { app: raw.a } : {}),
    ...(raw.m ? { model: raw.m } : {}),
    tools: raw.t ?? [],
    fields: raw.f ?? [],
    entries: raw.n ?? 0,
    confirmed: raw.c === 1,
  };
}

/** A {@link LocalCacheStore} that also offers a {@link HistoryTable}. */
export interface HistoryCapableCacheStore extends LocalCacheStore {
  getHistoryTable(): HistoryTable | null;
}

export function getHistoryTable(store: LocalCacheStore | null | undefined): HistoryTable | null {
  const capable = store as Partial<HistoryCapableCacheStore> | null | undefined;
  return typeof capable?.getHistoryTable === "function" ? capable.getHistoryTable() : null;
}

/**
 * Adds a {@link HistoryTable} to a cache store (the other tables of `store`,
 * summary, full-text, doc state, are kept).
 */
export function withHistoryTable(store: LocalCacheStore, table: HistoryTable): HistoryCapableCacheStore {
  const passthrough: Record<string, unknown> = {};
  for (const getter of ["getSummaryTable", "getFulltextTable", "getDocStateTable"]) {
    const fn = (store as unknown as Record<string, unknown>)[getter];
    if (typeof fn === "function") passthrough[getter] = () => (fn as () => unknown).call(store);
  }
  return {
    get: (type, id) => store.get(type, id),
    getMany: (type, ids) => store.getMany(type, ids),
    put: (type, id, value) => store.put(type, id, value),
    putMany: (records: LocalCacheRecord[]) => putCacheRecords(store, records),
    delete: (type, id) => store.delete(type, id),
    list: (type) => store.list(type),
    listPrefix: (type: string, prefix: string) => listCacheIds(store, type, prefix),
    clear: async () => {
      await store.clear();
      await table.clearAll();
    },
    ...passthrough,
    getHistoryTable: () => table,
  } as HistoryCapableCacheStore;
}

// ---------------------------------------------------------------------------
// Memory
// ---------------------------------------------------------------------------

interface MemoryKey {
  fields: string[];
  metaJson: string;
  docs: Map<string, HistoryDocument>;
}

/** {@link HistoryTable} in memory (hosts without SQLite, tests). */
export class MemoryHistoryTable implements HistoryTable {
  readonly storage = "memory" as const;
  private readonly keys = new Map<string, MemoryKey>();

  async readMeta(historyKey: string): Promise<{ metaJson: string; fields: string[] } | null> {
    const entry = this.keys.get(historyKey);
    return entry ? { metaJson: entry.metaJson, fields: entry.fields.slice() } : null;
  }

  async reset(historyKey: string, fields: string[], metaJson: string): Promise<void> {
    this.keys.set(historyKey, { fields: fields.slice(), metaJson, docs: new Map() });
  }

  async writeDocuments(historyKey: string, docs: HistoryDocument[], removeDocIds: string[], metaJson: string): Promise<void> {
    const entry = this.keys.get(historyKey);
    if (!entry) throw new Error(`History key ${historyKey} was not reset`);
    for (const docId of removeDocIds) entry.docs.delete(docId);
    for (const doc of docs) {
      if (doc.versions.length === 0 && (doc.runs?.length ?? 0) === 0) entry.docs.delete(doc.docId);
      else entry.docs.set(doc.docId, { docId: doc.docId, keyId: doc.keyId, versions: doc.versions.map((v) => ({ ...v, values: v.values.slice() })), runs: (doc.runs ?? []).map((r) => ({ ...r })) });
    }
    entry.metaJson = metaJson;
  }

  async readDocument(historyKey: string, docId: string): Promise<HistoryDocument | null> {
    const doc = this.keys.get(historyKey)?.docs.get(docId);
    return doc ? { docId, keyId: doc.keyId, versions: doc.versions.map((v) => ({ ...v, values: v.values.slice() })), runs: (doc.runs ?? []).map((r) => ({ ...r })) } : null;
  }

  async readDocuments(historyKey: string, afterDocId: string | null, limit: number): Promise<HistoryDocument[]> {
    const entry = this.keys.get(historyKey);
    if (!entry) return [];
    const ids = [...entry.docs.keys()].filter((id) => afterDocId === null || id > afterDocId).sort().slice(0, limit);
    return Promise.all(ids.map(async (id) => (await this.readDocument(historyKey, id))!));
  }

  async pruneEndedBefore(historyKey: string, cutoff: number): Promise<void> {
    const entry = this.keys.get(historyKey);
    if (!entry) return;
    for (const [docId, doc] of entry.docs) {
      const kept = doc.versions.filter((version) => version.to === null || version.to > cutoff);
      doc.runs = (doc.runs ?? []).filter((run) => run.to > cutoff);
      if (kept.length === 0 && doc.runs.length === 0) entry.docs.delete(docId);
      else doc.versions = kept;
    }
  }

  async stats(historyKey: string): Promise<HistoryTableStats> {
    const entry = this.keys.get(historyKey);
    if (!entry) return { docs: 0, versions: 0, rows: 0, sizeBytes: null };
    let versions = 0;
    let rows = 0;
    for (const doc of entry.docs.values()) {
      versions += doc.versions.length;
      rows += versionsToSpans(entry.fields.length, doc.versions).length;
    }
    return { docs: entry.docs.size, versions, rows, sizeBytes: null };
  }

  async clear(historyKey: string): Promise<void> {
    this.keys.delete(historyKey);
  }

  async clearAll(): Promise<void> {
    this.keys.clear();
  }

  /** All documents of a key (the JS query path reads them). @internal */
  documents(historyKey: string): { fields: string[]; docs: Iterable<HistoryDocument> } | null {
    const entry = this.keys.get(historyKey);
    return entry ? { fields: entry.fields, docs: entry.docs.values() } : null;
  }
}

// ---------------------------------------------------------------------------
// SQLite
// ---------------------------------------------------------------------------

export interface SqliteHistoryTableOptions {
  /** Prefix for the table names, so the tables can share a database. */
  tablePrefix?: string;
  /** See `SqlBackendOptions.explicitTransactions`. */
  explicitTransactions?: boolean;
}

/** Field ids are `<key number> * FIELD_ID_STRIDE + <field index>`: the key is part of every row's primary key. */
export const FIELD_ID_STRIDE = 64;

/**
 * {@link HistoryTable} on SQLite, in the compact layout measured in the
 * prototype (concept §7a): documents, field values and authors are numbers
 * from dictionaries, and the span table has no rowid.
 *
 * - `hist_key`: one row per history key (its number, fields, meta record).
 * - `hist_doc`: document ids (and key ids) of a history key, as numbers.
 * - `hist_dict`: JSON values and author keys, as numbers.
 * - `hist_field`: one row per field and value span: `f` (key and field),
 *   `valid_from`, `d` (document) are the primary key; numbers are kept in
 *   `num`, every other value as a dictionary number in `v`.
 * - `hist_ver_<key>`: one row per version, a column pair per field
 *   (`n<i>` number, `v<i>` dictionary value), for trends in one pass.
 *
 * Like the summary table, the rows are plaintext: the tables belong in an
 * encrypted database (SQLCipher) on devices.
 */
export class SqliteHistoryTable implements HistoryTable {
  readonly storage = "sqlite" as const;
  private readonly prefix: string;
  private readonly explicitTransactions: boolean;
  private initialized: Promise<void> | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  /** Dictionary numbers per value (bounded; refilled from the table). */
  private dictCache = new Map<string, number>();
  private dictValues = new Map<number, string>();
  /** Longest merged run per history key (ms; -1: none), until the next write. */
  private longestRun = new Map<string, number>();
  /** Number and fields per history key. */
  private keyCache = new Map<string, { n: number; fields: string[] }>();

  constructor(
    readonly executor: SqliteExecutor,
    options: SqliteHistoryTableOptions = {},
  ) {
    this.prefix = options.tablePrefix ?? "";
    if (!/^[A-Za-z0-9_]*$/.test(this.prefix)) {
      throw new Error(`Invalid SQLite table prefix: ${this.prefix}`);
    }
    this.explicitTransactions = options.explicitTransactions !== false;
  }

  /** Table names, for the SQL of the query path. */
  get tables(): { field: string; doc: string; dict: string; key: string; run: string } {
    const p = this.prefix;
    return { field: `${p}hist_field`, doc: `${p}hist_doc`, dict: `${p}hist_dict`, key: `${p}hist_key`, run: `${p}hist_run` };
  }

  versionTable(keyNumber: number): string {
    return `${this.prefix}hist_ver_${keyNumber}`;
  }

  init(): Promise<void> {
    if (!this.initialized) this.initialized = this.createSchema();
    return this.initialized;
  }

  private createSchema(): Promise<void> {
    const p = this.prefix;
    return migrateSchema(this.executor, {
      prefix: p,
      component: "history",
      onIncompatible: "reset",
      drop: async (executor) => {
        const tables = await executor.all(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE ?`, [`${p}hist\\_%`]);
        for (const row of tables) {
          const name = String(row.name);
          if (name.startsWith(`${p}hist_`)) await executor.exec(`DROP TABLE IF EXISTS "${name}"`);
        }
      },
      steps: [
        {
          version: 1,
          run: async (executor) => {
            await executor.exec(`
CREATE TABLE IF NOT EXISTS ${p}hist_key (
  n INTEGER PRIMARY KEY,
  history_key TEXT NOT NULL UNIQUE,
  fields TEXT NOT NULL,
  meta_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ${p}hist_doc (
  n INTEGER PRIMARY KEY,
  k INTEGER NOT NULL,
  doc_id TEXT NOT NULL,
  key_id TEXT,
  UNIQUE (k, doc_id)
);
CREATE TABLE IF NOT EXISTS ${p}hist_dict (
  n INTEGER PRIMARY KEY,
  v TEXT NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS ${p}hist_field (
  f INTEGER NOT NULL,
  valid_from INTEGER NOT NULL,
  d INTEGER NOT NULL,
  valid_to INTEGER,
  v INTEGER,
  num REAL,
  author INTEGER,
  PRIMARY KEY (f, valid_from, d)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS ${p}hist_field_doc ON ${p}hist_field (d, f, valid_from);
`);
          },
        },
        {
          // The previous span per row (pv/pnum: its value, pdur: its length,
          // NULL: no previous span), so transitions and change counts need
          // no self-join. Rows of version 1 lack it: start over (a rebuild).
          version: 2,
          run: async (executor) => {
            const tables = await executor.all(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE ?`, [`${p}hist_ver_%`]);
            for (const row of tables) {
              const name = String(row.name);
              if (name.startsWith(`${p}hist_ver_`)) await executor.exec(`DROP TABLE IF EXISTS "${name}"`);
            }
            await executor.exec(`
DELETE FROM ${p}hist_key;
DELETE FROM ${p}hist_doc;
DROP TABLE IF EXISTS ${p}hist_field;
CREATE TABLE ${p}hist_field (
  f INTEGER NOT NULL,
  valid_from INTEGER NOT NULL,
  d INTEGER NOT NULL,
  valid_to INTEGER,
  v INTEGER,
  num REAL,
  author INTEGER,
  pv INTEGER,
  pnum REAL,
  pdur INTEGER,
  PRIMARY KEY (f, valid_from, d)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS ${p}hist_field_doc ON ${p}hist_field (d, f, valid_from);
`);
          },
        },
        {
          // Version tables gain `run_from` (merged changes): start over (a rebuild).
          version: 3,
          run: async (executor) => {
            const tables = await executor.all(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE ?`, [`${p}hist_ver_%`]);
            for (const row of tables) {
              const name = String(row.name);
              if (name.startsWith(`${p}hist_ver_`)) await executor.exec(`DROP TABLE IF EXISTS "${name}"`);
            }
            await executor.exec(`DELETE FROM ${p}hist_key; DELETE FROM ${p}hist_doc; DELETE FROM ${p}hist_field;`);
          },
        },
        {
          // Agent attribution per row (`agent`: a dictionary number, NULL for
          // user changes) and the run index (`hist_run`): start over (a rebuild).
          version: 4,
          run: async (executor) => {
            const tables = await executor.all(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE ?`, [`${p}hist_ver_%`]);
            for (const row of tables) {
              const name = String(row.name);
              if (name.startsWith(`${p}hist_ver_`)) await executor.exec(`DROP TABLE IF EXISTS "${name}"`);
            }
            await executor.exec(`
DELETE FROM ${p}hist_key;
DELETE FROM ${p}hist_doc;
DROP TABLE IF EXISTS ${p}hist_field;
CREATE TABLE ${p}hist_field (
  f INTEGER NOT NULL,
  valid_from INTEGER NOT NULL,
  d INTEGER NOT NULL,
  valid_to INTEGER,
  v INTEGER,
  num REAL,
  author INTEGER,
  pv INTEGER,
  pnum REAL,
  pdur INTEGER,
  agent INTEGER,
  agent_run INTEGER,
  PRIMARY KEY (f, valid_from, d)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS ${p}hist_field_doc ON ${p}hist_field (d, f, valid_from);
CREATE TABLE IF NOT EXISTS ${p}hist_run (
  k INTEGER NOT NULL,
  run INTEGER NOT NULL,
  d INTEGER NOT NULL,
  started INTEGER NOT NULL,
  ended INTEGER NOT NULL,
  author INTEGER,
  info TEXT NOT NULL,
  PRIMARY KEY (k, run, d)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS ${p}hist_run_ended ON ${p}hist_run (k, ended);
CREATE INDEX IF NOT EXISTS ${p}hist_run_doc ON ${p}hist_run (d);
`);
          },
        },
      ],
    });
  }

  /** Runs `work` after every earlier call settled (one writer at a time). */
  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async transaction<T>(work: () => Promise<T>): Promise<T> {
    if (this.explicitTransactions) await this.executor.exec("BEGIN IMMEDIATE");
    try {
      const result = await work();
      if (this.explicitTransactions) await this.executor.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.explicitTransactions) await this.executor.exec("ROLLBACK").catch(() => undefined);
      throw error;
    }
  }

  /** Number and fields of a key, or `null`. */
  async keyInfo(historyKey: string): Promise<{ n: number; fields: string[] } | null> {
    const cached = this.keyCache.get(historyKey);
    if (cached) return cached;
    await this.init();
    const row = await this.executor.get(`SELECT n, fields FROM ${this.prefix}hist_key WHERE history_key = ?`, [historyKey]);
    if (!row) return null;
    const info = { n: Number(row.n), fields: JSON.parse(String(row.fields)) as string[] };
    this.keyCache.set(historyKey, info);
    return info;
  }

  async readMeta(historyKey: string): Promise<{ metaJson: string; fields: string[] } | null> {
    await this.init();
    return this.enqueue(async () => {
      const row = await this.executor.get(`SELECT fields, meta_json FROM ${this.prefix}hist_key WHERE history_key = ?`, [historyKey]);
      return row ? { metaJson: String(row.meta_json), fields: JSON.parse(String(row.fields)) as string[] } : null;
    });
  }

  private versionColumns(fieldCount: number): string[] {
    const columns: string[] = [];
    for (let i = 0; i < fieldCount; i++) columns.push(`n${i}`, `v${i}`);
    return columns;
  }

  async reset(historyKey: string, fields: string[], metaJson: string): Promise<void> {
    await this.init();
    await this.enqueue(() =>
      this.transaction(async () => {
        await this.dropKeyRows(historyKey);
        await this.executor.run(
          `INSERT INTO ${this.prefix}hist_key (history_key, fields, meta_json) VALUES (?, ?, ?)`,
          [historyKey, JSON.stringify(fields), metaJson],
        );
        const row = await this.executor.get(`SELECT n FROM ${this.prefix}hist_key WHERE history_key = ?`, [historyKey]);
        const n = Number(row!.n);
        const columns = this.versionColumns(fields.length).map((c) => `${c} ${c.startsWith("n") ? "REAL" : "INTEGER"}`);
        await this.executor.exec(
          `CREATE TABLE ${this.versionTable(n)} (d INTEGER NOT NULL, valid_from INTEGER NOT NULL, valid_to INTEGER, author INTEGER, run_from INTEGER, agent INTEGER, agent_run INTEGER` +
            (columns.length > 0 ? `, ${columns.join(", ")}` : "") +
            `, PRIMARY KEY (d, valid_from)) WITHOUT ROWID`,
        );
        // Small: only versions after merged changes (asOf finds the documents to replay).
        await this.executor.exec(`CREATE INDEX ${this.versionTable(n)}_run ON ${this.versionTable(n)} (valid_from, run_from) WHERE run_from IS NOT NULL`);
        this.keyCache.set(historyKey, { n, fields: fields.slice() });
      }),
    );
  }

  /** Deletes every row of a key and the key itself (inside a transaction). */
  private async dropKeyRows(historyKey: string): Promise<void> {
    const p = this.prefix;
    const row = await this.executor.get(`SELECT n FROM ${p}hist_key WHERE history_key = ?`, [historyKey]);
    this.keyCache.delete(historyKey);
    this.longestRun.delete(historyKey);
    if (!row) return;
    const n = Number(row.n);
    await this.executor.run(`DELETE FROM ${p}hist_field WHERE f >= ? AND f < ?`, [n * FIELD_ID_STRIDE, (n + 1) * FIELD_ID_STRIDE]);
    await this.executor.run(`DELETE FROM ${p}hist_doc WHERE k = ?`, [n]);
    await this.executor.run(`DELETE FROM ${p}hist_run WHERE k = ?`, [n]);
    await this.executor.exec(`DROP TABLE IF EXISTS ${this.versionTable(n)}`);
    await this.executor.run(`DELETE FROM ${p}hist_key WHERE n = ?`, [n]);
  }

  /** Dictionary numbers of `values` (JSON texts), adding the missing ones. */
  private async dictIds(values: Iterable<string>): Promise<void> {
    const missing: string[] = [];
    for (const value of values) if (!this.dictCache.has(value)) missing.push(value);
    if (missing.length === 0) return;
    if (this.dictCache.size + missing.length > 200_000) {
      this.dictCache.clear();
      this.dictValues.clear();
    }
    const unique = [...new Set(missing)];
    for (let i = 0; i < unique.length; i += 400) {
      const chunk = unique.slice(i, i + 400);
      await this.executor.run(
        `INSERT OR IGNORE INTO ${this.prefix}hist_dict (v) VALUES ${chunk.map(() => "(?)").join(", ")}`,
        chunk,
      );
      const rows = await this.executor.all(
        `SELECT n, v FROM ${this.prefix}hist_dict WHERE v IN (${chunk.map(() => "?").join(", ")})`,
        chunk,
      );
      for (const row of rows) {
        this.dictCache.set(String(row.v), Number(row.n));
        this.dictValues.set(Number(row.n), String(row.v));
      }
    }
  }

  /** Values of dictionary numbers (JSON texts or `a:<author>`). */
  async dictLookup(ids: Iterable<number>): Promise<Map<number, string>> {
    await this.init();
    const out = new Map<number, string>();
    const missing: number[] = [];
    for (const id of ids) {
      const value = this.dictValues.get(id);
      if (value !== undefined) out.set(id, value);
      else missing.push(id);
    }
    const unique = [...new Set(missing)];
    for (let i = 0; i < unique.length; i += 400) {
      const chunk = unique.slice(i, i + 400);
      const rows = await this.executor.all(`SELECT n, v FROM ${this.prefix}hist_dict WHERE n IN (${chunk.map(() => "?").join(", ")})`, chunk);
      for (const row of rows) {
        out.set(Number(row.n), String(row.v));
        this.dictValues.set(Number(row.n), String(row.v));
      }
    }
    return out;
  }

  /** `[num, dict text]` of a value: numbers in the number column, everything else as JSON. */
  private static encodeValue(value: unknown): [number | null, string | null] {
    if (value === undefined) return [null, null];
    if (typeof value === "number" && Number.isFinite(value)) return [value, null];
    return [null, canonicalJson(value)];
  }

  async writeDocuments(historyKey: string, docs: HistoryDocument[], removeDocIds: string[], metaJson: string): Promise<void> {
    await this.init();
    this.longestRun.delete(historyKey);
    const info = await this.keyInfo(historyKey);
    if (!info) throw new Error(`History key ${historyKey} was not reset`);
    const p = this.prefix;
    const fieldCount = info.fields.length;
    // Encode outside the transaction.
    const prepared = docs.map((doc) => ({ doc, spans: versionsToSpans(fieldCount, doc.versions) }));
    const texts = new Set<string>();
    for (const { doc, spans } of prepared) {
      for (const span of spans) {
        const [, text] = SqliteHistoryTable.encodeValue(span.value);
        if (text !== null) texts.add(text);
        if (span.previous) {
          const [, previousText] = SqliteHistoryTable.encodeValue(span.previous.value);
          if (previousText !== null) texts.add(previousText);
        }
        if (span.author) texts.add(`a:${span.author}`);
      }
      for (const run of doc.runs ?? []) {
        texts.add(`r:${run.run}`);
        if (run.author) texts.add(`a:${run.author}`);
      }
      for (const version of doc.versions) {
        if (version.agent) {
          texts.add(agentText(version.agent));
          if (version.agent.runId) texts.add(`r:${version.agent.runId}`);
        }
        if (version.author) texts.add(`a:${version.author}`);
        for (const value of version.values) {
          const [, text] = SqliteHistoryTable.encodeValue(value);
          if (text !== null) texts.add(text);
        }
      }
    }
    await this.enqueue(() =>
      this.transaction(async () => {
        await this.dictIds(texts);
        const docNumbers = await this.docNumbers(info.n, [...removeDocIds, ...docs.map((doc) => doc.docId)], docs);
        const verTable = this.versionTable(info.n);
        // Old rows of every document written or removed.
        const touched = [...docNumbers.values()];
        for (let i = 0; i < touched.length; i += 400) {
          const chunk = touched.slice(i, i + 400);
          const list = chunk.map(() => "?").join(", ");
          await this.executor.run(`DELETE FROM ${p}hist_field WHERE d IN (${list})`, chunk);
          await this.executor.run(`DELETE FROM ${verTable} WHERE d IN (${list})`, chunk);
          await this.executor.run(`DELETE FROM ${p}hist_run WHERE d IN (${list})`, chunk);
        }
        for (const docId of removeDocIds) {
          if (docs.some((doc) => doc.docId === docId && (doc.versions.length > 0 || (doc.runs?.length ?? 0) > 0))) continue;
          await this.executor.run(`DELETE FROM ${p}hist_doc WHERE k = ? AND doc_id = ?`, [info.n, docId]);
        }
        const author = (pem: string | null) => (pem ? this.dictCache.get(`a:${pem}`)! : null);
        const fieldRows: SqliteValue[][] = [];
        const versionRows: SqliteValue[][] = [];
        const runRows: SqliteValue[][] = [];
        const agent = (value: HistoryAgent | undefined) => (value ? this.dictCache.get(agentText(value))! : null);
        const agentRun = (value: HistoryAgent | undefined) => (value?.runId ? this.dictCache.get(`r:${value.runId}`)! : null);
        for (const { doc, spans } of prepared) {
          const d = docNumbers.get(doc.docId)!;
          for (const span of spans) {
            const [num, text] = SqliteHistoryTable.encodeValue(span.value);
            const before = span.previous ?? null;
            const [pnum, ptext] = before ? SqliteHistoryTable.encodeValue(before.value) : [null, null];
            fieldRows.push([
              info.n * FIELD_ID_STRIDE + span.field,
              span.from,
              d,
              span.to,
              text === null ? null : this.dictCache.get(text)!,
              num,
              author(span.author),
              ptext === null ? null : this.dictCache.get(ptext)!,
              pnum,
              before ? span.from - before.from : null,
              agent(span.agent),
              agentRun(span.agent),
            ]);
          }
          for (const version of doc.versions) {
            const row: SqliteValue[] = [d, version.from, version.to, author(version.author), version.runFrom ?? null, agent(version.agent), agentRun(version.agent)];
            for (let i = 0; i < fieldCount; i++) {
              const [num, text] = SqliteHistoryTable.encodeValue(version.values[i]);
              row.push(num, text === null ? null : this.dictCache.get(text)!);
            }
            versionRows.push(row);
          }
          for (const run of doc.runs ?? []) {
            runRows.push([info.n, this.dictCache.get(`r:${run.run}`)!, d, run.from, run.to, author(run.author), encodeRunInfo(run)]);
          }
        }
        await this.insertRows(`${p}hist_field (f, valid_from, d, valid_to, v, num, author, pv, pnum, pdur, agent, agent_run)`, 12, fieldRows);
        await this.insertRows(`${p}hist_run (k, run, d, started, ended, author, info)`, 7, runRows);
        const columns = ["d", "valid_from", "valid_to", "author", "run_from", "agent", "agent_run", ...this.versionColumns(fieldCount)];
        await this.insertRows(`${verTable} (${columns.join(", ")})`, columns.length, versionRows);
        await this.executor.run(`UPDATE ${p}hist_key SET meta_json = ? WHERE n = ?`, [metaJson, info.n]);
      }),
    );
  }

  private async insertRows(target: string, width: number, rows: SqliteValue[][]): Promise<void> {
    const perStatement = Math.max(1, Math.floor(900 / width));
    const placeholder = `(${new Array(width).fill("?").join(", ")})`;
    for (let i = 0; i < rows.length; i += perStatement) {
      const batch = rows.slice(i, i + perStatement);
      await this.executor.run(`INSERT INTO ${target} VALUES ${new Array(batch.length).fill(placeholder).join(", ")}`, batch.flat());
    }
  }

  /** Document numbers of `docIds`, created for the documents that have versions. */
  private async docNumbers(k: number, docIds: string[], docs: HistoryDocument[]): Promise<Map<string, number>> {
    const p = this.prefix;
    const out = new Map<string, number>();
    const unique = [...new Set(docIds)];
    for (let i = 0; i < unique.length; i += 400) {
      const chunk = unique.slice(i, i + 400);
      const rows = await this.executor.all(
        `SELECT n, doc_id FROM ${p}hist_doc WHERE k = ? AND doc_id IN (${chunk.map(() => "?").join(", ")})`,
        [k, ...chunk],
      );
      for (const row of rows) out.set(String(row.doc_id), Number(row.n));
    }
    const create = docs.filter((doc) => (doc.versions.length > 0 || (doc.runs?.length ?? 0) > 0) && !out.has(doc.docId));
    for (let i = 0; i < create.length; i += 300) {
      const chunk = create.slice(i, i + 300);
      await this.executor.run(
        `INSERT INTO ${p}hist_doc (k, doc_id, key_id) VALUES ${chunk.map(() => "(?, ?, ?)").join(", ")}`,
        chunk.flatMap((doc) => [k, doc.docId, doc.keyId]),
      );
      const rows = await this.executor.all(
        `SELECT n, doc_id FROM ${p}hist_doc WHERE k = ? AND doc_id IN (${chunk.map(() => "?").join(", ")})`,
        [k, ...chunk.map((doc) => doc.docId)],
      );
      for (const row of rows) out.set(String(row.doc_id), Number(row.n));
    }
    for (const doc of docs) {
      const n = out.get(doc.docId);
      if (n !== undefined && (doc.versions.length > 0 || (doc.runs?.length ?? 0) > 0)) {
        await this.executor.run(`UPDATE ${p}hist_doc SET key_id = ? WHERE n = ?`, [doc.keyId, n]);
      }
    }
    return out;
  }

  /** Decodes a stored value: the number column, else the dictionary JSON. */
  decode(num: unknown, v: unknown, dict: Map<number, string>): unknown {
    if (num !== null && num !== undefined) return Number(num);
    if (v === null || v === undefined) return undefined;
    const text = dict.get(Number(v));
    return text === undefined ? undefined : JSON.parse(text);
  }

  async readDocument(historyKey: string, docId: string): Promise<HistoryDocument | null> {
    await this.init();
    const info = await this.keyInfo(historyKey);
    if (!info) return null;
    return this.enqueue(async () => {
      const doc = await this.executor.get(`SELECT n, doc_id, key_id FROM ${this.prefix}hist_doc WHERE k = ? AND doc_id = ?`, [info.n, docId]);
      return doc ? (await this.decodeDocuments(info, [doc]))[0] : null;
    });
  }

  async readDocuments(historyKey: string, afterDocId: string | null, limit: number): Promise<HistoryDocument[]> {
    await this.init();
    const info = await this.keyInfo(historyKey);
    if (!info) return [];
    return this.enqueue(async () => {
      const docs = await this.executor.all(
        `SELECT n, doc_id, key_id FROM ${this.prefix}hist_doc WHERE k = ? AND doc_id > ? ORDER BY doc_id LIMIT ?`,
        [info.n, afterDocId ?? "", limit],
      );
      return this.decodeDocuments(info, docs);
    });
  }

  private async decodeDocuments(info: { n: number; fields: string[] }, docs: Record<string, unknown>[]): Promise<HistoryDocument[]> {
    if (docs.length === 0) return [];
    const numbers = docs.map((doc) => Number(doc.n));
    const rows: Record<string, unknown>[] = [];
    for (let i = 0; i < numbers.length; i += 400) {
      const chunk = numbers.slice(i, i + 400);
      rows.push(
        ...(await this.executor.all(
          `SELECT * FROM ${this.versionTable(info.n)} WHERE d IN (${chunk.map(() => "?").join(", ")}) ORDER BY d, valid_from`,
          chunk,
        )),
      );
    }
    const ids = new Set<number>();
    for (const row of rows) {
      if (row.author !== null) ids.add(Number(row.author));
      if (row.agent !== null && row.agent !== undefined) ids.add(Number(row.agent));
      if (row.agent_run !== null && row.agent_run !== undefined) ids.add(Number(row.agent_run));
      for (let i = 0; i < info.fields.length; i++) if (row[`v${i}`] !== null) ids.add(Number(row[`v${i}`]));
    }
    const dict = await this.dictLookup(ids);
    const byDoc = new Map<number, HistoryVersion[]>();
    for (const row of rows) {
      let list = byDoc.get(Number(row.d));
      if (!list) byDoc.set(Number(row.d), (list = []));
      list.push({
        from: Number(row.valid_from),
        to: row.valid_to === null ? null : Number(row.valid_to),
        author: row.author === null ? null : (dict.get(Number(row.author)) ?? "a:").slice(2),
        values: info.fields.map((_, i) => this.decode(row[`n${i}`], row[`v${i}`], dict)),
        ...(row.run_from === null || row.run_from === undefined ? {} : { runFrom: Number(row.run_from) }),
        ...(row.agent === null || row.agent === undefined ? {} : { agent: decodeAgent(row.agent, row.agent_run, dict)! }),
      });
    }
    // The documents' agent runs (run index).
    const runRows: Record<string, unknown>[] = [];
    for (let i = 0; i < numbers.length; i += 400) {
      const chunk = numbers.slice(i, i + 400);
      runRows.push(
        ...(await this.executor.all(
          `SELECT run, d, started, ended, author, info FROM ${this.prefix}hist_run WHERE k = ? AND d IN (${chunk.map(() => "?").join(", ")}) ORDER BY started`,
          [info.n, ...chunk],
        )),
      );
    }
    const runDict = await this.dictLookup(runRows.flatMap((row) => [Number(row.run), ...(row.author === null ? [] : [Number(row.author)])]));
    const runsByDoc = new Map<number, HistoryRunRecord[]>();
    for (const row of runRows) {
      let list = runsByDoc.get(Number(row.d));
      if (!list) runsByDoc.set(Number(row.d), (list = []));
      list.push(
        decodeRunInfo(
          (runDict.get(Number(row.run)) ?? "r:").slice(2),
          Number(row.started),
          Number(row.ended),
          row.author === null ? null : (runDict.get(Number(row.author)) ?? "a:").slice(2),
          String(row.info),
        ),
      );
    }
    return docs.map((doc) => ({
      docId: String(doc.doc_id),
      keyId: doc.key_id === null ? null : String(doc.key_id),
      versions: byDoc.get(Number(doc.n)) ?? [],
      runs: runsByDoc.get(Number(doc.n)) ?? [],
    }));
  }

  /** Documents with merged changes spanning `t` (`run_from < t <= valid_from`). */
  async docsWithRunAt(historyKey: string, t: number): Promise<string[]> {
    await this.init();
    const info = await this.keyInfo(historyKey);
    if (!info) return [];
    // Runs are short: only versions starting within the longest run after t
    // can span t, a small range of the partial index.
    let longest = this.longestRun.get(historyKey);
    if (longest === undefined) {
      const row = await this.executor.get(`SELECT MAX(valid_from - run_from) AS m FROM ${this.versionTable(info.n)} WHERE run_from IS NOT NULL`);
      longest = row?.m === null || row?.m === undefined ? -1 : Number(row.m);
      this.longestRun.set(historyKey, longest);
    }
    if (longest < 0) return [];
    const rows = await this.executor.all(
      `SELECT DISTINCT doc.doc_id FROM ${this.versionTable(info.n)} v JOIN ${this.prefix}hist_doc doc ON doc.n = v.d
        WHERE v.run_from IS NOT NULL AND v.valid_from >= ? AND v.valid_from <= ? AND v.run_from < ?`,
      [t, t + longest, t],
    );
    return rows.map((row) => String(row.doc_id));
  }

  async pruneEndedBefore(historyKey: string, cutoff: number): Promise<void> {
    const info = await this.keyInfo(historyKey);
    this.longestRun.delete(historyKey);
    if (!info) return;
    await this.enqueue(() =>
      this.transaction(async () => {
        await this.executor.run(
          `DELETE FROM ${this.prefix}hist_field WHERE f >= ? AND f < ? AND valid_to IS NOT NULL AND valid_to <= ?`,
          [info.n * FIELD_ID_STRIDE, (info.n + 1) * FIELD_ID_STRIDE, cutoff],
        );
        await this.executor.run(`DELETE FROM ${this.versionTable(info.n)} WHERE valid_to IS NOT NULL AND valid_to <= ?`, [cutoff]);
        await this.executor.run(`DELETE FROM ${this.prefix}hist_run WHERE k = ? AND ended <= ?`, [info.n, cutoff]);
        await this.executor.run(
          `DELETE FROM ${this.prefix}hist_doc WHERE k = ? AND NOT EXISTS (SELECT 1 FROM ${this.versionTable(info.n)} v WHERE v.d = ${this.prefix}hist_doc.n)
             AND NOT EXISTS (SELECT 1 FROM ${this.prefix}hist_run r WHERE r.d = ${this.prefix}hist_doc.n)`,
          [info.n],
        );
      }),
    );
  }

  async stats(historyKey: string, options: { withSize?: boolean } = {}): Promise<HistoryTableStats> {
    const info = await this.keyInfo(historyKey);
    if (!info) return { docs: 0, versions: 0, rows: 0, sizeBytes: null };
    return this.enqueue(async () => {
      const p = this.prefix;
      const docs = Number((await this.executor.get(`SELECT count(*) AS c FROM ${p}hist_doc WHERE k = ?`, [info.n]))?.c ?? 0);
      const versions = Number((await this.executor.get(`SELECT count(*) AS c FROM ${this.versionTable(info.n)}`))?.c ?? 0);
      const rows = Number(
        (await this.executor.get(`SELECT count(*) AS c FROM ${p}hist_field WHERE f >= ? AND f < ?`, [info.n * FIELD_ID_STRIDE, (info.n + 1) * FIELD_ID_STRIDE]))?.c ?? 0,
      );
      let sizeBytes: number | null = null;
      if (options.withSize) try {
        // Whole tables (shared by all keys), so exact only with one key; the
        // version table is this key's own.
        const sizes = await this.executor.all(`SELECT name, SUM(pgsize) AS bytes FROM dbstat GROUP BY name`);
        const own = new Set([`${p}hist_field`, `${p}hist_field_doc`, `${p}hist_doc`, `${p}hist_dict`, this.versionTable(info.n)]);
        sizeBytes = sizes.filter((row) => own.has(String(row.name)) || String(row.name).startsWith(`sqlite_autoindex_${p}hist_doc`) || String(row.name).startsWith(`sqlite_autoindex_${p}hist_dict`)).reduce((sum, row) => sum + Number(row.bytes), 0);
      } catch {
        // dbstat is not compiled into every SQLite build.
      }
      return { docs, versions, rows, sizeBytes };
    });
  }

  async clear(historyKey: string): Promise<void> {
    await this.init();
    await this.enqueue(() => this.transaction(() => this.dropKeyRows(historyKey)));
  }

  async clearAll(): Promise<void> {
    await this.init();
    await this.enqueue(async () => {
      const keys = await this.executor.all(`SELECT history_key FROM ${this.prefix}hist_key`);
      await this.transaction(async () => {
        for (const row of keys) await this.dropKeyRows(String(row.history_key));
        await this.executor.run(`DELETE FROM ${this.prefix}hist_dict`);
      });
      this.dictCache.clear();
      this.dictValues.clear();
    });
  }
}
