import type { VirtualViewUpdateOptions } from "./virtualviews/IVirtualViewDataProvider";

/** So many documents when nothing is known about how long they take. */
const FIRST_BATCH = 50;

/**
 * How many documents a batch of an update run has.
 *
 * With `applyBatchMs` that follows the time batches took, writing them
 * included: a document read from its changes costs a hundred times one from
 * the summary, and the commit of a view in SQLite costs the same for one row
 * as for a thousand. What was learned is kept for the next run, which may be
 * short.
 */
export class BatchSize {
  private learned = FIRST_BATCH;
  private startedAt = 0;
  private milliseconds: number | undefined;
  /** Documents per batch. */
  size = Infinity;

  /** A run begins. */
  start(options: VirtualViewUpdateOptions | undefined, byDefault: number, atLeast = 1): void {
    this.milliseconds = options?.applyBatchMs;
    this.size = Math.max(atLeast, 1, this.milliseconds === undefined ? (options?.applyBatchSize ?? byDefault) : this.learned);
    this.startedAt = Date.now();
  }

  /** A full batch is applied and written. */
  applied(atLeast = 1): void {
    if (this.milliseconds === undefined) return;
    const factor = Math.max(1, this.milliseconds) / Math.max(1, Date.now() - this.startedAt);
    // A single slow batch says little.
    this.learned = Math.max(1, Math.round(this.size * Math.min(4, Math.max(0.25, factor))));
    this.size = Math.max(atLeast, this.learned);
  }

  /** The caller had its turn: the next batch begins. */
  next(): void {
    this.startedAt = Date.now();
  }
}
