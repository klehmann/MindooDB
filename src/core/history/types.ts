/**
 * The history index (docs/history-index.md): per document and tracked field
 * every value it ever had, with the time span it was valid in, kept locally
 * so that points in time, periods, durations and trends are answered by one
 * query instead of materializing the database once per point in time.
 */
import type { TimeBasis } from "../query/types";
import { normalizeDocIdPrefixes } from "../utils/idGeneration";

/** Field of the `dbsetup` document holding the {@link HistoryConfig}. */
export const HISTORY_SETUP_FIELD = "historySetup";

/** At most this many tracked fields (each one is a column pair of the version table). */
export const MAX_HISTORY_FIELDS = 32;

/**
 * Configuration of the history index, stored in the synced `dbsetup`
 * document (`db.setHistorySetup()`); every device builds its own index from
 * what it can decrypt. Opt-in: without `enabled: true` nothing is built.
 */
export interface HistoryConfig {
  enabled?: boolean;
  /**
   * Document field paths to track (dot paths like `deal.amount` are
   * allowed). Omitted or empty: the `include` list of the summary setup.
   * At most {@link MAX_HISTORY_FIELDS}.
   */
  fields?: string[];
  /** Clock of the spans (see `TimeBasis`). Default `"trusted"`. */
  timeBasis?: TimeBasis;
  /**
   * Changes of the same author (signing key) within this many seconds of
   * each other form one version, stamped with the time of the last of them.
   * Default 0: every point in time is kept, and every answer equals a
   * time-travel instance. Useful only for data saved very often; note that
   * an AI agent signs with its user's key.
   */
  coalesceSeconds?: number;
  /**
   * Changes of one AI-agent run (the same `ChangeAttribution.runId`, in a
   * row, by the same signing key) form one version, stamped with the time
   * of the last of them, so an agent that sets four fields in four tool
   * calls counts as one change. Changes without a run id are never merged.
   * Deletions and undeletions end a run. `asOf` and `compareAt` stay exact:
   * a document whose run spans the requested point in time is replayed for
   * that point. Default `false`.
   */
  coalesceAgentRuns?: boolean;
  /**
   * Keep spans that ended within this many days (spans still valid are
   * always kept). Applies to the index only, never to the store. Omit for
   * no limit.
   */
  retentionDays?: number;
  /** Only documents whose id matches one of these prefixes (as in `SummaryConfig.idPrefixes`). */
  idPrefixes?: string[];
}

/** {@link HistoryConfig} with defaults applied. */
export interface ResolvedHistoryConfig {
  enabled: boolean;
  fields: string[];
  timeBasis: TimeBasis;
  coalesceMs: number;
  coalesceAgentRuns: boolean;
  /** `null` for no limit. */
  retentionMs: number | null;
  idPrefixes: string[] | null;
}

export const DEFAULT_HISTORY_COALESCE_SECONDS = 0;

/** A config as stored (unknown keys and invalid values dropped), or `undefined`. */
export function sanitizeHistoryConfig(value: unknown): HistoryConfig | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const config: HistoryConfig = {};
  if (typeof raw.enabled === "boolean") config.enabled = raw.enabled;
  if (Array.isArray(raw.fields)) {
    const fields = raw.fields.filter((field): field is string => isValidHistoryField(field));
    config.fields = [...new Set(fields)];
  }
  if (raw.timeBasis === "author" || raw.timeBasis === "trusted") config.timeBasis = raw.timeBasis;
  if (typeof raw.coalesceAgentRuns === "boolean") config.coalesceAgentRuns = raw.coalesceAgentRuns;
  if (typeof raw.coalesceSeconds === "number" && Number.isFinite(raw.coalesceSeconds) && raw.coalesceSeconds >= 0) {
    config.coalesceSeconds = raw.coalesceSeconds;
  }
  if (typeof raw.retentionDays === "number" && Number.isFinite(raw.retentionDays) && raw.retentionDays > 0) {
    config.retentionDays = raw.retentionDays;
  }
  if (Array.isArray(raw.idPrefixes)) {
    config.idPrefixes = raw.idPrefixes.filter((prefix): prefix is string => typeof prefix === "string" && prefix.length > 0);
  }
  return config;
}

/** A trackable field path: no `_` segment (internal fields), no empty segment. */
export function isValidHistoryField(field: unknown): field is string {
  return (
    typeof field === "string" &&
    field.length > 0 &&
    field.length <= 200 &&
    field.split(".").every((segment) => segment.length > 0 && !segment.startsWith("_"))
  );
}

/**
 * Defaults applied. `summaryInclude` supplies the fields when the config
 * names none.
 */
export function resolveHistoryConfig(config: HistoryConfig | null | undefined, summaryInclude: string[] = []): ResolvedHistoryConfig {
  const fields = (config?.fields && config.fields.length > 0 ? config.fields : summaryInclude).filter(isValidHistoryField);
  const unique = [...new Set(fields)].slice(0, MAX_HISTORY_FIELDS);
  return {
    enabled: config?.enabled === true,
    fields: unique,
    timeBasis: config?.timeBasis ?? "trusted",
    coalesceMs: Math.round((config?.coalesceSeconds ?? DEFAULT_HISTORY_COALESCE_SECONDS) * 1000),
    coalesceAgentRuns: config?.coalesceAgentRuns === true,
    retentionMs: config?.retentionDays ? Math.round(config.retentionDays * 86_400_000) : null,
    idPrefixes: normalizeDocIdPrefixes(config?.idPrefixes) ?? null,
  };
}

/**
 * Identity of what the rows contain: a different fingerprint means the
 * index is rebuilt from scratch.
 */
export function historyConfigFingerprint(config: ResolvedHistoryConfig): string {
  return JSON.stringify([
    1,
    config.fields,
    config.timeBasis,
    config.coalesceMs,
    config.coalesceAgentRuns,
    config.retentionMs,
    config.idPrefixes,
  ]);
}

/**
 * One version of a document: the tracked field values valid from `from`
 * (inclusive) to `to` (exclusive; `null` = still valid). A document that is
 * deleted (or not created yet) has no version for that time.
 */
export interface HistoryVersion {
  from: number;
  to: number | null;
  /** Values in the order of the index's fields; `undefined` = field absent. */
  values: unknown[];
  /** Signing key (PEM) of the author of the change that started the version. */
  author: string | null;
  /**
   * Start of the merged changes (agent run or `coalesceSeconds`) whose last
   * change is `from`. Between `runFrom` and `from` the document had
   * intermediate states the index does not keep; absent when nothing was merged.
   */
  runFrom?: number;
  /**
   * The AI agent behind the version: the attribution of the last agent change
   * among the changes that started it. Absent for changes made by the user.
   */
  agent?: HistoryAgent;
}

/** What an agent change said about itself (`ChangeAttribution`, without the format version). */
export interface HistoryAgent {
  via: string;
  app?: string;
  tool?: string;
  model?: string;
  runId?: string;
  confirmed?: boolean;
}

/**
 * The changes of one agent run on one document (the run index): every agent
 * change, whatever field it touched. Without a `runId` each change is a run
 * of its own.
 */
export interface HistoryRunRecord {
  /** The run's key: its `runId`, or `~<entry id>` for a change without one. */
  run: string;
  runId: string | null;
  /** Time of the first and the last change of the run on this document. */
  from: number;
  to: number;
  /** Signing key (PEM) of the user the agent acted for. */
  author: string | null;
  via: string;
  app?: string;
  model?: string;
  /** Tools of the run's changes, in order of first use. */
  tools: string[];
  /** Top-level fields the run changed on this document. */
  fields: string[];
  /** Number of changes. */
  entries: number;
  /** Every change was confirmed by the user before it ran. */
  confirmed: boolean;
}

/** The versions of one document, as the index stores them. */
export interface HistoryDocument {
  docId: string;
  /** Decryption key id of the document (purge on key removal). */
  keyId: string | null;
  versions: HistoryVersion[];
  /** The agent runs on this document (the run index). */
  runs?: HistoryRunRecord[];
}

export type HistoryIndexState =
  | "disabled"
  | "idle"
  | "building"
  | "catching-up"
  | "ready"
  | "paused"
  | "error";

/** Progress and coverage of the history index (`db.getHistoryIndexStatus()`). */
export interface HistoryIndexStatus {
  /**
   * `disabled`: no enabled `historySetup`. `idle`: enabled, nothing built
   * yet. `building`: the first build (or a rebuild after a config change)
   * runs. `catching-up`: new entries are being added. `ready`: up to date
   * with the store as of {@link coveredUntil}. `paused`: a build was
   * aborted and continues with the next update. `error`: see `lastError`.
   */
  state: HistoryIndexState;
  fields: string[];
  timeBasis: TimeBasis;
  /** Store entries of the current run: done and total (total known after the first scan). */
  entriesDone: number;
  entriesTotal: number;
  docsDone: number;
  docsTotal: number;
  /** Estimated remaining time of the current run, from its rate so far. */
  etaMs: number | null;
  /**
   * The index answers exactly for points in time in
   * [`coveredFrom`, `coveredUntil`]: `coveredFrom` is the retention limit
   * (or `null` for the whole history), `coveredUntil` the time of the last
   * completed update (`null` while the first build runs).
   */
  coveredFrom: number | null;
  coveredUntil: number | null;
  /** Documents, versions and field spans in the index. */
  docs: number;
  versions: number;
  rows: number;
  /** Bytes the index takes in SQLite (`null` when unknown, e.g. memory). */
  sizeBytes: number | null;
  /** `sqlite` (a HistoryTable on the cache store) or `memory`. */
  storage: "sqlite" | "memory";
  /**
   * Databases with access control: documents for which the access rules could
   * not be evaluated at the last update (e.g. the directory was not
   * readable). They are incomplete and judged again at the next update;
   * until then the index does not claim full coverage.
   */
  undecidedDocs: number;
  lastError: string | null;
}

export interface HistoryIndexUpdateOptions {
  /** Stops the run after the current batch; it continues with the next update. */
  signal?: AbortSignal;
  /** Progress of this run (about twice a second, and at the end). */
  onProgress?: (status: HistoryIndexStatus) => void;
}
