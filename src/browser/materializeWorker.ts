/**
 * Entry of `mindoodb/materialize-worker`: a Web Worker script for
 * `WorkerMaterializationPool` (see core/materialize/workerPool.ts).
 *
 * Built on its own (scripts/build-materialize-worker.mjs) so a worker loads
 * only the materialization code (~140 KB) instead of the whole browser
 * bundle. Automerge stays an import, the app's bundler resolves it (and its
 * wasm). In the app's worker file:
 *
 * ```ts
 * import "mindoodb/materialize-worker";
 * ```
 */
import { installMaterializeWorker, type MaterializeWorkerScope } from "../core/materialize/workerPool";

installMaterializeWorker(self as unknown as MaterializeWorkerScope);
