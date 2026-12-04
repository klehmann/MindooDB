/**
 * MaterializationPool on Web Workers (browser, PWA, WebViews of the desktop
 * and mobile apps). The host creates the workers, so its bundler can build
 * the worker script:
 *
 * ```ts
 * // materialize.worker.ts
 * import { installMaterializeWorker } from "mindoodb/browser";
 * installMaterializeWorker(self);
 *
 * // app
 * const pool = new WorkerMaterializationPool({
 *   size: 3,
 *   createWorker: () => new Worker(new URL("./materialize.worker.ts", import.meta.url), { type: "module" }),
 * });
 * tenant.setMaterializationPool(pool);
 * ```
 */
import { splitTasks, type MaterializationPool } from "./pool";
import { materializeDocuments, type MaterializeDeps, type MaterializeResult, type MaterializeTask } from "./materializeCore";

/** What the pool needs of a worker (a Web Worker has it). */
export interface MaterializeWorkerLike {
  postMessage(message: unknown): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(type: "error", listener: (event: unknown) => void): void;
  terminate(): void;
}

/** What the worker script needs of its global scope (a DedicatedWorkerGlobalScope has it). */
export interface MaterializeWorkerScope {
  postMessage(message: unknown): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
}

interface Request {
  id: number;
  tasks: MaterializeTask[];
}

interface Reply {
  id: number;
  results: MaterializeResult[];
}

/** Turns `scope` into a materialization worker (call once in the worker script). */
export function installMaterializeWorker(scope: MaterializeWorkerScope): void {
  const deps: MaterializeDeps = { subtle: globalThis.crypto.subtle, verifyKeys: new Map(), aesKeys: new Map() };
  scope.addEventListener("message", (event) => {
    const request = event.data as Request;
    void materializeDocuments(request.tasks, deps).then((results) =>
      scope.postMessage({ id: request.id, results } satisfies Reply),
    );
  });
}

export interface WorkerMaterializationPoolOptions {
  /** Number of workers (default: 2). */
  size?: number;
  createWorker: () => MaterializeWorkerLike;
}

export class WorkerMaterializationPool implements MaterializationPool {
  readonly size: number;
  private readonly createWorker: () => MaterializeWorkerLike;
  private workers: Array<{ worker: MaterializeWorkerLike; pending: Map<number, (results: MaterializeResult[]) => void> } | undefined> = [];
  private nextId = 1;

  constructor(options: WorkerMaterializationPoolOptions) {
    this.size = Math.max(1, options.size ?? 2);
    this.createWorker = options.createWorker;
  }

  private worker(index: number) {
    let entry = this.workers[index];
    if (!entry) {
      const worker = this.createWorker();
      const pending = new Map<number, (results: MaterializeResult[]) => void>();
      worker.addEventListener("message", (event) => {
        const reply = event.data as Reply;
        const resolve = pending.get(reply.id);
        pending.delete(reply.id);
        resolve?.(reply.results);
      });
      worker.addEventListener("error", () => {
        // The tasks of a failed worker are loaded in the main thread.
        for (const [id, resolve] of pending) {
          pending.delete(id);
          resolve([]);
        }
        this.workers[index] = undefined;
        worker.terminate();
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
          worker.postMessage({ id, tasks: slice } satisfies Request);
        }).then((results) =>
          results.length === slice.length
            ? results
            : slice.map((task) => ({ docId: task.docId, ok: false as const, reason: "worker" })),
        );
      }),
    );
    return parts.flat();
  }

  async close(): Promise<void> {
    const workers = this.workers.filter((entry): entry is NonNullable<typeof entry> => !!entry);
    this.workers = [];
    for (const { worker } of workers) worker.terminate();
  }
}
