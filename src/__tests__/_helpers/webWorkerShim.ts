/**
 * Test helper: runs installMaterializeWorker on a Node worker thread behind
 * the Web Worker interface (postMessage / addEventListener), so the browser
 * pool (WorkerMaterializationPool) can be tested in Node.
 */
import { parentPort } from "worker_threads";

import { installMaterializeWorker } from "../../core/materialize/workerPool";

installMaterializeWorker({
  postMessage: (message) => parentPort!.postMessage(message),
  addEventListener: (_type, listener) => parentPort!.on("message", (data) => listener({ data })),
});
