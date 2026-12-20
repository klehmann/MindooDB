/**
 * Worker thread of NodeMaterializationPool: materializes the tasks it gets
 * (see core/materialize/materializeCore) and posts the results back.
 */
import { parentPort } from "worker_threads";
import { webcrypto } from "crypto";

import { materializeDocuments, type MaterializeDeps, type MaterializeTask } from "../../core/materialize/materializeCore";
import { nodeSyncEntryCrypto } from "./nodeSyncEntryCrypto";

const deps: MaterializeDeps = {
  subtle: webcrypto.subtle as unknown as SubtleCrypto,
  verifyKeys: new Map(),
  aesKeys: new Map(),
  // node:crypto in this thread: a worker per core does its own hashing,
  // signature checks and AES-GCM, instead of queueing all of them on the
  // shared libuv pool that WebCrypto uses.
  sync: nodeSyncEntryCrypto(),
};

parentPort?.on("message", async (message: { id: number; tasks: MaterializeTask[] }) => {
  parentPort?.postMessage({ id: message.id, results: await materializeDocuments(message.tasks, deps) });
});
