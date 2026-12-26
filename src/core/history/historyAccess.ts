/**
 * Access control in the history index (docs/history-index.md, "Access
 * control"): which entries of a document count at which point in time. The
 * verdicts come from {@link DocumentVerdictFold}, the same code that builds a
 * document; this module only asks for them the way a time-travel instance
 * does, once per point in time.
 *
 * A time-travel instance at `t` judges the entries it shows at `t`, in trusted
 * order. On the trusted clock these are always the first ones of that order,
 * so one pass over the document has all answers. On the author clock an entry
 * can become visible that sorts before entries judged already (written late,
 * accepted early); then the verdicts are reached again for the entries visible
 * from there on, because they may differ.
 */
import { compareVerdictOrder, type DocumentVerdictFold } from "../accesscontrol/DocumentVerdictFold";
import type { AccessRevision, AccessTimeline } from "../accesscontrol/accessTimeline";
import type { MaterializeEntry } from "../materialize/materializeCore";
import type { StoreEntry, StoreEntryMetadata } from "../types";

/** The payload of an entry cannot be decrypted here: the document is not readable. */
export class UnreadableEntryError extends Error {}

/** Access control as the index needs it, valid for one update. */
export interface HistoryAccessControl {
  /** See `MindooTenantDirectory.getWriteVerdictStamp`. */
  stamp(): Promise<string | null>;
  /** See `MindooTenantDirectory.getWriteVerdictRevisions`. */
  revisions(): Promise<{ revisions: AccessRevision[]; metadataSignatureSince: number | null }>;
  /** See `MindooTenantDirectory.getSignerVerdictState`. */
  signerState(signingKey: string): Promise<string>;
  /** Whether a content rule can apply to one of these entries. */
  readsContent(metas: StoreEntryMetadata[]): Promise<boolean>;
  /** Creates the folds of one document; `content`: see {@link DocumentVerdictFold}. */
  judge(docId: string, content: "check" | "assume-valid"): () => DocumentVerdictFold;
  /** Runs verdicts without directory syncs in between. */
  run<T>(judge: () => Promise<T>): Promise<T>;
  /** The worker input of an accepted entry. */
  toInput(entry: StoreEntry): Promise<MaterializeEntry>;
}

/** What the stored index was judged with. */
export interface HistoryAccessState {
  stamp: string | null;
  timeline: AccessTimeline;
  metadataSignatureSince: number | null;
  /** Digest per signing key that has entries in the index. */
  signers: Record<string, string>;
}

/** The document changed at `time`: entries `first..last` of its segment are new. */
export interface JudgedPoint {
  time: number;
  /** Index into {@link JudgedDocument.segments}. */
  segment: number;
  /** Entry range in the segment (`first > last`: only entries dropped out). */
  first: number;
  last: number;
  exists: boolean;
}

export interface JudgedDocument {
  /**
   * Accepted entries in the order to apply them. Usually one list; another one
   * starts where an entry accepted for earlier points no longer is.
   */
  segments: StoreEntryMetadata[][];
  points: JudgedPoint[];
  /** A verdict could not be reached: judge the document again later. */
  undecided: boolean;
}

/**
 * The accepted entries of a document at every point in time. `metas` are its
 * entries in time order; `until`: only the state before that time, as one
 * point. `"needs-content"`: judge again with `content: "check"`.
 * `"unreadable"`: a payload cannot be decrypted here.
 */
export async function judgeDocument(options: {
  createFold: () => DocumentVerdictFold;
  metas: StoreEntryMetadata[];
  entries: Map<string, StoreEntry>;
  timeOf(meta: StoreEntryMetadata): number;
  isDeleted(accepted: StoreEntryMetadata[]): boolean;
  until?: number;
}): Promise<JudgedDocument | "needs-content" | "unreadable"> {
  const { createFold, entries, timeOf, isDeleted, until } = options;
  const metas = until === undefined ? options.metas : options.metas.filter((meta) => timeOf(meta) < until);
  const position = new Map(metas.map((meta, i) => [meta.id, i]));
  const inTimeOrder = (a: StoreEntryMetadata, b: StoreEntryMetadata): number => position.get(a.id)! - position.get(b.id)!;
  const out: JudgedDocument = { segments: [], points: [], undecided: false };
  let fold = createFold();
  let lastJudged: StoreEntryMetadata | null = null;
  /** The accepted entries after the previous point. */
  let accepted = new Set<string>();

  try {
    for (let i = 0; i < metas.length; ) {
      const time = until === undefined ? timeOf(metas[i]) : timeOf(metas[metas.length - 1]);
      let end = until === undefined ? i + 1 : metas.length;
      while (end < metas.length && timeOf(metas[end]) === time) end++;
      const arrived = metas.slice(i, end).sort(compareVerdictOrder);
      i = end;
      if (lastJudged === null || compareVerdictOrder(lastJudged, arrived[0]) < 0) {
        await fold.judge(arrived, entries);
        lastJudged = arrived[arrived.length - 1];
      } else {
        const visible = metas.slice(0, end).sort(compareVerdictOrder);
        fold = createFold();
        await fold.judge(visible, entries);
        lastJudged = visible[visible.length - 1];
      }
      if (fold.needsContent) return "needs-content";
      if (!fold.cacheable || fold.authorshipUncertain) out.undecided = true;

      const now = new Set(fold.accepted.map((meta) => meta.id));
      const added = fold.accepted.filter((meta) => !accepted.has(meta.id)).sort(inTimeOrder);
      const dropped = [...accepted].some((id) => !now.has(id));
      accepted = now;
      if (added.length === 0 && !dropped) continue;
      if (dropped || out.segments.length === 0) {
        const before = out.segments[out.segments.length - 1] ?? [];
        out.segments.push(before.filter((meta) => now.has(meta.id)));
      }
      const segment = out.segments[out.segments.length - 1];
      const first = segment.length;
      segment.push(...added);
      out.points.push({
        time,
        segment: out.segments.length - 1,
        first,
        last: segment.length - 1,
        exists: segment.length > 0 && !isDeleted(fold.accepted),
      });
    }
  } catch (error) {
    if (error instanceof UnreadableEntryError) return "unreadable";
    throw error;
  }
  return out;
}
