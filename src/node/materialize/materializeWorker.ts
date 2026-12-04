/**
 * Worker thread of NodeMaterializationPool: materializes the tasks it gets
 * (see core/materialize/materializeCore) and posts the results back.
 */
import { parentPort } from "worker_threads";
import { webcrypto } from "crypto";

import { materializeDocuments, type MaterializeDeps, type MaterializeTask } from "../../core/materialize/materializeCore";

const deps: MaterializeDeps = {
  subtle: webcrypto.subtle as unknown as SubtleCrypto,
  verifyKeys: new Map(),
  aesKeys: new Map(),
};

parentPort?.on("message", async (message: { id: number; tasks: MaterializeTask[] }) => {
  parentPort?.postMessage({ id: message.id, results: await materializeDocuments(message.tasks, deps) });
});
