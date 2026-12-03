/**
 * SQL over an RPC transport: a {@link SqliteExecutor} in one runtime (e.g.
 * Haven's WebView) whose statements run on a SQLite database in another
 * (the native app, which can use SQLCipher). MindooDB's SQLite tables
 * (doc state, summary, full text, cache records) then work unchanged across
 * the bridge.
 *
 * Round trips are the cost of a bridge, so inside a transaction the client
 * sends `exec`/`run` statements together with the next read or the COMMIT
 * in one request ({@link RpcSqliteExecutor}). Blob parameters and results
 * travel as raw bytes over the transport's binary channel, not as JSON.
 */

import type { SqliteExecutor, SqliteValue } from "../sqlite/SqliteDriver";
import { concatBytes, splitBytes } from "./storeRpcCodec";
import { generateRandomUuid } from "../../utils/idGeneration";

export type SqlRpcOpKind = "exec" | "run" | "get" | "all";

export interface SqlRpcOp {
  op: SqlRpcOpKind;
  sql: string;
  /** Parameters; blobs as `{ $blob: n }` (n-th part of the request's bytes). */
  params?: unknown[];
}

export interface SqlRpcRequest {
  /** Marks the request as SQL (transports may share a channel with the store RPC). */
  sql: true;
  /** The database, e.g. Haven's tenant/identity namespace. */
  scope: string;
  /** A connection of the scope: callers with transactions of their own use their own. */
  connection: string;
  /** Hex key for an encrypted database (SQLCipher), sent with every request; the server uses it when it opens the database. */
  key?: string;
  ops: SqlRpcOp[];
  /** Blob parameters, concatenated (see `blobLengths`). */
  blobId?: string;
  blobLengths?: number[];
}

export interface SqlRpcResponse {
  /** One result per executed op: `null` for exec, `{ changes }` for run, a row or rows. */
  results: unknown[];
  /** The op that failed (the ops after it did not run). */
  error?: { index: number; message: string };
  /** Blob values of the results, concatenated. */
  blobId?: string;
  blobLengths?: number[];
}

/** The client's way to reach the server (the store RPC transport fits). */
export interface SqlRpcClientTransport {
  call(request: SqlRpcRequest): Promise<unknown>;
  sendBytes(blobId: string, bytes: Uint8Array): Promise<void>;
  receiveBytes(blobId: string): Promise<Uint8Array>;
}

const BLOB_KEY = "$blob";

/** Replace blobs in `values` by references into `blobs`. */
function packBlobs(values: unknown[], blobs: Uint8Array[]): unknown[] {
  return values.map((value) => {
    if (value instanceof Uint8Array) {
      blobs.push(value);
      return { [BLOB_KEY]: blobs.length - 1 };
    }
    return value;
  });
}

function isBlobRef(value: unknown): value is { $blob: number } {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    typeof (value as Record<string, unknown>)[BLOB_KEY] === "number" &&
    Object.keys(value).length === 1
  );
}

function unpackValue(value: unknown, blobs: Uint8Array[]): unknown {
  if (isBlobRef(value)) {
    const blob = blobs[value.$blob];
    if (!blob) throw new Error("SQL RPC: missing blob");
    return blob;
  }
  return value;
}

function unpackRow(row: Record<string, unknown>, blobs: Uint8Array[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) out[key] = unpackValue(value, blobs);
  return out;
}

function packRow(row: Record<string, unknown>, blobs: Uint8Array[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (value instanceof Uint8Array) {
      blobs.push(value);
      out[key] = { [BLOB_KEY]: blobs.length - 1 };
    } else {
      out[key] = value;
    }
  }
  return out;
}

export interface RpcSqliteExecutorOptions {
  scope: string;
  /** Connection name (default "main"). */
  connection?: string;
  /** Key of an encrypted database, as hex. */
  key?: string;
}

interface DeferredOp {
  op: SqlRpcOp;
  blobs: Uint8Array[];
}

/**
 * {@link SqliteExecutor} over a {@link SqlRpcClientTransport}. Statements of
 * an explicit transaction (`BEGIN …` to `COMMIT`/`ROLLBACK`) that return
 * nothing the caller needs are deferred and sent with the next read or the
 * end of the transaction; an error of a deferred statement is thrown there
 * (and the caller's ROLLBACK undoes the transaction). Outside transactions
 * every call is one request.
 *
 * Use one executor per caller that runs transactions: statements of two
 * callers on one connection would mix into each other's transactions.
 */
export class RpcSqliteExecutor implements SqliteExecutor {
  private readonly scope: string;
  private readonly connection: string;
  private readonly key?: string;
  private inTransaction = false;
  private deferred: DeferredOp[] = [];

  constructor(
    private readonly transport: SqlRpcClientTransport,
    options: RpcSqliteExecutorOptions,
  ) {
    this.scope = options.scope;
    this.connection = options.connection ?? "main";
    this.key = options.key;
  }

  private static classify(sql: string): "begin" | "end" | null {
    const head = sql.trimStart().slice(0, 16).toUpperCase();
    if (head.startsWith("BEGIN")) return "begin";
    if (head.startsWith("COMMIT") || head.startsWith("END") || head.startsWith("ROLLBACK")) return "end";
    return null;
  }

  private async send(ops: DeferredOp[]): Promise<unknown[]> {
    const blobs: Uint8Array[] = [];
    const requestOps: SqlRpcOp[] = ops.map(({ op, blobs: opBlobs }) => {
      if (!op.params || opBlobs.length === 0) return op;
      // Re-number this op's blob references into the request's list.
      const base = blobs.length;
      blobs.push(...opBlobs);
      return { ...op, params: op.params.map((value) => (isBlobRef(value) ? { [BLOB_KEY]: value.$blob + base } : value)) };
    });
    const request: SqlRpcRequest = {
      sql: true,
      scope: this.scope,
      connection: this.connection,
      ...(this.key ? { key: this.key } : {}),
      ops: requestOps,
    };
    if (blobs.length > 0) {
      request.blobId = generateRandomUuid();
      request.blobLengths = blobs.map((blob) => blob.byteLength);
      await this.transport.sendBytes(request.blobId, concatBytes(blobs));
    }
    const response = (await this.transport.call(request)) as SqlRpcResponse;
    const resultBlobs =
      response.blobId && response.blobLengths
        ? splitBytes(await this.transport.receiveBytes(response.blobId), response.blobLengths)
        : [];
    if (response.error) {
      throw new Error(response.error.message);
    }
    return response.results.map((result, index) => {
      const kind = requestOps[index].op;
      if (kind === "all") return (result as Record<string, unknown>[]).map((row) => unpackRow(row, resultBlobs));
      if (kind === "get") return result ? unpackRow(result as Record<string, unknown>, resultBlobs) : undefined;
      return result;
    });
  }

  private op(op: SqlRpcOpKind, sql: string, params?: SqliteValue[]): DeferredOp {
    const blobs: Uint8Array[] = [];
    return { op: params && params.length > 0 ? { op, sql, params: packBlobs(params, blobs) } : { op, sql }, blobs };
  }

  /** Sends the deferred statements plus `last`, returning `last`'s result. */
  private async flushWith(last: DeferredOp): Promise<unknown> {
    const ops = [...this.deferred, last];
    this.deferred = [];
    const results = await this.send(ops);
    return results[results.length - 1];
  }

  async exec(sql: string): Promise<void> {
    const kind = RpcSqliteExecutor.classify(sql);
    if (kind === "begin") {
      // BEGIN goes out with the first statement that needs a round trip.
      this.inTransaction = true;
      this.deferred.push(this.op("exec", sql));
      return;
    }
    if (kind === "end") {
      this.inTransaction = false;
      if (/^\s*ROLLBACK/i.test(sql)) {
        // Statements not sent yet need not run; a BEGIN among them means
        // the server never started the transaction.
        const begun = !this.deferred.some(({ op }) => RpcSqliteExecutor.classify(op.sql) === "begin");
        this.deferred = [];
        if (!begun) return;
        try {
          await this.flushWith(this.op("exec", sql));
        } catch {
          // A failed statement may have ended the transaction already.
        }
        return;
      }
      await this.flushWith(this.op("exec", sql));
      return;
    }
    if (this.inTransaction) {
      this.deferred.push(this.op("exec", sql));
      return;
    }
    await this.flushWith(this.op("exec", sql));
  }

  async run(sql: string, params?: SqliteValue[]): Promise<{ changes: number }> {
    if (this.inTransaction) {
      // The change count is not known before the batch runs.
      this.deferred.push(this.op("run", sql, params));
      return { changes: -1 };
    }
    return (await this.flushWith(this.op("run", sql, params))) as { changes: number };
  }

  async get(sql: string, params?: SqliteValue[]): Promise<Record<string, unknown> | undefined> {
    const row = await this.flushWith(this.op("get", sql, params));
    return (row ?? undefined) as Record<string, unknown> | undefined;
  }

  async all(sql: string, params?: SqliteValue[]): Promise<Record<string, unknown>[]> {
    return (await this.flushWith(this.op("all", sql, params))) as Record<string, unknown>[];
  }
}

/** The server's side of the binary channel (as for the store RPC). */
export interface SqlRpcServerBytes {
  take(blobId: string): Promise<Uint8Array | null>;
  offer(blobId: string, bytes: Uint8Array): Promise<void>;
}

export interface SqlRpcServerOptions {
  /**
   * Open the database of a scope (one connection per `connection` name);
   * `key` is the hex key of an encrypted database, if the client sent one.
   */
  openDatabase(scope: string, connection: string, key: string | undefined): Promise<SqliteExecutor>;
  bytes: SqlRpcServerBytes;
}

function isValidKey(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 500 && !/[\u0000-\u001f]/.test(value);
}

/** Whether a transport request is a SQL request (see {@link SqlRpcRequest.sql}). */
export function isSqlRpcRequest(request: unknown): request is SqlRpcRequest {
  return Boolean(request && typeof request === "object" && (request as { sql?: unknown }).sql === true);
}

/** Runs {@link SqlRpcRequest}s on databases the host opens. */
export class SqlRpcServer {
  private readonly connections = new Map<string, Promise<SqliteExecutor>>();

  constructor(private readonly options: SqlRpcServerOptions) {}

  private executor(request: SqlRpcRequest): Promise<SqliteExecutor> {
    if (!isValidKey(request.scope) || !isValidKey(request.connection)) {
      throw new Error("SQL RPC: invalid scope or connection");
    }
    const id = `${request.scope}\u0000${request.connection}`;
    let opening = this.connections.get(id);
    if (!opening) {
      opening = this.options.openDatabase(request.scope, request.connection, request.key);
      // A failed open is retried by the next request.
      opening.catch(() => this.connections.delete(id));
      this.connections.set(id, opening);
    }
    return opening;
  }

  /** Forget the connections of a scope (after the host closed or deleted its database). */
  forget(scope: string): void {
    for (const id of [...this.connections.keys()]) {
      if (id.startsWith(`${scope}\u0000`)) this.connections.delete(id);
    }
  }

  async handle(request: SqlRpcRequest): Promise<SqlRpcResponse> {
    const executor = await this.executor(request);
    let blobs: Uint8Array[] = [];
    if (request.blobId && request.blobLengths) {
      const bytes = await this.options.bytes.take(request.blobId);
      if (!bytes) throw new Error("SQL RPC: payload not found");
      blobs = splitBytes(bytes, request.blobLengths);
    }
    const results: unknown[] = [];
    const resultBlobs: Uint8Array[] = [];
    let error: SqlRpcResponse["error"];
    for (let index = 0; index < request.ops.length; index++) {
      const { op, sql, params } = request.ops[index];
      const values = (params ?? []).map((value) => unpackValue(value, blobs)) as SqliteValue[];
      try {
        if (op === "exec") {
          await executor.exec(sql);
          results.push(null);
        } else if (op === "run") {
          results.push(await executor.run(sql, values));
        } else if (op === "get") {
          const row = await executor.get(sql, values);
          results.push(row ? packRow(row, resultBlobs) : null);
        } else if (op === "all") {
          results.push((await executor.all(sql, values)).map((row) => packRow(row, resultBlobs)));
        } else {
          throw new Error(`SQL RPC: unknown op ${String(op)}`);
        }
      } catch (caught) {
        error = { index, message: caught instanceof Error ? caught.message : String(caught) };
        break;
      }
    }
    const response: SqlRpcResponse = { results, ...(error ? { error } : {}) };
    if (resultBlobs.length > 0) {
      response.blobId = generateRandomUuid();
      response.blobLengths = resultBlobs.map((blob) => blob.byteLength);
      await this.options.bytes.offer(response.blobId, concatBytes(resultBlobs));
    }
    return response;
  }
}
