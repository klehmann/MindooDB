import {
  activityQueryLimit,
  compareActivityEvents,
  type ActivityDocMapping,
  type ActivityEvent,
  type ActivityFeedState,
  type ActivityQuery,
  type ActivityQueryResult,
  type ActivityTable,
  type ActivityTableWrite,
} from "./types";

interface FeedData {
  state: ActivityFeedState | null;
  events: Map<string, ActivityEvent>;
  entries: Map<string, { eventId: string; trusted: boolean }>;
  docMappings: Map<string, ActivityDocMapping>;
  subjectFields: Map<string, Record<string, unknown>>;
}

function clone<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}

/** Matches `query` except for the keyset position. */
export function activityEventMatches(event: ActivityEvent, query: ActivityQuery): boolean {
  if (query.feedKeys && !query.feedKeys.includes(event.feedKey)) return false;
  if (query.subjectDocId !== undefined && event.subjectDocId !== query.subjectDocId) return false;
  if (query.actorKeys && !query.actorKeys.includes(event.actorKey)) return false;
  if (query.excludeActorKeys && query.excludeActorKeys.includes(event.actorKey)) return false;
  if (query.verbs && !query.verbs.includes(event.verb)) return false;
  if (query.since !== undefined && event.lastTime < query.since) return false;
  return true;
}

/**
 * {@link ActivityTable} in memory: for tests, small databases and hosts
 * without SQLite. Values are copied in and out, like a real table.
 */
export class MemoryActivityTable implements ActivityTable {
  private readonly feeds = new Map<string, FeedData>();

  private feed(feedKey: string): FeedData {
    let data = this.feeds.get(feedKey);
    if (!data) {
      data = { state: null, events: new Map(), entries: new Map(), docMappings: new Map(), subjectFields: new Map() };
      this.feeds.set(feedKey, data);
    }
    return data;
  }

  async readState(feedKey: string): Promise<ActivityFeedState | null> {
    return clone(this.feeds.get(feedKey)?.state ?? null);
  }

  async readDocMappings(feedKey: string, docIds: readonly string[]): Promise<Map<string, ActivityDocMapping>> {
    const result = new Map<string, ActivityDocMapping>();
    const data = this.feeds.get(feedKey);
    if (!data) return result;
    for (const docId of docIds) {
      const mapping = data.docMappings.get(docId);
      if (mapping) result.set(docId, clone(mapping));
    }
    return result;
  }

  async readSubjectFields(feedKey: string, subjectDocIds: readonly string[]): Promise<Map<string, Record<string, unknown>>> {
    const result = new Map<string, Record<string, unknown>>();
    const data = this.feeds.get(feedKey);
    if (!data) return result;
    for (const id of subjectDocIds) {
      const fields = data.subjectFields.get(id);
      if (fields) result.set(id, clone(fields));
    }
    return result;
  }

  async readRecentEvents(feedKey: string, subjectDocIds: readonly string[], since: number): Promise<ActivityEvent[]> {
    const data = this.feeds.get(feedKey);
    if (!data) return [];
    const subjects = new Set(subjectDocIds);
    const result: ActivityEvent[] = [];
    for (const event of data.events.values()) {
      if (subjects.has(event.subjectDocId) && event.lastTime >= since) result.push(clone(event));
    }
    return result;
  }

  async readEntries(feedKey: string, entryIds: readonly string[]): Promise<Map<string, { eventId: string; trusted: boolean }>> {
    const result = new Map<string, { eventId: string; trusted: boolean }>();
    const data = this.feeds.get(feedKey);
    if (!data) return result;
    for (const id of entryIds) {
      const entry = data.entries.get(id);
      if (entry) result.set(id, { ...entry });
    }
    return result;
  }

  async readEvents(eventIds: readonly string[]): Promise<ActivityEvent[]> {
    const result: ActivityEvent[] = [];
    for (const id of eventIds) {
      for (const data of this.feeds.values()) {
        const event = data.events.get(id);
        if (event) {
          result.push(clone(event));
          break;
        }
      }
    }
    return result;
  }

  async write(feedKey: string, change: ActivityTableWrite): Promise<void> {
    const data = this.feed(feedKey);
    if (change.clearDocMappings) data.docMappings.clear();
    for (const event of change.events) data.events.set(event.id, clone(event));
    for (const entry of change.entries) data.entries.set(entry.entryId, { eventId: entry.eventId, trusted: entry.trusted });
    for (const { docId, mapping } of change.docMappings) data.docMappings.set(docId, clone(mapping));
    for (const { subjectDocId, fields } of change.subjectFields) data.subjectFields.set(subjectDocId, clone(fields));
    data.state = clone(change.state);
  }

  async query(query: ActivityQuery): Promise<ActivityQueryResult> {
    const limit = activityQueryLimit(query.limit);
    const matches: ActivityEvent[] = [];
    for (const [feedKey, data] of this.feeds) {
      if (query.feedKeys && !query.feedKeys.includes(feedKey)) continue;
      for (const event of data.events.values()) {
        if (!activityEventMatches(event, query)) continue;
        if (query.after && compareActivityEvents(event, query.after) <= 0) continue;
        matches.push(event);
      }
    }
    matches.sort(compareActivityEvents);
    const page = matches.slice(0, limit).map((event) => clone(event));
    const last = page[page.length - 1];
    return {
      events: page,
      nextCursor: matches.length > limit && last ? { lastTime: last.lastTime, id: last.id } : null,
    };
  }

  async prune(feedKey: string, before: number): Promise<number> {
    const data = this.feeds.get(feedKey);
    if (!data) return 0;
    const removed = new Set<string>();
    for (const [id, event] of data.events) {
      if (event.lastTime < before) {
        data.events.delete(id);
        removed.add(id);
      }
    }
    if (removed.size) {
      for (const [entryId, entry] of data.entries) {
        if (removed.has(entry.eventId)) data.entries.delete(entryId);
      }
    }
    return removed.size;
  }

  async clear(feedKey: string): Promise<void> {
    this.feeds.delete(feedKey);
  }

  /** Feeds held here. */
  feedKeys(): string[] {
    return [...this.feeds.keys()];
  }

  /**
   * Everything of one feed as plain JSON, for hosts that persist the table
   * themselves (e.g. encrypted in IndexedDB); `null` for an unknown feed.
   */
  exportFeed(feedKey: string): ActivityFeedSnapshot | null {
    const data = this.feeds.get(feedKey);
    if (!data) return null;
    return clone({
      state: data.state,
      events: [...data.events.values()],
      entries: [...data.entries].map(([entryId, entry]) => ({ entryId, ...entry })),
      docMappings: [...data.docMappings].map(([docId, mapping]) => ({ docId, mapping })),
      subjectFields: [...data.subjectFields].map(([subjectDocId, fields]) => ({ subjectDocId, fields })),
    });
  }

  /** Replace one feed with a snapshot from {@link exportFeed}. */
  importFeed(feedKey: string, snapshot: ActivityFeedSnapshot): void {
    const copy = clone(snapshot);
    this.feeds.set(feedKey, {
      state: copy.state,
      events: new Map(copy.events.map((event) => [event.id, event])),
      entries: new Map(copy.entries.map(({ entryId, eventId, trusted }) => [entryId, { eventId, trusted }])),
      docMappings: new Map(copy.docMappings.map(({ docId, mapping }) => [docId, mapping])),
      subjectFields: new Map(copy.subjectFields.map(({ subjectDocId, fields }) => [subjectDocId, fields])),
    });
  }
}

/** One feed of a {@link MemoryActivityTable} as plain JSON. */
export interface ActivityFeedSnapshot {
  state: ActivityFeedState | null;
  events: ActivityEvent[];
  entries: Array<{ entryId: string; eventId: string; trusted: boolean }>;
  docMappings: Array<{ docId: string; mapping: ActivityDocMapping }>;
  subjectFields: Array<{ subjectDocId: string; fields: Record<string, unknown> }>;
}
