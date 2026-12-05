/**
 * Activity feed ("Änderungs-Feed"): who changed what and when, from the
 * application's point of view, collected locally from a database's store.
 * See docs/activity-feed.md.
 *
 * The feed works on store entries (revision grain), not on the changefeed
 * (one merged head per document): every `doc_create`/`doc_change`/
 * `doc_delete`/`doc_undelete` entry the reader can decrypt becomes part of an
 * {@link ActivityEvent}. Entries are read as metadata only (no decryption, no
 * materialization). Which document an entry belongs to from the user's point
 * of view (a Word chunk belongs to its Word document) comes from an
 * {@link ActivityClassifier}, usually declarative rules evaluated against the
 * summary buffer ({@link createSummaryRuleClassifier}).
 *
 * Nothing here is synced: the feed is a local, derived index that can be
 * dropped and rebuilt at any time.
 */

import type { StoreEntryType } from "../types";

/** Built-in verbs; classifiers may add their own (e.g. `comment`). */
export type ActivityBaseVerb = "create" | "edit" | "delete" | "restore";

/** One store entry as the activity index sees it (metadata only). */
export interface ActivityRawEntry {
  entryId: string;
  docId: string;
  entryType: StoreEntryType;
  /** Author clock. */
  createdAt: number;
  /** Witness time (`receivedAt`) when witnessed, otherwise `createdAt`. */
  trustedTime: number;
  /** `true` when {@link trustedTime} comes from a witness. */
  trusted: boolean;
  /** Ed25519 public key (PEM) of the author. */
  actorKey: string;
  dependencyIds: string[];
  decryptionKeyId: string;
}

/** A business event a subject reports when one of its fields changes. */
export interface ActivityFieldEventRule {
  /** Stable id, used as the event's verb (e.g. `won`). */
  id: string;
  when: {
    field: string;
    /** Fires when the field now has this value (and did not before). */
    to?: unknown;
    /** Fires when the field had this value before (and does not now). */
    from?: unknown;
    /** Fires on any change of the field's value. */
    changed?: boolean;
  };
  /** Emphasize the event in feeds and digests. */
  highlight?: boolean;
}

/** How one changed document appears in the feed. */
export interface ActivityClassification {
  /** The document the user perceives as "the thing" (may be the document itself). */
  subjectDocId: string;
  /** Id of the rule that matched the subject (e.g. `word`, `deal`). */
  kind?: string;
  /**
   * Set when the changed document is a part of {@link subjectDocId} (a Word
   * chunk, a comment): every entry of the part counts as this verb of the
   * subject (default `edit`). Creating or deleting a part edits the subject.
   */
  partVerb?: string;
  /** Verbs the subject reports; others are dropped. Absent: all verbs. */
  report?: string[];
  /** Field snapshot of the subject (title etc.), kept with the event. */
  subjectFields?: Record<string, unknown>;
  /** Business events derived from field changes of the subject. */
  fieldEvents?: ActivityFieldEventRule[];
  /**
   * Fields of the changed part itself kept with the event (e.g. the title of
   * a mind-map node), so a feed line can name what changed inside the subject.
   */
  partFieldNames?: string[];
}

/**
 * Maps changed documents to their feed subject. `null` for a document means
 * it does not take part in the feed (no rule, technical document).
 */
export interface ActivityClassifier {
  /**
   * Changes whenever the rules change; the index then classifies documents
   * again instead of trusting its cached document → subject mapping.
   */
  readonly fingerprint: string;
  /** Called once per update run before any {@link classify} (e.g. to bring the summary up to date). */
  prepare?(): Promise<void>;
  /** Current fields of documents, for {@link ActivityClassification.partFieldNames}. */
  readFields?(docIds: readonly string[]): Promise<Map<string, Record<string, unknown>>>;
  classify(docIds: readonly string[]): Promise<Map<string, ActivityClassification | null>>;
}

/** One document of an event, with the revisions around the event. */
export interface ActivityEventDoc {
  docId: string;
  /**
   * Store entry ids the first change of this event was written on top of
   * (outside the event): the document's state before the event. Empty when
   * the event created the document. Pass to `materializeDocumentAtHeads`.
   */
  before: string[];
  /** Store entry ids of the document's state after the event (its heads within the event). */
  after: string[];
  entryCount: number;
  /** The part's fields ({@link ActivityClassification.partFieldNames}) as of the event's last change. */
  fields?: Record<string, unknown>;
}

/**
 * One row of the feed: entries with the same subject, author and verb that
 * follow each other within the session gap, or one business event.
 */
export interface ActivityEvent {
  /** Unique across feeds: `<feedKey>|<first entry id>` (`#<rule>` for business events). */
  id: string;
  /** The feed (database) the event belongs to, e.g. `<tenantId>/<dbId>`. */
  feedKey: string;
  subjectDocId: string;
  kind?: string;
  verb: string;
  actorKey: string;
  /** Trusted time of the first and last entry. */
  firstTime: number;
  lastTime: number;
  /** All entries are witnessed. */
  trusted: boolean;
  entryCount: number;
  docs: ActivityEventDoc[];
  /** Field snapshot of the subject as of {@link lastTime}. */
  fields?: Record<string, unknown>;
  /** A business event with `highlight`. */
  highlight?: boolean;
  /** Number of entries not yet witnessed (internal bookkeeping; `trusted` is derived from it). */
  untrusted: number;
}

/** Persisted position of one feed. */
export interface ActivityFeedState {
  /** Store scan cursor. */
  cursor: { receiptOrder: number; id: string } | null;
  /** Store cursor epoch the cursor belongs to. */
  epoch: string | null;
  /** {@link ActivityClassifier.fingerprint} the cached document mapping was made with. */
  rulesFingerprint: string | null;
  /** Entries older than this (trusted time) were skipped when the feed was first built. */
  since: number;
}

/** Cached mapping of a changed document to its subject (or to nothing). */
export interface ActivityDocMapping {
  /** `null`: the document does not take part. */
  classification: ActivityClassification | null;
}

/** Everything one update run writes, in one transaction. */
export interface ActivityTableWrite {
  state: ActivityFeedState;
  events: ActivityEvent[];
  entries: Array<{ entryId: string; eventId: string; trusted: boolean }>;
  docMappings: Array<{ docId: string; mapping: ActivityDocMapping }>;
  subjectFields: Array<{ subjectDocId: string; fields: Record<string, unknown> }>;
  /** Drop every cached document mapping first (rules changed). */
  clearDocMappings?: boolean;
}

/** Keyset position for paging feeds (newest first). */
export interface ActivityCursor {
  lastTime: number;
  id: string;
}

export interface ActivityQuery {
  /** Feeds to read; absent = all feeds in the table. */
  feedKeys?: readonly string[];
  subjectDocId?: string;
  actorKeys?: readonly string[];
  excludeActorKeys?: readonly string[];
  verbs?: readonly string[];
  /** Only events whose last entry is at or after this time. */
  since?: number;
  /** Continue after this event (from {@link ActivityQueryResult.nextCursor}). */
  after?: ActivityCursor | null;
  /** Default 50, at most 500. */
  limit?: number;
}

export interface ActivityQueryResult {
  /** Newest first (by last entry time, then id). */
  events: ActivityEvent[];
  nextCursor: ActivityCursor | null;
}

/** Storage of activity feeds; one table can hold the feeds of many databases and tenants. */
export interface ActivityTable {
  readState(feedKey: string): Promise<ActivityFeedState | null>;
  readDocMappings(feedKey: string, docIds: readonly string[]): Promise<Map<string, ActivityDocMapping>>;
  readSubjectFields(feedKey: string, subjectDocIds: readonly string[]): Promise<Map<string, Record<string, unknown>>>;
  /** Events of these subjects whose last entry is at or after `since`. */
  readRecentEvents(feedKey: string, subjectDocIds: readonly string[], since: number): Promise<ActivityEvent[]>;
  /** Event id and witness state of entries already in the feed. */
  readEntries(feedKey: string, entryIds: readonly string[]): Promise<Map<string, { eventId: string; trusted: boolean }>>;
  readEvents(eventIds: readonly string[]): Promise<ActivityEvent[]>;
  write(feedKey: string, change: ActivityTableWrite): Promise<void>;
  query(query: ActivityQuery): Promise<ActivityQueryResult>;
  /** Remove events whose last entry is older than `before` (and their entries). Returns the number removed. */
  prune(feedKey: string, before: number): Promise<number>;
  /** Remove a feed completely (it is rebuilt on the next update). */
  clear(feedKey: string): Promise<void>;
}

export const ACTIVITY_QUERY_DEFAULT_LIMIT = 50;
export const ACTIVITY_QUERY_MAX_LIMIT = 500;

/** Clamp a requested page size. */
export function activityQueryLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return ACTIVITY_QUERY_DEFAULT_LIMIT;
  return Math.max(1, Math.min(ACTIVITY_QUERY_MAX_LIMIT, Math.floor(limit)));
}

/** Newest-first order of events (also the keyset order of {@link ActivityCursor}). */
export function compareActivityEvents(a: { lastTime: number; id: string }, b: { lastTime: number; id: string }): number {
  if (a.lastTime !== b.lastTime) return b.lastTime - a.lastTime;
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}
