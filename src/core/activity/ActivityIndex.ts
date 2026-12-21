import type { StoreEntryMetadata } from "../types";
import type { StoreScanCursor, StoreScanResult } from "../appendonlystores/types";
import {
  type ActivityClassification,
  type ActivityClassifier,
  type ActivityDocMapping,
  type ActivityEvent,
  type ActivityEventDoc,
  type ActivityFeedState,
  type ActivityQuery,
  type ActivityQueryResult,
  type ActivityRawEntry,
  type ActivityTable,
  type ActivityTableWrite,
} from "./types";

/** Where an activity index reads its entries from (a database's store and the reader's keys). */
export interface ActivitySource {
  /** Metadata scan of the store in receipt order (see `ContentAddressedStore.scanEntriesSince`). */
  scan(cursor: StoreScanCursor | null, limit: number): Promise<StoreScanResult>;
  /** Current cursor epoch of the store, when it has one. */
  epoch?(): Promise<string | null>;
  /** Whether the reader holds the key an entry is encrypted with. */
  hasKey(decryptionKeyId: string): Promise<boolean>;
  /**
   * Field values of subjects this feed has not seen yet, as they were before
   * its first entry (a draft's feed: the live values). Business events
   * (`when: { from, to }`) compare against them.
   */
  baselineFields?(subjectDocIds: readonly string[]): Promise<Map<string, Record<string, unknown>>>;
}

export interface ActivityIndexOptions {
  /** Key of this feed in the table, e.g. `<tenantId>/<dbId>`. */
  feedKey: string;
  source: ActivitySource;
  classifier: ActivityClassifier;
  table: ActivityTable;
  /** Entries of one subject, author and verb with at most this gap form one event (default 15 min). */
  sessionGapMs?: number;
  /** When the feed is built for the first time, entries older than this are skipped (default 30 days). */
  initialWindowMs?: number;
  /** Store entries per scan page (default 500). */
  pageSize?: number;
  /** Clock, for tests. */
  now?: () => number;
}

export interface ActivityUpdateResult {
  /** Store entries read. */
  scanned: number;
  /** Entries that became part of an event. */
  added: number;
  /** Events created or extended. */
  events: number;
}

export const DEFAULT_ACTIVITY_SESSION_GAP_MS = 15 * 60 * 1000;
export const DEFAULT_ACTIVITY_INITIAL_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

const FEED_ENTRY_TYPES = new Set(["doc_create", "doc_change", "doc_delete", "doc_undelete"]);

/** Documents that never appear in a feed: setup, sealed key series, internal ids. */
function isTechnicalDocId(docId: string): boolean {
  return docId === "dbsetup" || docId.startsWith("$") || docId.startsWith("acl_");
}

function baseVerb(entryType: string): string {
  switch (entryType) {
    case "doc_create":
      return "create";
    case "doc_delete":
      return "delete";
    case "doc_undelete":
      return "restore";
    default:
      return "edit";
  }
}

function toRawEntry(meta: StoreEntryMetadata): ActivityRawEntry {
  const trusted = typeof meta.receivedAt === "number";
  return {
    entryId: meta.id,
    docId: meta.docId,
    entryType: meta.entryType,
    createdAt: meta.createdAt,
    trustedTime: trusted ? (meta.receivedAt as number) : meta.createdAt,
    trusted,
    actorKey: meta.createdByPublicKey,
    dependencyIds: meta.dependencyIds ?? [],
    decryptionKeyId: meta.decryptionKeyId,
  };
}

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/**
 * Builds and maintains the activity feed of one database: reads the store's
 * entries after its cursor (metadata only), drops what the reader cannot
 * decrypt and what the classifier does not report, maps parts to their
 * subject and groups the entries into sessions (see {@link ActivityEvent}).
 *
 * Call {@link update} after syncs and local writes (and periodically); it is
 * incremental, resumable and idempotent. The cursor is written in the same
 * table write as the events, so a crash only repeats work.
 */
export class ActivityIndex {
  readonly feedKey: string;
  private readonly source: ActivitySource;
  private readonly classifier: ActivityClassifier;
  private readonly table: ActivityTable;
  private readonly gap: number;
  private readonly initialWindow: number;
  private readonly pageSize: number;
  private readonly now: () => number;
  private running: Promise<ActivityUpdateResult> | null = null;
  private queued: Promise<ActivityUpdateResult> | null = null;

  constructor(options: ActivityIndexOptions) {
    this.feedKey = options.feedKey;
    this.source = options.source;
    this.classifier = options.classifier;
    this.table = options.table;
    this.gap = options.sessionGapMs ?? DEFAULT_ACTIVITY_SESSION_GAP_MS;
    this.initialWindow = options.initialWindowMs ?? DEFAULT_ACTIVITY_INITIAL_WINDOW_MS;
    this.pageSize = Math.max(1, options.pageSize ?? 500);
    this.now = options.now ?? Date.now;
  }

  /** Events of this feed, newest first. */
  query(query: Omit<ActivityQuery, "feedKeys"> = {}): Promise<ActivityQueryResult> {
    return this.table.query({ ...query, feedKeys: [this.feedKey] });
  }

  /**
   * Bring the feed up to date with the store. Concurrent calls share one
   * run; a call during a run gets one follow-up run.
   */
  update(): Promise<ActivityUpdateResult> {
    if (!this.running) {
      this.running = this.runUpdate().finally(() => {
        this.running = null;
      });
      return this.running;
    }
    if (!this.queued) {
      this.queued = this.running.then(
        () => {
          this.queued = null;
          return this.update();
        },
        () => {
          this.queued = null;
          return this.update();
        },
      );
    }
    return this.queued;
  }

  /** Remove events older than `before` and never take such entries in again. */
  async prune(before: number): Promise<number> {
    await this.running?.catch(() => undefined);
    const state = await this.table.readState(this.feedKey);
    const removed = await this.table.prune(this.feedKey, before);
    if (state && state.since < before) {
      await this.table.write(this.feedKey, {
        state: { ...state, since: before },
        events: [],
        entries: [],
        docMappings: [],
        subjectFields: [],
      });
    }
    return removed;
  }

  private async runUpdate(): Promise<ActivityUpdateResult> {
    const result: ActivityUpdateResult = { scanned: 0, added: 0, events: 0 };
    let state = await this.table.readState(this.feedKey);
    const epoch = this.source.epoch ? await this.source.epoch() : null;
    let clearDocMappings = false;
    if (!state) {
      state = { cursor: null, epoch, rulesFingerprint: this.classifier.fingerprint, since: this.now() - this.initialWindow };
    } else {
      if (epoch !== null && state.epoch !== null && state.epoch !== epoch) {
        // Another numbering of the store: scan again. Entries already in the
        // feed are recognised by id, so nothing is counted twice.
        state = { ...state, cursor: null };
      }
      state = { ...state, epoch };
      if (state.rulesFingerprint !== this.classifier.fingerprint) {
        clearDocMappings = true;
        state = { ...state, rulesFingerprint: this.classifier.fingerprint };
      }
    }
    await this.classifier.prepare?.();
    const keyCache = new Map<string, boolean>();

    for (;;) {
      const page = await this.source.scan(state.cursor, this.pageSize);
      result.scanned += page.entries.length;
      const next: ActivityFeedState = { ...state, cursor: page.nextCursor ?? state.cursor };
      const change = await this.processPage(page.entries, next, keyCache, clearDocMappings);
      clearDocMappings = false;
      result.added += change.added;
      result.events += change.write.events.length;
      await this.table.write(this.feedKey, change.write);
      state = next;
      if (!page.hasMore || !page.nextCursor) break;
    }
    return result;
  }

  private async processPage(
    metas: StoreEntryMetadata[],
    state: ActivityFeedState,
    keyCache: Map<string, boolean>,
    clearDocMappings: boolean,
  ): Promise<{ write: ActivityTableWrite; added: number }> {
    const write: ActivityTableWrite = {
      state,
      events: [],
      entries: [],
      docMappings: [],
      subjectFields: [],
      clearDocMappings,
    };

    // 1. Candidate entries: document entries in the window that the reader can decrypt.
    const candidates: ActivityRawEntry[] = [];
    for (const meta of metas) {
      if (!FEED_ENTRY_TYPES.has(meta.entryType) || isTechnicalDocId(meta.docId)) continue;
      const entry = toRawEntry(meta);
      if (entry.trustedTime < state.since) continue;
      let readable = keyCache.get(entry.decryptionKeyId);
      if (readable === undefined) {
        readable = await this.source.hasKey(entry.decryptionKeyId);
        keyCache.set(entry.decryptionKeyId, readable);
      }
      if (readable) candidates.push(entry);
    }
    if (candidates.length === 0) return { write, added: 0 };

    const events = new Map<string, ActivityEvent>();
    const touched = new Set<string>();

    // 2. Entries already in the feed (rescan, or now witnessed).
    const known = await this.table.readEntries(this.feedKey, candidates.map((entry) => entry.entryId));
    const fresh: ActivityRawEntry[] = [];
    const witnessed: Array<{ entry: ActivityRawEntry; eventId: string }> = [];
    for (const entry of candidates) {
      const existing = known.get(entry.entryId);
      if (!existing) fresh.push(entry);
      else if (entry.trusted && !existing.trusted) witnessed.push({ entry, eventId: existing.eventId });
    }
    if (witnessed.length) {
      for (const event of await this.table.readEvents([...new Set(witnessed.map((w) => w.eventId))])) {
        events.set(event.id, event);
      }
      for (const { entry, eventId } of witnessed) {
        const event = events.get(eventId);
        if (!event) continue;
        event.untrusted = Math.max(0, event.untrusted - 1);
        event.trusted = event.untrusted === 0;
        touched.add(eventId);
        write.entries.push({ entryId: entry.entryId, eventId, trusted: true });
      }
    }
    if (fresh.length === 0) {
      write.events = [...touched].map((id) => events.get(id)!).filter(Boolean);
      return { write, added: 0 };
    }

    // 3. Classify the changed documents (cached mapping first).
    const docIds = [...new Set(fresh.map((entry) => entry.docId))];
    const mappings = clearDocMappings ? new Map<string, ActivityDocMapping>() : await this.table.readDocMappings(this.feedKey, docIds);
    const missing = docIds.filter((docId) => !mappings.has(docId));
    if (missing.length) {
      const classified = await this.classifier.classify(missing);
      for (const docId of missing) {
        const found = classified.get(docId) ?? null;
        // The mapping is kept; field values are not (they are read fresh per run).
        const classification = found ? { ...found } : null;
        if (classification) delete classification.subjectFields;
        const mapping: ActivityDocMapping = { classification };
        // A document the classifier cannot see yet (deleted before it was
        // summarized) is not remembered as "not taking part".
        if (classified.has(docId)) write.docMappings.push({ docId, mapping });
        mappings.set(docId, mapping);
      }
    }
    // Current field values of the subjects touched by this page.
    const subjects = [
      ...new Set(
        docIds
          .map((docId) => mappings.get(docId)?.classification?.subjectDocId)
          .filter((id): id is string => typeof id === "string"),
      ),
    ];
    const current = subjects.length ? await this.classifier.classify(subjects) : new Map<string, ActivityClassification | null>();
    const fresherFields = new Map<string, Record<string, unknown>>();
    for (const subjectDocId of subjects) {
      const fields = current.get(subjectDocId)?.subjectFields;
      if (fields) fresherFields.set(subjectDocId, fields);
    }

    // Last known values: for subjects the classifier no longer sees (deleted).
    const previousFields = subjects.length
      ? await this.table.readSubjectFields(this.feedKey, subjects)
      : new Map<string, Record<string, unknown>>();
    const unseen = this.source.baselineFields ? subjects.filter((id) => !previousFields.has(id)) : [];
    if (unseen.length) {
      for (const [docId, fields] of await this.source.baselineFields!(unseen)) previousFields.set(docId, fields);
    }

    // Which event earlier entries (the parents of this page's entries) belong to.
    const owners = new Map<string, string>();
    const parentIds = [...new Set(fresh.flatMap((entry) => entry.dependencyIds))];
    if (parentIds.length) {
      for (const [entryId, owner] of await this.table.readEntries(this.feedKey, parentIds)) owners.set(entryId, owner.eventId);
    }

    // 4. Group into sessions.
    const oldestFresh = Math.min(...fresh.map((entry) => entry.trustedTime));
    const recent = subjects.length
      ? await this.table.readRecentEvents(this.feedKey, subjects, oldestFresh - this.gap)
      : [];
    for (const event of recent) if (!events.has(event.id)) events.set(event.id, event);

    let added = 0;
    for (const entry of fresh) {
      const classification = mappings.get(entry.docId)?.classification;
      if (!classification) continue;
      const verb = classification.partVerb && classification.subjectDocId !== entry.docId
        ? classification.partVerb
        : baseVerb(entry.entryType);
      if (classification.report && !classification.report.includes(verb)) continue;
      const event = this.openEventFor(events, classification.subjectDocId, entry.actorKey, verb, entry.trustedTime)
        ?? this.newEvent(entry, classification, verb);
      events.set(event.id, event);
      this.addEntry(event, entry, owners);
      owners.set(entry.entryId, event.id);
      const fields = fresherFields.get(classification.subjectDocId) ?? previousFields.get(classification.subjectDocId);
      if (fields) event.fields = fields;
      touched.add(event.id);
      write.entries.push({ entryId: entry.entryId, eventId: event.id, trusted: entry.trusted });
      added++;
    }

    // Fields of changed parts (a node's title), as they are now.
    const partFieldNames = new Map<string, string[]>();
    for (const docId of docIds) {
      const classification = mappings.get(docId)?.classification;
      if (classification?.partFieldNames?.length && classification.subjectDocId !== docId) {
        partFieldNames.set(docId, classification.partFieldNames);
      }
    }
    if (partFieldNames.size && this.classifier.readFields) {
      const current = await this.classifier.readFields([...partFieldNames.keys()]);
      for (const id of touched) {
        for (const doc of events.get(id)?.docs ?? []) {
          const names = partFieldNames.get(doc.docId);
          const fields = current.get(doc.docId);
          if (!names || !fields) continue; // deleted since: keep what the event had
          const picked: Record<string, unknown> = {};
          for (const name of names) if (fields[name] !== undefined) picked[name] = fields[name];
          doc.fields = picked;
        }
      }
    }

    // 5. Business events from field changes of the subjects.
    if (fresherFields.size) {
      const previous = previousFields;
      for (const [subjectDocId, fields] of fresherFields) {
        const rules = current.get(subjectDocId)?.fieldEvents ?? [];
        const classification = current.get(subjectDocId)!;
        const before = previous.get(subjectDocId);
        if (before && rules.length) {
          const lastEntry = [...fresh].reverse().find((entry) => mappings.get(entry.docId)?.classification?.subjectDocId === subjectDocId);
          if (lastEntry) {
            for (const rule of rules) {
              if (!this.fieldRuleFires(rule, before[rule.when.field], fields[rule.when.field])) continue;
              const event = this.newEvent(lastEntry, classification, rule.id);
              event.id = `${this.feedKey}|${lastEntry.entryId}#${rule.id}`;
              this.addEntry(event, lastEntry, owners);
              event.fields = fields;
              if (rule.highlight) event.highlight = true;
              events.set(event.id, event);
              touched.add(event.id);
            }
          }
        }
        if (!before || !sameValue(before, fields)) write.subjectFields.push({ subjectDocId, fields });
      }
    }

    write.events = [...touched].map((id) => events.get(id)!).filter(Boolean);
    return { write, added };
  }

  private fieldRuleFires(rule: { when: { to?: unknown; from?: unknown; changed?: boolean } }, before: unknown, after: unknown): boolean {
    if (sameValue(before, after)) return false;
    // `from` and `to` together describe one transition (a lead qualified: lead → open).
    if (rule.when.to !== undefined && !sameValue(after, rule.when.to)) return false;
    if (rule.when.from !== undefined && !sameValue(before, rule.when.from)) return false;
    if (rule.when.to === undefined && rule.when.from === undefined) return rule.when.changed === true;
    return true;
  }

  /**
   * The newest event of this subject and author within the gap that the
   * entry may join: the same verb, or a `create` followed by edits.
   */
  private openEventFor(
    events: Map<string, ActivityEvent>,
    subjectDocId: string,
    actorKey: string,
    verb: string,
    time: number,
  ): ActivityEvent | null {
    let best: ActivityEvent | null = null;
    for (const event of events.values()) {
      if (event.subjectDocId !== subjectDocId || event.actorKey !== actorKey) continue;
      if (event.highlight || event.id.includes("#")) continue;
      if (event.verb !== verb && !(event.verb === "create" && verb === "edit")) continue;
      if (time > event.lastTime + this.gap || time < event.firstTime - this.gap) continue;
      if (!best || event.lastTime > best.lastTime) best = event;
    }
    return best;
  }

  private newEvent(entry: ActivityRawEntry, classification: ActivityClassification, verb: string): ActivityEvent {
    const event: ActivityEvent = {
      id: `${this.feedKey}|${entry.entryId}`,
      feedKey: this.feedKey,
      subjectDocId: classification.subjectDocId,
      verb,
      actorKey: entry.actorKey,
      firstTime: entry.trustedTime,
      lastTime: entry.trustedTime,
      trusted: true,
      untrusted: 0,
      entryCount: 0,
      docs: [],
    };
    if (classification.kind !== undefined) event.kind = classification.kind;
    return event;
  }

  /** Add `entry` to `event`; `owners` names the event of every earlier entry known so far. */
  private addEntry(event: ActivityEvent, entry: ActivityRawEntry, owners: Map<string, string>): void {
    event.firstTime = Math.min(event.firstTime, entry.trustedTime);
    event.lastTime = Math.max(event.lastTime, entry.trustedTime);
    event.entryCount++;
    if (!entry.trusted) {
      event.untrusted++;
      event.trusted = false;
    }
    let doc: ActivityEventDoc | undefined = event.docs.find((candidate) => candidate.docId === entry.docId);
    if (!doc) {
      doc = { docId: entry.docId, before: [], after: [], entryCount: 0 };
      event.docs.push(doc);
    }
    doc.entryCount++;
    // `before`: parents of the event's changes that lie outside the event.
    for (const dep of entry.dependencyIds) {
      if (owners.get(dep) !== event.id && !doc.before.includes(dep)) doc.before.push(dep);
    }
    // `after`: the event's heads of this document.
    doc.after = doc.after.filter((id) => !entry.dependencyIds.includes(id));
    doc.after.push(entry.entryId);
  }
}
