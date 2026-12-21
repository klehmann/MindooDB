/**
 * Builds and maintains the history index of one database
 * (docs/history-index.md).
 *
 * One metadata scan over the store finds the documents to (re)index; their
 * entries are fetched in batches and replayed in time order in the tenant's
 * materialization pool (task type "history": hash, signature, AES and
 * Automerge in the worker, the tracked field values after every point in
 * time come back). Trust (is the author a member, which keys, the
 * metadata-signature floor) is decided here, in the main thread, like for
 * the summary's bulk materialization. Deletion is derived from metadata
 * exactly like the database does it, so the index answers like a
 * time-travel instance: the state at t is the merge of every entry whose
 * time (author or trusted clock) lies before t.
 */
import type { MaterializationPool } from "../materialize/pool";
import type { HistoryEntryAttribution, MaterializeEntry, MaterializeResult, MaterializeTask } from "../materialize/materializeCore";
import type { ContentAddressedStore, StoreScanCursor } from "../appendonlystores/types";
import type { StoreEntry, StoreEntryMetadata } from "../types";
import type { Logger } from "../logging";
import { isProvisional } from "../storeEntryTime";
import { matchesAnyDocIdPrefix } from "../utils/idGeneration";
import { canonicalJson } from "../query/compareAt";
import type { HistoryTable } from "./HistoryTable";
import {
  historyConfigFingerprint,
  resolveHistoryConfig,
  type HistoryConfig,
  type HistoryDocument,
  type HistoryIndexStatus,
  type HistoryIndexUpdateOptions,
  type HistoryAgent,
  type HistoryRunRecord,
  type HistoryVersion,
  type ResolvedHistoryConfig,
} from "./types";

const REPLAY_TYPES = new Set(["doc_create", "doc_change", "doc_delete", "doc_undelete"]);
const TERMINAL_TYPES = new Set(["doc_delete", "doc_undelete"]);

/** Store entries per pool run. */
let BATCH_ENTRIES = 2000;

/** Smaller batches for tests (progress, abort). Returns the previous value. @internal */
export function setHistoryBatchEntriesForTesting(entries: number): number {
  const previous = BATCH_ENTRIES;
  BATCH_ENTRIES = Math.max(1, entries);
  return previous;
}
const PROGRESS_INTERVAL_MS = 500;

/** What the index needs of its database. */
export interface HistoryIndexHost {
  readonly store: ContentAddressedStore;
  readonly logger: Logger;
  /** Key of this database's rows in the table (`<tenant>/<db>/history`). */
  readonly historyKey: string;
  /** The `historySetup` of the `dbsetup` document (or null). */
  getSetup(): Promise<HistoryConfig | null>;
  /** Fields of the summary setup's `include` (default fields). */
  getSummaryInclude(): Promise<string[]>;
  /** The table: SQLite on the cache store, else memory. */
  getTable(): HistoryTable;
  /** The tenant's materialization pool, or an inline one. */
  getPool(): MaterializationPool;
  /**
   * The worker input of an entry, or `null` when the database would not
   * apply it (author not trusted, builtin rules).
   */
  prepareEntry(entry: StoreEntry, trustedAuthors: Map<string, boolean>): Promise<MaterializeEntry | null>;
  /** Key versions of a decryption key id ([] when not held). */
  getKeyVersions(keyId: string): Promise<Uint8Array[]>;
  /** Deletion state of a document from its replay entries (as the database derives it). */
  isDeleted(replayEntries: StoreEntryMetadata[]): boolean;
  /** Documents that are not user data (dbsetup, …). */
  isExcludedDoc(docId: string): boolean;
  now(): number;
}

interface HistoryMeta {
  fingerprint: string;
  /** Store position up to which every entry is indexed (null: nothing yet). */
  cursor: StoreScanCursor | null;
  /** Time of the last completed update. */
  coveredUntil: number | null;
  /** A first build was paused: it had reached `target`, all docs up to `resumeAfterDocId` done. */
  resume: { target: StoreScanCursor | null; afterDocId: string } | null;
  /** Documents to rebuild at the next update (removed while unreadable, …). */
  dirtyDocs: string[];
}

interface DocPlan {
  docId: string;
  keyId: string | null;
  /** Replay metadata in time order (provisional entries left out under the trusted clock). */
  metas: StoreEntryMetadata[];
}

function cursorAfter(a: StoreScanCursor | null, b: StoreScanCursor | null): boolean {
  if (!a) return false;
  if (!b) return true;
  return a.receiptOrder > b.receiptOrder || (a.receiptOrder === b.receiptOrder && a.id > b.id);
}

export class HistoryIndex {
  private status: HistoryIndexStatus;
  private listeners = new Set<(status: HistoryIndexStatus) => void>();
  private running: Promise<void> | null = null;
  private rerun = false;
  private config: ResolvedHistoryConfig | null = null;

  constructor(private readonly host: HistoryIndexHost) {
    this.status = {
      state: "idle",
      fields: [],
      timeBasis: "trusted",
      entriesDone: 0,
      entriesTotal: 0,
      docsDone: 0,
      docsTotal: 0,
      etaMs: null,
      coveredFrom: null,
      coveredUntil: null,
      docs: 0,
      versions: 0,
      rows: 0,
      sizeBytes: null,
      storage: host.getTable().storage,
      lastError: null,
    };
  }

  getStatus(): HistoryIndexStatus {
    return { ...this.status, fields: this.status.fields.slice() };
  }

  onProgress(listener: (status: HistoryIndexStatus) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Table, key, config and status for the queries (after an update). @internal */
  querySource(): { table: HistoryTable; historyKey: string; config: ResolvedHistoryConfig; status: HistoryIndexStatus } | null {
    if (!this.config || !this.config.enabled || this.config.fields.length === 0) return null;
    return { table: this.host.getTable(), historyKey: this.host.historyKey, config: this.config, status: this.getStatus() };
  }

  /** The resolved config of the last update (null before the first). */
  getConfig(): ResolvedHistoryConfig | null {
    return this.config;
  }

  private emit(onProgress?: (status: HistoryIndexStatus) => void): void {
    const snapshot = this.getStatus();
    onProgress?.(snapshot);
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch (error) {
        this.host.logger.warn(`History progress listener threw: ${error}`);
      }
    }
  }

  /**
   * Bring the index up to date. Concurrent calls share one run (a call
   * during a run schedules one follow-up run and waits for it).
   */
  async update(options: HistoryIndexUpdateOptions = {}): Promise<HistoryIndexStatus> {
    if (this.running) {
      this.rerun = true;
      await this.running.catch(() => undefined);
      if (this.running) {
        await this.running.catch(() => undefined);
        return this.getStatus();
      }
    }
    const run = (async () => {
      do {
        this.rerun = false;
        await this.runOnce(options);
      } while (this.rerun && !options.signal?.aborted);
    })();
    this.running = run;
    try {
      await run;
    } finally {
      if (this.running === run) this.running = null;
    }
    return this.getStatus();
  }

  /** Remove documents (purge, key revocation): rows go now, rebuilt only when readable again. */
  async removeDocuments(docIds: string[]): Promise<void> {
    if (docIds.length === 0) return;
    const table = this.host.getTable();
    const stored = await table.readMeta(this.host.historyKey);
    if (!stored) return;
    const meta = JSON.parse(stored.metaJson) as HistoryMeta;
    meta.dirtyDocs = [...new Set([...meta.dirtyDocs, ...docIds])];
    await table.writeDocuments(this.host.historyKey, [], docIds, JSON.stringify(meta));
  }

  /** Drop the whole index of this database. */
  async clear(): Promise<void> {
    await this.host.getTable().clear(this.host.historyKey);
  }

  private async runOnce(options: HistoryIndexUpdateOptions): Promise<void> {
    const host = this.host;
    const table = host.getTable();
    try {
      const config = resolveHistoryConfig(await host.getSetup(), await host.getSummaryInclude());
      this.config = config;
      this.status.fields = config.fields;
      this.status.timeBasis = config.timeBasis;
      this.status.lastError = null;
      if (!config.enabled || config.fields.length === 0) {
        if (await table.readMeta(host.historyKey)) await table.clear(host.historyKey);
        this.status = { ...this.status, state: "disabled", coveredFrom: null, coveredUntil: null, docs: 0, versions: 0, rows: 0, sizeBytes: null };
        if (config.enabled) this.status.lastError = "No fields to track: set historySetup.fields or summarySetup.include.";
        this.emit(options.onProgress);
        return;
      }
      const fingerprint = historyConfigFingerprint(config);
      const stored = await table.readMeta(host.historyKey);
      let meta: HistoryMeta | null = stored ? (JSON.parse(stored.metaJson) as HistoryMeta) : null;
      if (!meta || meta.fingerprint !== fingerprint || JSON.stringify(stored!.fields) !== JSON.stringify(config.fields)) {
        meta = { fingerprint, cursor: null, coveredUntil: null, resume: null, dirtyDocs: [] };
        await table.reset(host.historyKey, config.fields, JSON.stringify(meta));
      }
      await this.build(config, meta, options);
    } catch (error) {
      this.status.state = "error";
      this.status.lastError = error instanceof Error ? error.message : String(error);
      host.logger.warn(`History index update failed: ${this.status.lastError}`);
      this.emit(options.onProgress);
      throw error;
    }
  }

  /** Time of an entry on the index's clock (provisional entries are left out before). */
  private entryTime(meta: StoreEntryMetadata, config: ResolvedHistoryConfig): number {
    return config.timeBasis === "trusted" ? meta.receivedAt ?? meta.createdAt : meta.createdAt;
  }

  private async build(config: ResolvedHistoryConfig, meta: HistoryMeta, options: HistoryIndexUpdateOptions): Promise<void> {
    const host = this.host;
    const table = host.getTable();
    const firstBuild = meta.coveredUntil === null;
    this.status.state = firstBuild ? "building" : "catching-up";
    this.status.entriesDone = 0;
    this.status.docsDone = 0;
    this.status.etaMs = null;

    // 1. Metadata scan. A first build (or its continuation) scans the whole
    // store; later updates scan from the cursor and re-read the touched
    // documents' complete metadata.
    const scanFrom = meta.resume ? null : meta.cursor;
    const touched = new Set<string>(meta.dirtyDocs);
    const byDoc = new Map<string, StoreEntryMetadata[]>();
    let cursor: StoreScanCursor | null = scanFrom;
    const resume = meta.resume;
    for (;;) {
      const page = await host.store.scanEntriesSince!(cursor, 5000);
      for (const entry of page.entries) {
        const position = entry.receiptOrder === undefined ? null : { receiptOrder: entry.receiptOrder, id: entry.id };
        if (!REPLAY_TYPES.has(entry.entryType)) continue;
        if (!this.wantsDoc(entry.docId, config)) continue;
        if (scanFrom === null) {
          let list = byDoc.get(entry.docId);
          if (!list) byDoc.set(entry.docId, (list = []));
          list.push(entry);
          // Continuing a paused build: documents done before stay unless they changed since.
          if (!resume || entry.docId > resume.afterDocId || cursorAfter(position, resume.target)) touched.add(entry.docId);
        } else {
          touched.add(entry.docId);
        }
      }
      if (page.nextCursor) cursor = page.nextCursor;
      if (!page.hasMore) break;
    }
    const target = cursor;

    // Complete metadata of documents touched by an incremental scan.
    if (scanFrom !== null) {
      for (const docId of touched) {
        const page = await host.store.findNewEntriesForDoc([], docId);
        byDoc.set(docId, page.filter((entry) => REPLAY_TYPES.has(entry.entryType)));
      }
    }
    const plans: DocPlan[] = [];
    let entriesTotal = 0;
    const removals: string[] = [];
    for (const docId of [...touched].sort()) {
      const plan = this.planDoc(docId, byDoc.get(docId) ?? [], config);
      if (!plan) {
        removals.push(docId);
        continue;
      }
      plans.push(plan);
      entriesTotal += plan.metas.length;
    }
    this.status.entriesTotal = entriesTotal;
    this.status.docsTotal = plans.length;
    this.emit(options.onProgress);

    // 2. Replay in the pool, batch by batch, two batches in flight.
    const pool = host.getPool();
    const trustedAuthors = new Map<string, boolean>();
    const startedAt = Date.now();
    let lastProgress = startedAt;
    const inflight: Array<Promise<void>> = [];
    const pendingRemovals = removals;
    let writeChain: Promise<void> = Promise.resolve();
    let lastDone: string | null = null;
    let aborted = false;
    meta.dirtyDocs = [];
    for (let i = 0; i < plans.length; ) {
      if (options.signal?.aborted) {
        aborted = true;
        break;
      }
      const batch: DocPlan[] = [];
      let n = 0;
      while (i < plans.length && (batch.length === 0 || n + plans[i].metas.length <= BATCH_ENTRIES)) {
        batch.push(plans[i]);
        n += plans[i].metas.length;
        i++;
      }
      const prepared = await this.prepareBatch(batch, config, trustedAuthors);
      const running = pool
        .run(prepared.map((item) => item.task))
        .then((results) => {
          const docs: HistoryDocument[] = [];
          const removed: string[] = [];
          results.forEach((result, index) => {
            const item = prepared[index];
            const doc = this.versionsFromResult(item, result);
            if (doc) docs.push(doc);
            else removed.push(item.plan.docId);
          });
          // Documents of the batch that were not even sent (no create, no key).
          for (const plan of batch) {
            if (!prepared.some((item) => item.plan === plan)) removed.push(plan.docId);
          }
          const last = batch[batch.length - 1].docId;
          // Writes in batch order, so `afterDocId` only moves over written batches.
          writeChain = writeChain.then(async () => {
            const removeNow = pendingRemovals.splice(0);
            lastDone = last;
            const progressMeta: HistoryMeta = {
              ...meta,
              resume: firstBuild || meta.resume ? { target, afterDocId: last } : null,
            };
            await table.writeDocuments(host.historyKey, docs, [...removed, ...removeNow], JSON.stringify(progressMeta));
            this.status.docsDone += batch.length;
            this.status.entriesDone += n;
            const now = Date.now();
            const rate = this.status.entriesDone / Math.max(1, now - startedAt);
            this.status.etaMs = rate > 0 ? Math.round((this.status.entriesTotal - this.status.entriesDone) / rate) : null;
            // The first batch reports at once (a UI shows real numbers early), then twice a second.
            if (this.status.docsDone === batch.length || now - lastProgress >= PROGRESS_INTERVAL_MS) {
              lastProgress = now;
              this.emit(options.onProgress);
            }
          });
          return writeChain;
        });
      inflight.push(running);
      if (inflight.length >= 2) await inflight.shift();
    }
    await Promise.all(inflight);
    await writeChain;

    if (aborted) {
      const pausedMeta: HistoryMeta = {
        ...meta,
        dirtyDocs: firstBuild || meta.resume ? [] : plans.filter((p) => lastDone === null || p.docId > lastDone).map((p) => p.docId),
        resume: firstBuild || meta.resume ? { target, afterDocId: lastDone ?? "" } : null,
      };
      await table.writeDocuments(host.historyKey, [], pendingRemovals, JSON.stringify(pausedMeta));
      this.status.state = "paused";
      this.status.etaMs = null;
      this.emit(options.onProgress);
      return;
    }

    // 3. Retention and the new cursor.
    const now = host.now();
    if (config.retentionMs !== null) await table.pruneEndedBefore(host.historyKey, now - config.retentionMs);
    const done: HistoryMeta = { fingerprint: meta.fingerprint, cursor: target, coveredUntil: now, resume: null, dirtyDocs: [] };
    await table.writeDocuments(host.historyKey, [], pendingRemovals, JSON.stringify(done));
    // Counting (and measuring) only when something changed: a query brings
    // the index up to date first, and most of the time nothing is new.
    const changed = plans.length > 0 || removals.length > 0 || config.retentionMs !== null || this.status.coveredUntil === null;
    const stats = changed
      ? await table.stats(host.historyKey, { withSize: firstBuild || this.status.sizeBytes === null })
      : { docs: this.status.docs, versions: this.status.versions, rows: this.status.rows, sizeBytes: this.status.sizeBytes };
    this.status = {
      ...this.status,
      state: "ready",
      etaMs: 0,
      entriesDone: this.status.entriesTotal,
      docsDone: this.status.docsTotal,
      coveredFrom: config.retentionMs === null ? null : now - config.retentionMs,
      coveredUntil: now,
      docs: stats.docs,
      versions: stats.versions,
      rows: stats.rows,
      sizeBytes: stats.sizeBytes ?? this.status.sizeBytes,
    };
    this.emit(options.onProgress);
  }

  private wantsDoc(docId: string, config: ResolvedHistoryConfig): boolean {
    if (this.host.isExcludedDoc(docId)) return false;
    return config.idPrefixes === null || matchesAnyDocIdPrefix(docId, config.idPrefixes);
  }

  /** The replay entries in time order, or `null` when the document has no create to start from. */
  private planDoc(docId: string, metas: StoreEntryMetadata[], config: ResolvedHistoryConfig): DocPlan | null {
    const replay = metas.filter(
      (meta) => REPLAY_TYPES.has(meta.entryType) && (config.timeBasis === "author" || !isProvisional(meta)),
    );
    const create = replay.find((meta) => meta.entryType === "doc_create");
    if (!create) return null;
    replay.sort(
      (a, b) =>
        this.entryTime(a, config) - this.entryTime(b, config) ||
        a.createdAt - b.createdAt ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
    return { docId, keyId: create.decryptionKeyId ?? null, metas: replay };
  }

  /**
   * Worker tasks for a batch of documents. `until`: only entries before this
   * time, and one state after the last of them (a point-in-time replay, see
   * {@link statesAt}); otherwise every point in time.
   */
  private async prepareBatch(
    batch: DocPlan[],
    config: ResolvedHistoryConfig,
    trustedAuthors: Map<string, boolean>,
    until?: number,
  ): Promise<PreparedDoc[]> {
    const host = this.host;
    const plans = until === undefined ? batch : batch.map((plan) => ({ ...plan, metas: plan.metas.filter((m) => this.entryTime(m, config) < until) }));
    const ids = plans.flatMap((plan) => plan.metas.map((meta) => meta.id));
    const stored = ids.length > 0 ? await host.store.getEntries(ids) : [];
    const byId = new Map(stored.map((entry) => [entry.id, entry]));
    const out: PreparedDoc[] = [];
    const keyCache = new Map<string, Uint8Array[]>();
    for (const plan of plans) {
      const inputs: MaterializeEntry[] = [];
      const inputMetas: StoreEntryMetadata[] = [];
      for (const meta of plan.metas) {
        const entry = byId.get(meta.id);
        if (!entry) continue;
        const input = await host.prepareEntry(entry, trustedAuthors);
        if (!input) continue;
        inputs.push(input);
        inputMetas.push(meta);
      }
      if (!inputs.some((input) => input.meta.entryType === "doc_create")) continue;
      const keys: Record<string, Uint8Array[]> = {};
      let missingKey = false;
      for (const keyId of new Set(inputs.map((input) => input.meta.decryptionKeyId))) {
        let versions = keyCache.get(keyId);
        if (!versions) keyCache.set(keyId, (versions = await host.getKeyVersions(keyId)));
        if (versions.length === 0) missingKey = true;
        keys[keyId] = versions;
      }
      if (missingKey) continue;
      const groups: HistoryGroup[] = [];
      const hasTerminal = plan.metas.some((meta) => TERMINAL_TYPES.has(meta.entryType));
      let created = false;
      for (let i = 0; i < inputMetas.length; i++) {
        const meta = inputMetas[i];
        const time = this.entryTime(meta, config);
        const terminal = TERMINAL_TYPES.has(meta.entryType);
        if (meta.entryType === "doc_create") created = true;
        const last = groups[groups.length - 1];
        // Entries at the same instant always form one point in time. With
        // coalesceSeconds, a run of one author's entries close together
        // too, but never across a deletion or undeletion (a merged span must
        // not hide a time the document did not exist).
        const joins =
          last !== undefined &&
          (last.time === time ||
            (until === undefined &&
              config.coalesceMs > 0 &&
              !terminal &&
              !last.terminal &&
              last.author === meta.createdByPublicKey &&
              time - last.time <= config.coalesceMs));
        if (joins) {
          last.time = time;
          last.index = i;
          last.exists = created;
          last.terminal = last.terminal || terminal;
        } else {
          groups.push({ start: time, time, author: meta.createdByPublicKey, exists: created, index: i, firstIndex: i, terminal });
        }
      }
      // Deletion as the database derives it, from the metadata up to each point in time.
      if (hasTerminal) {
        for (const group of groups) {
          const deleted = host.isDeleted(plan.metas.filter((m) => this.entryTime(m, config) <= group.time));
          const createdThen = inputMetas.slice(0, group.index + 1).some((m) => m.entryType === "doc_create");
          group.exists = createdThen && !deleted;
        }
      }
      const emitAfter = until === undefined ? groups.map((group) => group.index) : groups.length > 0 ? [groups[groups.length - 1].index] : [];
      out.push({
        plan,
        groups: until === undefined ? groups : groups.slice(-1),
        task: {
          docId: plan.docId,
          entries: inputs,
          keys,
          history: { fields: this.config!.fields, emitAfter, ...(until === undefined ? { attribution: true } : {}) },
        },
        times: inputMetas.map((meta) => this.entryTime(meta, config)),
        authors: inputMetas.map((meta) => meta.createdByPublicKey),
        entryIds: inputMetas.map((meta) => meta.id),
      });
    }
    return out;
  }

  /**
   * Merges consecutive points in time of one agent run: every entry of both
   * carries the same run id, they have the same author, and neither holds a
   * deletion or undeletion.
   */
  private mergeAgentRuns(groups: HistoryGroup[], runIds: Array<string | null>): HistoryGroup[] {
    const runOf = (group: HistoryGroup): string | null => {
      let id: string | null = null;
      for (let i = group.firstIndex; i <= group.index; i++) {
        const runId = runIds[i] ?? null;
        if (runId === null || (id !== null && runId !== id)) return null;
        id = runId;
      }
      return id;
    };
    const out: HistoryGroup[] = [];
    let lastRun: string | null = null;
    for (const group of groups) {
      const run = group.terminal ? null : runOf(group);
      const last = out[out.length - 1];
      if (last && run !== null && run === lastRun && last.author === group.author && !last.terminal) {
        last.time = group.time;
        last.index = group.index;
        last.exists = group.exists;
        continue;
      }
      out.push({ ...group });
      lastRun = run;
    }
    return out;
  }

  /** The document's versions from a pool result, or `null` (not readable: no rows). */
  private versionsFromResult(item: PreparedDoc, result: MaterializeResult | undefined): HistoryDocument | null {
    if (!result || !result.ok || !result.historyStates) {
      if (result && !result.ok) this.host.logger.debug(`History: ${item.plan.docId} not indexed (${result.reason})`);
      return null;
    }
    for (const id of result.invalidEntryIds) this.host.logger.warn(`History: invalid signature for entry ${id}, skipping`);
    const valuesByIndex = new Map(result.historyStates.map((state) => [state.index, state.values]));
    const attributions = result.historyAttributions;
    const runIds = attributions?.map((attribution) => attribution?.runId ?? null);
    const groups = runIds && this.config?.coalesceAgentRuns ? this.mergeAgentRuns(item.groups, runIds) : item.groups;
    /** The agent of a point in time: the last agent change among its entries. */
    const agentOf = (group: HistoryGroup): HistoryAgent | undefined => {
      for (let i = group.index; i >= group.firstIndex; i--) {
        const attribution = attributions?.[i];
        if (attribution) return toHistoryAgent(attribution);
      }
      return undefined;
    };
    const versions: HistoryVersion[] = [];
    let open: HistoryVersion | null = null;
    let openKey = "";
    for (const group of groups) {
      const values = valuesByIndex.get(group.index);
      if (open) open.to = group.time;
      if (!group.exists || !values) {
        open = null;
        continue;
      }
      const merged = group.start < group.time;
      const key = canonicalJson(values.map((value) => (value === undefined ? null : [value])));
      if (open && key === openKey && !merged) {
        // Same tracked values as before: the version simply goes on. (Not
        // after merged changes: their intermediate states must stay known.)
        open.to = null;
        continue;
      }
      const agent = agentOf(group);
      open = { from: group.time, to: null, values, author: group.author, ...(merged ? { runFrom: group.start } : {}), ...(agent ? { agent } : {}) };
      openKey = key;
      versions.push(open);
    }
    return { docId: item.plan.docId, keyId: item.plan.keyId, versions, runs: attributions ? runRecords(item, attributions) : [] };
  }

  /**
   * The tracked values of `docIds` at `t` (entries before `t`), replayed from
   * the store like the index itself: for documents whose merged changes span
   * `t` (see `HistoryVersion.runFrom`). `null`: the document did not exist
   * (or is not readable) then.
   */
  async statesAt(docIds: string[], t: number): Promise<Map<string, unknown[] | null>> {
    const out = new Map<string, unknown[] | null>();
    const config = this.config;
    if (!config || docIds.length === 0) return out;
    const plans: DocPlan[] = [];
    for (const docId of docIds) {
      const metas = (await this.host.store.findNewEntriesForDoc([], docId)).filter((entry) => REPLAY_TYPES.has(entry.entryType));
      const plan = this.planDoc(docId, metas, config);
      if (plan) plans.push(plan);
      else out.set(docId, null);
    }
    const prepared = await this.prepareBatch(plans, config, new Map(), t);
    const results = prepared.length > 0 ? await this.host.getPool().run(prepared.map((item) => item.task)) : [];
    prepared.forEach((item, index) => {
      const result = results[index];
      const group = item.groups[0];
      const values = result && result.ok ? result.historyStates?.[0]?.values : undefined;
      out.set(item.plan.docId, group && group.exists && values ? values : null);
    });
    for (const docId of docIds) if (!out.has(docId)) out.set(docId, null);
    return out;
  }
}

function toHistoryAgent(attribution: HistoryEntryAttribution): HistoryAgent {
  const agent: HistoryAgent = { via: attribution.via };
  if (attribution.app) agent.app = attribution.app;
  if (attribution.tool) agent.tool = attribution.tool;
  if (attribution.model) agent.model = attribution.model;
  if (attribution.runId) agent.runId = attribution.runId;
  if (attribution.confirmed) agent.confirmed = true;
  return agent;
}

/** The run index records of one document: its agent changes grouped by run. */
function runRecords(item: PreparedDoc, attributions: Array<HistoryEntryAttribution | null>): HistoryRunRecord[] {
  const runs = new Map<string, HistoryRunRecord>();
  attributions.forEach((attribution, i) => {
    if (!attribution) return;
    const key = attribution.runId ? attribution.runId : `~${item.entryIds[i]}`;
    let run = runs.get(key);
    if (!run) {
      run = {
        run: key,
        runId: attribution.runId ?? null,
        from: item.times[i],
        to: item.times[i],
        author: item.authors[i] ?? null,
        via: attribution.via,
        ...(attribution.app ? { app: attribution.app } : {}),
        ...(attribution.model ? { model: attribution.model } : {}),
        tools: [],
        fields: [],
        entries: 0,
        confirmed: true,
      };
      runs.set(key, run);
    }
    run.from = Math.min(run.from, item.times[i]);
    run.to = Math.max(run.to, item.times[i]);
    run.entries++;
    if (attribution.tool && !run.tools.includes(attribution.tool)) run.tools.push(attribution.tool);
    for (const field of attribution.fields) if (!run.fields.includes(field)) run.fields.push(field);
    if (!attribution.confirmed) run.confirmed = false;
  });
  for (const run of runs.values()) run.fields.sort();
  return [...runs.values()];
}

/** A point in time of a document: the entries `firstIndex..index`, valid from `time`. */
interface HistoryGroup {
  /** Time of the first entry (earlier than `time` when entries were merged). */
  start: number;
  time: number;
  author: string;
  exists: boolean;
  index: number;
  firstIndex: number;
  /** Holds a deletion or undeletion. */
  terminal: boolean;
}

interface PreparedDoc {
  plan: DocPlan;
  task: MaterializeTask;
  /** Per task entry: its time on the index's clock, author and id. */
  times: number[];
  authors: string[];
  entryIds: string[];
  groups: HistoryGroup[];
}
