/**
 * Finds out which past verdicts a change of the directory can affect
 * (docs/history-index.md, "Access control").
 *
 * Policies, rules, grants, witnesses and admin keys count from their trusted
 * time on: an entry is judged against the directory as it was at the entry's
 * own trusted time (docs/accesscontrol.md §8). So a revision that is new,
 * changed or gone affects only entries from its trusted time on. A derived
 * index keeps an {@link AccessTimeline} of the revisions it was built with
 * (bounded in size, whatever the size of the directory) and later asks
 * {@link accessTimelineChangedFrom} for the earliest time that may differ:
 * usually "now", for a revision that arrived late its own, earlier time.
 */

/** One directory revision that write verdicts depend on. */
export interface AccessRevision {
  /** Trusted time the revision counts from. */
  t: number;
  /** Its content, serialized deterministically. */
  key: string;
}

export interface AccessTimelineCheckpoint {
  /** Covers all revisions with a trusted time up to `t`. */
  t: number;
  /** Digest of those revisions, in order. */
  digest: string;
  /** Time of the next revision after `t` (`null`: there was none). */
  next: number | null;
}

/** The revisions as digests at some points in time, ascending. */
export type AccessTimeline = AccessTimelineCheckpoint[];

/** The newest revisions get a checkpoint each; before that they thin out exponentially. */
const DENSE_CHECKPOINTS = 16;

/**
 * 64-bit FNV-1a-style digest. Not a security boundary: the input is what the
 * tenant's admin signed, and a collision only means a missed re-check.
 */
export function accessDigest(text: string, seed = ""): string {
  let a = 0x811c9dc5;
  let b = 0x9e3779b9;
  const input = `${seed}\u0000${text}`;
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    a = Math.imul(a ^ code, 0x01000193);
    b = Math.imul(b ^ code, 0x85ebca6b);
    b ^= b >>> 13;
  }
  return (a >>> 0).toString(16).padStart(8, "0") + (b >>> 0).toString(16).padStart(8, "0");
}

/** Every distinct time with the digest of all revisions up to it. */
function digestsByTime(revisions: AccessRevision[]): Array<{ t: number; digest: string }> {
  const sorted = [...revisions].sort((a, b) => a.t - b.t); // stable: ties keep the directory's order
  const out: Array<{ t: number; digest: string }> = [];
  let digest = "";
  for (const revision of sorted) {
    digest = accessDigest(`${revision.t}:${revision.key}`, digest);
    const last = out[out.length - 1];
    if (last && last.t === revision.t) last.digest = digest;
    else out.push({ t: revision.t, digest });
  }
  return out;
}

export function buildAccessTimeline(revisions: AccessRevision[]): AccessTimeline {
  const all = digestsByTime(revisions);
  const out: AccessTimeline = [];
  let step = 1;
  for (let i = all.length - 1; i >= 0; i -= step) {
    out.push({ ...all[i], next: all[i + 1]?.t ?? null });
    if (out.length > DENSE_CHECKPOINTS) step *= 2;
  }
  return out.reverse();
}

/**
 * The earliest trusted time whose verdicts may differ between `stored` and
 * `revisions` (entries at or after it), `-Infinity` for all of them, or
 * `null` when nothing changed.
 */
export function accessTimelineChangedFrom(stored: AccessTimeline, revisions: AccessRevision[]): number | null {
  const now = digestsByTime(revisions);
  if ((stored[stored.length - 1]?.digest ?? "") === (now[now.length - 1]?.digest ?? "")) return null;
  // The last checkpoint up to which both have the same revisions.
  let i = now.length - 1;
  for (let c = stored.length - 1; c >= 0; c--) {
    const checkpoint = stored[c];
    while (i >= 0 && now[i].t > checkpoint.t) i--;
    if (i >= 0 && now[i].digest === checkpoint.digest) {
      return Math.min(checkpoint.next ?? Infinity, now[i + 1]?.t ?? Infinity);
    }
  }
  return stored.length === 0 ? now[0].t : -Infinity;
}
