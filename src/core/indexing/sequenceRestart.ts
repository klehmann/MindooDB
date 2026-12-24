/**
 * Modification sequences that continue across restarts.
 *
 * A process may hand out numbers that it never saves (it ends first), and
 * readers may have stored them as their position. The next process starts from
 * the same saved state, so it must neither reuse those numbers nor take such a
 * position for one of its own. It therefore continues at a random distance:
 * a fixed one would lead every process that starts from this state to the same
 * numbers.
 */

/** With a mean distance of 2^32, 2^53 lasts for two million restarts. */
const MAX_JUMP = 2 ** 33;

/** A range of numbers nobody can be positioned in without having seen a lost run: `start` and `end` excluded. */
export type LostSequenceRange = [number, number];

/** Where a process continues that restored `savedSeq`. */
export function restartSequence(savedSeq: number): number {
  return savedSeq + 1 + Math.floor(Math.random() * MAX_JUMP);
}

/**
 * Whether a reader at `seq` saw writes that were lost. One at the end of a
 * range has not: that is where the process after the loss started, so the
 * reader saw exactly what was restored.
 */
export function isLostPosition(ranges: readonly LostSequenceRange[], seq: number): boolean {
  return ranges.some(([start, end]) => seq > start && seq < end);
}
