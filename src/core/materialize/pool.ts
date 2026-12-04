/**
 * Runs materialization tasks (see materializeCore) outside the main thread.
 * The database hands a pool a window of documents during a bulk pass (the
 * summary build after a sync, a cold start) and gets back what the indexes
 * need, without Automerge work in its own thread.
 */
import { materializeDocuments, type MaterializeDeps, type MaterializeResult, type MaterializeTask } from "./materializeCore";

export interface MaterializationPool {
  /** Number of workers (parallel tasks). */
  readonly size: number;
  /** Materializes the tasks, results in task order. */
  run(tasks: MaterializeTask[]): Promise<MaterializeResult[]>;
  /** Ends the workers. */
  close(): Promise<void>;
}

/** A pool without workers: runs the tasks in this thread (tests, fallback). */
export class InlineMaterializationPool implements MaterializationPool {
  readonly size = 1;
  private readonly deps: MaterializeDeps;

  constructor(subtle: SubtleCrypto) {
    this.deps = { subtle, verifyKeys: new Map(), aesKeys: new Map() };
  }

  async run(tasks: MaterializeTask[]): Promise<MaterializeResult[]> {
    return materializeDocuments(tasks, this.deps);
  }

  async close(): Promise<void> {}
}

/**
 * Splits `tasks` into `parts` contiguous slices of similar payload size, so
 * each worker gets about the same amount of work.
 */
export function splitTasks(tasks: MaterializeTask[], parts: number): MaterializeTask[][] {
  if (parts <= 1 || tasks.length <= 1) return [tasks];
  const weight = (task: MaterializeTask) =>
    (task.snapshot?.data.byteLength ?? 0) + task.entries.reduce((sum, entry) => sum + entry.data.byteLength, 0) + 256;
  const total = tasks.reduce((sum, task) => sum + weight(task), 0);
  const target = total / parts;
  const slices: MaterializeTask[][] = [];
  let current: MaterializeTask[] = [];
  let currentWeight = 0;
  for (const task of tasks) {
    current.push(task);
    currentWeight += weight(task);
    if (currentWeight >= target && slices.length < parts - 1) {
      slices.push(current);
      current = [];
      currentWeight = 0;
    }
  }
  if (current.length > 0) slices.push(current);
  return slices;
}
