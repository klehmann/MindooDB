/**
 * Argon2id for guest ticket PINs (docs/accesscontrol.md §6.14) off the event
 * loop: one PIN check costs about half a second of CPU in JavaScript, which
 * would stall every other request of the server. A small pool of worker
 * threads computes the tag; the comparison stays in the main thread.
 *
 * The worker loads the same Argon2id module the rest of MindooDB uses (the
 * compiled `.js`, or the `.ts` source under the tests, which Node runs with
 * type stripping).
 */

import { Worker } from "worker_threads";
import { availableParallelism, cpus } from "os";

import type { GuestTicketPinHash } from "../../core/guestTickets";
import { guestTicketPinParamsAcceptable, normalizeGuestTicketPin, verifyGuestTicketPin } from "../../core/guestTickets";

/** Longest a PIN check may take before it counts as failed (busy server). */
const PIN_CHECK_TIMEOUT_MS = 30_000;

interface Job {
  id: number;
  resolve: (tag: Uint8Array) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

function fromBase64(value: string): Uint8Array {
  return new Uint8Array(Buffer.from(value, "base64"));
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  let diff = a.length ^ b.length;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

const WORKER_SOURCE = `
const { parentPort, workerData } = require("worker_threads");
const { argon2id } = require(workerData.modulePath);
parentPort.on("message", (job) => {
  try {
    const tag = argon2id(job.pin, job.salt, job.params);
    parentPort.postMessage({ id: job.id, tag });
  } catch (error) {
    parentPort.postMessage({ id: job.id, error: String(error && error.message || error) });
  }
});
`;

/** A pool of worker threads that verify guest ticket PINs. */
export class GuestTicketPinWorkerPool {
  private workers: Worker[] = [];
  private next = 0;
  private jobs = new Map<number, Job>();
  private jobId = 0;
  private readonly size: number;
  /** Null when the module cannot be located (a bundled server): then PINs are checked inline. */
  private readonly modulePath: string | null;

  constructor(options?: { size?: number }) {
    const cores = typeof availableParallelism === "function" ? availableParallelism() : cpus().length;
    this.size = Math.max(1, Math.min(options?.size ?? 2, cores));
    let modulePath: string | null = null;
    try {
      modulePath = require.resolve("../../core/crypto/argon2id");
    } catch {
      console.warn("[GuestTicketPinWorkerPool] Argon2id module not found next to the server; checking PINs inline");
    }
    this.modulePath = modulePath;
  }

  private worker(): Worker {
    if (this.workers.length < this.size) {
      const worker = new Worker(WORKER_SOURCE, { eval: true, workerData: { modulePath: this.modulePath } });
      worker.unref();
      worker.on("message", (message: { id: number; tag?: Uint8Array; error?: string }) => {
        const job = this.jobs.get(message.id);
        if (!job) return;
        this.jobs.delete(message.id);
        clearTimeout(job.timer);
        if (message.tag) job.resolve(new Uint8Array(message.tag));
        else job.reject(new Error(message.error ?? "PIN check failed"));
      });
      worker.on("error", (error) => {
        // A broken worker fails its jobs and is replaced on the next call.
        this.workers = this.workers.filter((w) => w !== worker);
        for (const [id, job] of this.jobs) {
          clearTimeout(job.timer);
          job.reject(error);
          this.jobs.delete(id);
        }
      });
      this.workers.push(worker);
      return worker;
    }
    const worker = this.workers[this.next % this.workers.length];
    this.next += 1;
    return worker;
  }

  /** Same result as `verifyGuestTicketPin`, computed in a worker thread. */
  async verify(pin: string, hash: GuestTicketPinHash): Promise<boolean> {
    if (!guestTicketPinParamsAcceptable(hash)) throw new Error("guest ticket: PIN parameters out of bounds");
    if (!this.modulePath) return verifyGuestTicketPin(pin, hash);
    const expected = fromBase64(hash.hash);
    const params = {
      memoryKiB: hash.memoryKiB,
      iterations: hash.iterations,
      parallelism: hash.parallelism,
      hashLength: expected.length >= 16 && expected.length <= 64 ? expected.length : 32,
    };
    const id = ++this.jobId;
    const tag = await new Promise<Uint8Array>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.jobs.delete(id);
        reject(new Error("PIN check timed out"));
      }, PIN_CHECK_TIMEOUT_MS);
      this.jobs.set(id, { id, resolve, reject, timer });
      this.worker().postMessage({
        id,
        pin: new TextEncoder().encode(normalizeGuestTicketPin(pin)),
        salt: fromBase64(hash.salt),
        params,
      });
    });
    return equalBytes(tag, expected);
  }

  async close(): Promise<void> {
    const workers = this.workers;
    this.workers = [];
    await Promise.all(workers.map((w) => w.terminate()));
  }
}
