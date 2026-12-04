import type { SqliteExecutor, SqliteValue } from "../appendonlystores/sqlite/SqliteDriver";
import { migrateSchema } from "../appendonlystores/sqlite/sqliteSchema";
import {
  activityQueryLimit,
  type ActivityDocMapping,
  type ActivityEvent,
  type ActivityFeedState,
  type ActivityQuery,
  type ActivityQueryResult,
  type ActivityTable,
  type ActivityTableWrite,
} from "./types";

export interface SqliteActivityTableOptions {
  /** Prefix for the table names, so the table can share a database. */
  tablePrefix?: string;
  /** Wrap writes in `BEGIN IMMEDIATE` / `COMMIT` (default `true`). */
  explicitTransactions?: boolean;
}

const IN_CHUNK = 400;

function placeholders(count: number): string {
  return new Array(count).fill("?").join(", ");
}

function decodeEvent(row: Record<string, unknown>): ActivityEvent {
  const untrusted = Number(row.untrusted);
  const event: ActivityEvent = {
    id: String(row.event_id),
    feedKey: String(row.feed_key),
    subjectDocId: String(row.subject_doc_id),
    verb: String(row.verb),
    actorKey: String(row.actor_key),
    firstTime: Number(row.first_time),
    lastTime: Number(row.last_time),
    trusted: untrusted === 0,
    untrusted,
    entryCount: Number(row.entry_count),
    docs: JSON.parse(String(row.docs_json)) as ActivityEvent["docs"],
  };
  if (row.kind !== null && row.kind !== undefined) event.kind = String(row.kind);
  if (row.fields_json !== null && row.fields_json !== undefined) {
    event.fields = JSON.parse(String(row.fields_json)) as Record<string, unknown>;
  }
  if (Number(row.highlight) === 1) event.highlight = true;
  return event;
}

const EVENT_COLUMNS =
  "event_id, feed_key, subject_doc_id, kind, verb, actor_key, first_time, last_time, untrusted, entry_count, docs_json, fields_json, highlight";

/**
 * {@link ActivityTable} on SQLite. Belongs in an encrypted database
 * (SQLCipher) on devices, like the other cache tables: rows are not
 * encrypted by MindooDB. One table holds the feeds of any number of
 * databases and tenants, so a feed across them is one query.
 */
export class SqliteActivityTable implements ActivityTable {
  private readonly prefix: string;
  private readonly explicitTransactions: boolean;
  private initialized: Promise<void> | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly executor: SqliteExecutor,
    options: SqliteActivityTableOptions = {},
  ) {
    this.prefix = options.tablePrefix ?? "";
    if (!/^[A-Za-z0-9_]*$/.test(this.prefix)) {
      throw new Error(`Invalid SQLite table prefix: ${this.prefix}`);
    }
    this.explicitTransactions = options.explicitTransactions !== false;
  }

  private init(): Promise<void> {
    if (!this.initialized) this.initialized = this.createSchema();
    return this.initialized;
  }

  private createSchema(): Promise<void> {
    const p = this.prefix;
    return migrateSchema(this.executor, {
      prefix: p,
      component: "activity",
      // Derived data: rebuilt from the stores when its format is too new.
      onIncompatible: "reset",
      drop: async (executor) => {
        for (const table of ["activity_state", "activity_event", "activity_entry", "activity_doc", "activity_subject"]) {
          await executor.exec(`DROP TABLE IF EXISTS ${p}${table}`);
        }
      },
      steps: [
        {
          version: 1,
          run: async (executor) => {
            await executor.exec(`
CREATE TABLE IF NOT EXISTS ${p}activity_state (
  feed_key TEXT PRIMARY KEY NOT NULL,
  state_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ${p}activity_event (
  event_id TEXT PRIMARY KEY NOT NULL,
  feed_key TEXT NOT NULL,
  subject_doc_id TEXT NOT NULL,
  kind TEXT,
  verb TEXT NOT NULL,
  actor_key TEXT NOT NULL,
  first_time INTEGER NOT NULL,
  last_time INTEGER NOT NULL,
  untrusted INTEGER NOT NULL,
  entry_count INTEGER NOT NULL,
  docs_json TEXT NOT NULL,
  fields_json TEXT,
  highlight INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ${p}activity_event_time ON ${p}activity_event (last_time DESC, event_id DESC);
CREATE INDEX IF NOT EXISTS ${p}activity_event_subject ON ${p}activity_event (feed_key, subject_doc_id, last_time);
CREATE INDEX IF NOT EXISTS ${p}activity_event_feed ON ${p}activity_event (feed_key, last_time);
CREATE TABLE IF NOT EXISTS ${p}activity_entry (
  feed_key TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  trusted INTEGER NOT NULL,
  PRIMARY KEY (feed_key, entry_id)
);
CREATE INDEX IF NOT EXISTS ${p}activity_entry_event ON ${p}activity_entry (event_id);
CREATE TABLE IF NOT EXISTS ${p}activity_doc (
  feed_key TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  mapping_json TEXT NOT NULL,
  PRIMARY KEY (feed_key, doc_id)
);
CREATE TABLE IF NOT EXISTS ${p}activity_subject (
  feed_key TEXT NOT NULL,
  subject_doc_id TEXT NOT NULL,
  fields_json TEXT NOT NULL,
  PRIMARY KEY (feed_key, subject_doc_id)
);
`);
          },
        },
      ],
    });
  }

  /** Runs `work` after every earlier call settled (one statement sequence at a time). */
  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async selectIn(
    sqlBefore: string,
    leadingParams: SqliteValue[],
    ids: readonly string[],
    sqlAfter = "",
  ): Promise<Record<string, unknown>[]> {
    await this.init();
    const rows: Record<string, unknown>[] = [];
    for (let i = 0; i < ids.length; i += IN_CHUNK) {
      const chunk = ids.slice(i, i + IN_CHUNK);
      const part = await this.enqueue(() =>
        this.executor.all(`${sqlBefore} (${placeholders(chunk.length)})${sqlAfter}`, [...leadingParams, ...chunk]),
      );
      rows.push(...part);
    }
    return rows;
  }

  async readState(feedKey: string): Promise<ActivityFeedState | null> {
    await this.init();
    const row = await this.enqueue(() =>
      this.executor.get(`SELECT state_json FROM ${this.prefix}activity_state WHERE feed_key = ?`, [feedKey]),
    );
    return row ? (JSON.parse(String(row.state_json)) as ActivityFeedState) : null;
  }

  async readDocMappings(feedKey: string, docIds: readonly string[]): Promise<Map<string, ActivityDocMapping>> {
    const rows = await this.selectIn(
      `SELECT doc_id, mapping_json FROM ${this.prefix}activity_doc WHERE feed_key = ? AND doc_id IN`,
      [feedKey],
      docIds,
    );
    return new Map(rows.map((row) => [String(row.doc_id), JSON.parse(String(row.mapping_json)) as ActivityDocMapping]));
  }

  async readSubjectFields(feedKey: string, subjectDocIds: readonly string[]): Promise<Map<string, Record<string, unknown>>> {
    const rows = await this.selectIn(
      `SELECT subject_doc_id, fields_json FROM ${this.prefix}activity_subject WHERE feed_key = ? AND subject_doc_id IN`,
      [feedKey],
      subjectDocIds,
    );
    return new Map(
      rows.map((row) => [String(row.subject_doc_id), JSON.parse(String(row.fields_json)) as Record<string, unknown>]),
    );
  }

  async readRecentEvents(feedKey: string, subjectDocIds: readonly string[], since: number): Promise<ActivityEvent[]> {
    const rows = await this.selectIn(
      `SELECT ${EVENT_COLUMNS} FROM ${this.prefix}activity_event WHERE feed_key = ? AND last_time >= ? AND subject_doc_id IN`,
      [feedKey, since],
      subjectDocIds,
    );
    return rows.map(decodeEvent);
  }

  async readEntries(feedKey: string, entryIds: readonly string[]): Promise<Map<string, { eventId: string; trusted: boolean }>> {
    const rows = await this.selectIn(
      `SELECT entry_id, event_id, trusted FROM ${this.prefix}activity_entry WHERE feed_key = ? AND entry_id IN`,
      [feedKey],
      entryIds,
    );
    return new Map(
      rows.map((row) => [String(row.entry_id), { eventId: String(row.event_id), trusted: Number(row.trusted) === 1 }]),
    );
  }

  async readEvents(eventIds: readonly string[]): Promise<ActivityEvent[]> {
    const rows = await this.selectIn(`SELECT ${EVENT_COLUMNS} FROM ${this.prefix}activity_event WHERE event_id IN`, [], eventIds);
    return rows.map(decodeEvent);
  }

  async write(feedKey: string, change: ActivityTableWrite): Promise<void> {
    await this.init();
    const p = this.prefix;
    await this.enqueue(async () => {
      if (this.explicitTransactions) await this.executor.exec("BEGIN IMMEDIATE");
      try {
        if (change.clearDocMappings) {
          await this.executor.run(`DELETE FROM ${p}activity_doc WHERE feed_key = ?`, [feedKey]);
        }
        for (const event of change.events) {
          await this.executor.run(
            `INSERT INTO ${p}activity_event (${EVENT_COLUMNS}) VALUES (${placeholders(13)}) ` +
              `ON CONFLICT (event_id) DO UPDATE SET subject_doc_id = excluded.subject_doc_id, kind = excluded.kind, ` +
              `verb = excluded.verb, actor_key = excluded.actor_key, first_time = excluded.first_time, ` +
              `last_time = excluded.last_time, untrusted = excluded.untrusted, entry_count = excluded.entry_count, ` +
              `docs_json = excluded.docs_json, fields_json = excluded.fields_json, highlight = excluded.highlight`,
            [
              event.id,
              feedKey,
              event.subjectDocId,
              event.kind ?? null,
              event.verb,
              event.actorKey,
              event.firstTime,
              event.lastTime,
              event.untrusted,
              event.entryCount,
              JSON.stringify(event.docs),
              event.fields === undefined ? null : JSON.stringify(event.fields),
              event.highlight ? 1 : 0,
            ],
          );
        }
        for (const entry of change.entries) {
          await this.executor.run(
            `INSERT OR REPLACE INTO ${p}activity_entry (feed_key, entry_id, event_id, trusted) VALUES (?, ?, ?, ?)`,
            [feedKey, entry.entryId, entry.eventId, entry.trusted ? 1 : 0],
          );
        }
        for (const { docId, mapping } of change.docMappings) {
          await this.executor.run(
            `INSERT OR REPLACE INTO ${p}activity_doc (feed_key, doc_id, mapping_json) VALUES (?, ?, ?)`,
            [feedKey, docId, JSON.stringify(mapping)],
          );
        }
        for (const { subjectDocId, fields } of change.subjectFields) {
          await this.executor.run(
            `INSERT OR REPLACE INTO ${p}activity_subject (feed_key, subject_doc_id, fields_json) VALUES (?, ?, ?)`,
            [feedKey, subjectDocId, JSON.stringify(fields)],
          );
        }
        await this.executor.run(
          `INSERT OR REPLACE INTO ${p}activity_state (feed_key, state_json) VALUES (?, ?)`,
          [feedKey, JSON.stringify(change.state)],
        );
        if (this.explicitTransactions) await this.executor.exec("COMMIT");
      } catch (error) {
        if (this.explicitTransactions) await this.executor.exec("ROLLBACK").catch(() => undefined);
        throw error;
      }
    });
  }

  async query(query: ActivityQuery): Promise<ActivityQueryResult> {
    await this.init();
    const limit = activityQueryLimit(query.limit);
    const where: string[] = [];
    const params: SqliteValue[] = [];
    const inList = (column: string, values: readonly string[], negate = false) => {
      if (values.length === 0) {
        if (!negate) where.push("0");
        return;
      }
      where.push(`${column} ${negate ? "NOT IN" : "IN"} (${placeholders(values.length)})`);
      params.push(...values);
    };
    if (query.feedKeys) inList("feed_key", query.feedKeys);
    if (query.subjectDocId !== undefined) {
      where.push("subject_doc_id = ?");
      params.push(query.subjectDocId);
    }
    if (query.actorKeys) inList("actor_key", query.actorKeys);
    if (query.excludeActorKeys) inList("actor_key", query.excludeActorKeys, true);
    if (query.verbs) inList("verb", query.verbs);
    if (query.since !== undefined) {
      where.push("last_time >= ?");
      params.push(query.since);
    }
    if (query.after) {
      where.push("(last_time < ? OR (last_time = ? AND event_id < ?))");
      params.push(query.after.lastTime, query.after.lastTime, query.after.id);
    }
    const sql =
      `SELECT ${EVENT_COLUMNS} FROM ${this.prefix}activity_event` +
      (where.length ? ` WHERE ${where.join(" AND ")}` : "") +
      ` ORDER BY last_time DESC, event_id DESC LIMIT ?`;
    const rows = await this.enqueue(() => this.executor.all(sql, [...params, limit + 1]));
    const events = rows.slice(0, limit).map(decodeEvent);
    const last = events[events.length - 1];
    return {
      events,
      nextCursor: rows.length > limit && last ? { lastTime: last.lastTime, id: last.id } : null,
    };
  }

  async prune(feedKey: string, before: number): Promise<number> {
    await this.init();
    const p = this.prefix;
    return this.enqueue(async () => {
      if (this.explicitTransactions) await this.executor.exec("BEGIN IMMEDIATE");
      try {
        await this.executor.run(
          `DELETE FROM ${p}activity_entry WHERE event_id IN ` +
            `(SELECT event_id FROM ${p}activity_event WHERE feed_key = ? AND last_time < ?)`,
          [feedKey, before],
        );
        const { changes } = await this.executor.run(
          `DELETE FROM ${p}activity_event WHERE feed_key = ? AND last_time < ?`,
          [feedKey, before],
        );
        if (this.explicitTransactions) await this.executor.exec("COMMIT");
        return changes;
      } catch (error) {
        if (this.explicitTransactions) await this.executor.exec("ROLLBACK").catch(() => undefined);
        throw error;
      }
    });
  }

  async clear(feedKey: string): Promise<void> {
    await this.init();
    const p = this.prefix;
    await this.enqueue(async () => {
      if (this.explicitTransactions) await this.executor.exec("BEGIN IMMEDIATE");
      try {
        for (const table of ["activity_state", "activity_event", "activity_entry", "activity_doc", "activity_subject"]) {
          await this.executor.run(`DELETE FROM ${p}${table} WHERE feed_key = ?`, [feedKey]);
        }
        if (this.explicitTransactions) await this.executor.exec("COMMIT");
      } catch (error) {
        if (this.explicitTransactions) await this.executor.exec("ROLLBACK").catch(() => undefined);
        throw error;
      }
    });
  }
}
