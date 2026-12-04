/**
 * MaterializationPool on Node worker threads.
 */
import * as path from "path";
import { Worker } from "worker_threads";

import { splitTasks, type MaterializationPool } from "../../core/materialize/pool";
import type { MaterializeResult, MaterializeTask } from "../../core/materialize/materializeCore";

export interface NodeMaterializationPoolOptions {
  /** Number of worker threads (default: 4). */
  size?: number;
  /** The worker script (default: materializeWorker.js next to this file). */
  workerScript?: string;
}

interface PoolWorker {
  worker: Worker;
  pending: Map<number, (results: MaterializeResult[]) => void>;
}

export class NodeMaterializationPool implements MaterializationPool {
  readonly size: number;
  private readonly workerScript: string;
  private workers: PoolWorker[] = [];
  private nextId = 1;

  constructor(options: NodeMaterializationPoolOptions = {}) {
    this.size = Math.max(1, options.size ?? 4);
    this.workerScript = options.workerScript ?? path.join(__dirname, "materializeWorker.js");
  }

  private worker(index: number): PoolWorker {
    let entry = this.workers[index];
    if (!entry) {
      const worker = new Worker(this.workerScript);
      worker.unref();
      const pending = new Map<number, (results: MaterializeResult[]) => void>();
      worker.on("message", (message: { id: number; results: MaterializeResult[] }) => {
        const resolve = pending.get(message.id);
        pending.delete(message.id);
        resolve?.(message.results);
      });
      worker.on("error", (error) => {
        // Every task of the dead worker falls back to the main thread.
        for (const [id, resolve] of pending) {
          pending.delete(id);
          resolve([]);
        }
        this.workers[index] = undefined as unknown as PoolWorker;
        void error;
      });
      entry = { worker, pending };
      this.workers[index] = entry;
    }
    return entry;
  }

  async run(tasks: MaterializeTask[]): Promise<MaterializeResult[]> {
    if (tasks.length === 0) return [];
    const slices = splitTasks(tasks, Math.min(this.size, tasks.length));
    const parts = await Promise.all(
      slices.map((slice, index) => {
        const { worker, pending } = this.worker(index);
        const id = this.nextId++;
        return new Promise<MaterializeResult[]>((resolve) => {
          pending.set(id, resolve);
          worker.postMessage({ id, tasks: slice });
        }).then((results) =>
          // A worker that failed answers nothing: report its tasks as not done.
          results.length === slice.length
            ? results
            : slice.map((task) => ({ docId: task.docId, ok: false as const, reason: "worker" })),
        );
      }),
    );
    return parts.flat();
  }

  async close(): Promise<void> {
    const workers = this.workers.filter(Boolean);
    this.workers = [];
    await Promise.all(workers.map(({ worker }) => worker.terminate()));
  }
}
