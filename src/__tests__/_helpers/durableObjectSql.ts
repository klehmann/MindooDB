import { DatabaseSync } from "node:sqlite";

import type { SqlStorage, SqlStorageCursor } from "../../cloudflare/types";

/** `ctx.storage.sql` on an in-memory node:sqlite database. */
export function sqlStorage(): SqlStorage {
  const db = new DatabaseSync(":memory:");
  return {
    exec<T>(query: string, ...bindings: unknown[]): SqlStorageCursor<T> {
      if (/^\s*(BEGIN|COMMIT|ROLLBACK)/i.test(query)) {
        throw new Error("Durable Object SQL rejects transaction statements");
      }
      // Like Durable Object SQLite: at most 100 bound parameters per statement.
      if (bindings.length > 100) {
        throw new Error("too many SQL variables: SQLITE_ERROR");
      }
      const params = bindings.map((value) => (value instanceof ArrayBuffer ? new Uint8Array(value) : value));
      let rows: T[] = [];
      let rowsWritten = 0;
      if (params.length === 0 && query.trim().replace(/;\s*$/, "").includes(";")) {
        db.exec(query);
      } else {
        const statement = db.prepare(query);
        if (/^\s*(SELECT|WITH)/i.test(query)) {
          rows = (statement.all(...(params as never[])) as Record<string, unknown>[]).map((row) => {
            const copy: Record<string, unknown> = {};
            for (const [key, value] of Object.entries(row)) {
              copy[key] = value instanceof Uint8Array ? value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) : value;
            }
            return copy as T;
          });
        } else {
          rowsWritten = Number(statement.run(...(params as never[])).changes);
        }
      }
      return Object.assign(rows[Symbol.iterator] ? rows : [], {
        toArray: () => rows,
        rowsWritten,
      }) as unknown as SqlStorageCursor<T>;
    },
  };
}
