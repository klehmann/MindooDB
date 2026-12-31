import type { SqliteExecutor } from "../appendonlystores/sqlite/SqliteDriver";
import { listCacheIds, putCacheRecords, type LocalCacheRecord, type LocalCacheStore } from "./LocalCacheStore";
import { addColumnIfMissing, migrateSchema } from "../appendonlystores/sqlite/sqliteSchema";

/**
 * Per-document state a database keeps between opens: its changefeed index
 * entry and what the L2 cache holds for it.
 *
 * Without a {@link DocStateTable} this state is part of the `db-meta`
 * checkpoint, one JSON value that is rewritten on every flush and parsed on
 * every open (hundreds of MB at a million documents). With one, it is stored
 * as one row per document and a flush writes only the rows of documents that
 * changed since the last flush.
 */
export interface DocStateRow {
  docId: string;
  changeSeq: number;
  lastModified: number;
  isDeleted: boolean;
  decryptionKeyId: string;
  accessState: "visible" | "inaccessible";
  awaitingWitness: boolean;
  witnessed: boolean;
  /** `changeSeq` the L2 record of the document was written at, if any. */
  l2ChangeSeq: number | null;
  /** Number of delta records behind the L2 record (0 = none). */
  l2DeltaCount: number;
}

export interface DocStateWrite {
  /** The rest of the checkpoint (scalars and small maps), as JSON. */
  metaJson: string;
  /** Rows to insert or replace. */
  upserts: DocStateRow[];
  /** Documents whose rows are removed. */
  deletes: string[];
  /** Remove every other row of the database first (index rebuilt). */
  replaceAll: boolean;
  /**
   * Every row of the database after this write, for the packed snapshot
   * (see {@link DocStateTable.readSnapshot}). Passed when
   * {@link DocStateTable.wantsSnapshot} asks for it.
   */
  snapshot?: DocStateRow[];
}

/**
 * Row storage for {@link DocStateRow}s, keyed by database (`dbKey`, the
 * database's cache prefix). A write is atomic: meta and rows change together.
 */
export interface DocStateTable {
  readMeta(dbKey: string): Promise<string | null>;
  /**
   * Up to `limit` rows in changefeed order (`changeSeq`, then `docId`),
   * after the given position (`null` = from the start).
   */
  readRows(
    dbKey: string,
    after: { changeSeq: number; docId: string } | null,
    limit: number,
  ): Promise<DocStateRow[]>;
  write(dbKey: string, change: DocStateWrite): Promise<void>;
  /**
   * Every row of a database, read from a packed snapshot plus the rows
   * written after it: much faster than {@link readRows} for many rows.
   * `null` when there is no usable snapshot (read the rows instead).
   */
  readSnapshot?(dbKey: string): Promise<DocStateRow[] | null>;
  /**
   * Whether the next write of a database with `rowCount` rows should carry a
   * new snapshot (none yet, or many rows written since the last one).
   */
  wantsSnapshot?(dbKey: string, rowCount: number): boolean;
  /** Remove meta and rows of one database. */
  clear(dbKey: string): Promise<void>;
  /** Remove meta and rows of every database. */
  clearAll(): Promise<void>;
}

/**
 * A {@link LocalCacheStore} that also offers a {@link DocStateTable}. Databases
 * of a tenant whose cache store offers one keep their per-document state there
 * (index backend "sqlite"); all others keep the `db-meta` checkpoint
 * (index backend "checkpoint").
 */
export interface DocStateCapableCacheStore extends LocalCacheStore {
  getDocStateTable(): DocStateTable | null;
}

export function getDocStateTable(store: LocalCacheStore | null | undefined): DocStateTable | null {
  const capable = store as Partial<DocStateCapableCacheStore> | null | undefined;
  return typeof capable?.getDocStateTable === "function"
    ? capable.getDocStateTable()
    : null;
}

/**
 * Adds a {@link DocStateTable} to a cache store, for the factory's
 * `localCacheStore`. The tenant's encryption wrapper passes it through: the
 * rows are not encrypted by MindooDB, so the table belongs in an encrypted
 * database (SQLCipher) on devices.
 */
export function withDocStateTable(
  store: LocalCacheStore,
  table: DocStateTable,
): DocStateCapableCacheStore {
  return {
    get: (type, id) => store.get(type, id),
    getMany: (type, ids) => store.getMany(type, ids),
    put: (type, id, value) => store.put(type, id, value),
    putMany: (records: LocalCacheRecord[]) => putCacheRecords(store, records),
    delete: (type, id) => store.delete(type, id),
    list: (type) => store.list(type),
    listPrefix: (type: string, prefix: string) => listCacheIds(store, type, prefix),
    clear: async () => {
      await store.clear();
      await table.clearAll();
    },
    getDocStateTable: () => table,
    // Keep a FulltextTable of `store` (see withFulltextTable).
    ...(typeof (store as { getHistoryTable?: unknown }).getHistoryTable === "function"
      ? { getHistoryTable: () => (store as unknown as { getHistoryTable(): unknown }).getHistoryTable() }
      : {}),
    ...(typeof (store as { getFulltextTable?: unknown }).getFulltextTable === "function"
      ? { getFulltextTable: () => (store as unknown as { getFulltextTable(): unknown }).getFulltextTable() }
      : {}),
    // Keep a SummaryTable of `store` (see withSummaryTable).
    ...(typeof (store as { getSummaryTable?: unknown }).getSummaryTable === "function"
      ? { getSummaryTable: () => (store as unknown as { getSummaryTable(): unknown }).getSummaryTable() }
      : {}),
  };
}

/** Databases with fewer rows read them directly (a snapshot does not pay off). */
const SNAPSHOT_MIN_ROWS = 2000;
/** Rows written since the snapshot before a new one is taken (at least; or 10 %). */
const SNAPSHOT_MIN_CHANGED = 1000;
/**
 * At most this many rows written since the snapshot: an open reads them one
 * by one after the snapshot (about 25 µs each in the browser on OPFS), so
 * 10 % of a million documents cost 2.5 s on every open.
 */
const SNAPSHOT_MAX_CHANGED = 25000;

function decodeRow(row: Record<string, unknown>): DocStateRow {
  const flags = Number(row.flags);
  return {
    docId: String(row.doc_id),
    changeSeq: Number(row.change_seq),
    lastModified: Number(row.last_modified),
    isDeleted: (flags & FLAG_DELETED) !== 0,
    decryptionKeyId: String(row.key_id),
    accessState: (flags & FLAG_INACCESSIBLE) !== 0 ? "inaccessible" : "visible",
    awaitingWitness: (flags & FLAG_AWAITING_WITNESS) !== 0,
    witnessed: (flags & FLAG_WITNESSED) !== 0,
    l2ChangeSeq: row.l2_seq === null || row.l2_seq === undefined ? null : Number(row.l2_seq),
    l2DeltaCount: Number(row.l2_deltas),
  };
}

function rowFlags(row: DocStateRow): number {
  return (
    (row.isDeleted ? FLAG_DELETED : 0) |
    (row.awaitingWitness ? FLAG_AWAITING_WITNESS : 0) |
    (row.witnessed ? FLAG_WITNESSED : 0) |
    (row.accessState === "inaccessible" ? FLAG_INACCESSIBLE : 0)
  );
}

const PACK_MAGIC = 0x31505344; // "DSP1"

/**
 * Packed snapshot of doc-state rows: one blob instead of a row per
 * document. Layout (little endian): magic, header length, header JSON
 * (`n`, `keyIds`, `idBytes`), document ids as UTF-8 joined by "\n", padding
 * to 8 bytes, then per row: change_seq, last_modified, l2_seq (NaN = none)
 * as float64, key index and l2 delta count as uint32, flags as uint8.
 * Returns `null` when an id contains "\n".
 */
export function encodeDocStatePack(rows: readonly DocStateRow[]): Uint8Array | null {
  const keyIds: string[] = [];
  const keyIndex = new Map<string, number>();
  const ids: string[] = new Array(rows.length);
  for (let i = 0; i < rows.length; i++) {
    const docId = rows[i].docId;
    if (docId.includes("\n")) return null;
    ids[i] = docId;
    if (!keyIndex.has(rows[i].decryptionKeyId)) {
      keyIndex.set(rows[i].decryptionKeyId, keyIds.length);
      keyIds.push(rows[i].decryptionKeyId);
    }
  }
  const idBytes = new TextEncoder().encode(ids.join("\n"));
  const header = new TextEncoder().encode(JSON.stringify({ n: rows.length, keyIds, idBytes: idBytes.length }));
  const n = rows.length;
  const textEnd = 8 + header.length + idBytes.length;
  const numbersAt = Math.ceil(textEnd / 8) * 8;
  const u32At = numbersAt + n * 24;
  const flagsAt = u32At + n * 8;
  const buffer = new ArrayBuffer(flagsAt + n);
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  view.setUint32(0, PACK_MAGIC, true);
  view.setUint32(4, header.length, true);
  bytes.set(header, 8);
  bytes.set(idBytes, 8 + header.length);
  const numbers = new Float64Array(buffer, numbersAt, n * 3);
  const u32 = new Uint32Array(buffer, u32At, n * 2);
  for (let i = 0; i < n; i++) {
    const row = rows[i];
    numbers[i * 3] = row.changeSeq;
    numbers[i * 3 + 1] = row.lastModified;
    numbers[i * 3 + 2] = row.l2ChangeSeq === null ? Number.NaN : row.l2ChangeSeq;
    u32[i * 2] = keyIndex.get(row.decryptionKeyId)!;
    u32[i * 2 + 1] = row.l2DeltaCount;
    bytes[flagsAt + i] = rowFlags(row);
  }
  return bytes;
}

/** Rows of a blob written by {@link encodeDocStatePack}. */
export function decodeDocStatePack(data: Uint8Array): DocStateRow[] {
  // Copy to an aligned buffer of its own (the driver's buffer may be a view).
  const bytes = new Uint8Array(data.byteLength);
  bytes.set(data);
  const view = new DataView(bytes.buffer);
  if (view.getUint32(0, true) !== PACK_MAGIC) throw new Error("not a doc-state snapshot");
  const headerLength = view.getUint32(4, true);
  const header = JSON.parse(new TextDecoder().decode(bytes.subarray(8, 8 + headerLength))) as {
    n: number;
    keyIds: string[];
    idBytes: number;
  };
  const n = header.n;
  const textEnd = 8 + headerLength + header.idBytes;
  const ids = n === 0 ? [] : new TextDecoder().decode(bytes.subarray(8 + headerLength, textEnd)).split("\n");
  const numbersAt = Math.ceil(textEnd / 8) * 8;
  const u32At = numbersAt + n * 24;
  const flagsAt = u32At + n * 8;
  if (ids.length !== n || flagsAt + n > bytes.length) throw new Error("damaged doc-state snapshot");
  const numbers = new Float64Array(bytes.buffer, numbersAt, n * 3);
  const u32 = new Uint32Array(bytes.buffer, u32At, n * 2);
  const rows: DocStateRow[] = new Array(n);
  for (let i = 0; i < n; i++) {
    const flags = bytes[flagsAt + i];
    const l2 = numbers[i * 3 + 2];
    rows[i] = {
      docId: ids[i],
      changeSeq: numbers[i * 3],
      lastModified: numbers[i * 3 + 1],
      isDeleted: (flags & FLAG_DELETED) !== 0,
      decryptionKeyId: header.keyIds[u32[i * 2]],
      accessState: (flags & FLAG_INACCESSIBLE) !== 0 ? "inaccessible" : "visible",
      awaitingWitness: (flags & FLAG_AWAITING_WITNESS) !== 0,
      witnessed: (flags & FLAG_WITNESSED) !== 0,
      l2ChangeSeq: Number.isNaN(l2) ? null : l2,
      l2DeltaCount: u32[i * 2 + 1],
    };
  }
  return rows;
}

const FLAG_DELETED = 1;
const FLAG_AWAITING_WITNESS = 2;
const FLAG_WITNESSED = 4;
const FLAG_INACCESSIBLE = 8;

export interface SqliteDocStateTableOptions {
  /** Prefix for the table names, so the table can share a database. */
  tablePrefix?: string;
  /** See `SqlBackendOptions.explicitTransactions`. */
  explicitTransactions?: boolean;
  /** Rows per multi-row INSERT (bound parameters = 10 × this). */
  insertBatchRows?: number;
  /** Databases with fewer rows get no packed snapshot (default 2000). */
  snapshotMinRows?: number;
  /** Rows written since the snapshot before a new one is taken: at least this many (default 1000) and 10 %. */
  snapshotMinChanged?: number;
  /** ... but at most this many (default 25000): rows newer than the snapshot cost every open. */
  snapshotMaxChanged?: number;
}

/**
 * {@link DocStateTable} on SQLite. Use its own database connection (or one
 * that runs no other transactions): writes run in `BEGIN IMMEDIATE`.
 */
export class SqliteDocStateTable implements DocStateTable {
  private readonly prefix: string;
  private readonly explicitTransactions: boolean;
  private readonly insertBatchRows: number;
  private initialized: Promise<void> | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly executor: SqliteExecutor,
    options: SqliteDocStateTableOptions = {},
  ) {
    this.prefix = options.tablePrefix ?? "";
    if (!/^[A-Za-z0-9_]*$/.test(this.prefix)) {
      throw new Error(`Invalid SQLite table prefix: ${this.prefix}`);
    }
    this.explicitTransactions = options.explicitTransactions !== false;
    this.insertBatchRows = Math.max(1, options.insertBatchRows ?? 50);
    this.snapshotMinRows = options.snapshotMinRows ?? SNAPSHOT_MIN_ROWS;
    this.snapshotMinChanged = options.snapshotMinChanged ?? SNAPSHOT_MIN_CHANGED;
    this.snapshotMaxChanged = options.snapshotMaxChanged ?? SNAPSHOT_MAX_CHANGED;
  }

  private readonly snapshotMinRows: number;
  private readonly snapshotMinChanged: number;
  private readonly snapshotMaxChanged: number;

  private init(): Promise<void> {
    if (!this.initialized) {
      const p = this.prefix;
      this.initialized = migrateSchema(this.executor, {
        prefix: p,
        component: "doc_state",
        // A cache: rebuilt from the store when its format is too new.
        onIncompatible: "reset",
        drop: async (executor) => {
          for (const table of ["doc_state", "doc_state_meta", "doc_state_pack", "doc_state_pack_changes"]) {
            await executor.exec(`DROP TABLE IF EXISTS ${p}${table}`);
          }
        },
        steps: [
          {
            version: 1,
            run: (executor) =>
              executor.exec(`
CREATE TABLE IF NOT EXISTS ${p}doc_state_meta (
  db_key TEXT PRIMARY KEY NOT NULL,
  meta_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ${p}doc_state (
  db_key TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  change_seq INTEGER NOT NULL,
  last_modified INTEGER NOT NULL,
  flags INTEGER NOT NULL,
  key_id TEXT NOT NULL,
  l2_seq INTEGER,
  l2_deltas INTEGER NOT NULL,
  PRIMARY KEY (db_key, doc_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS ${p}idx_doc_state_seq ON ${p}doc_state(db_key, change_seq, doc_id);
`),
          },
          {
            // Packed snapshot: row_version tells which write a row came from.
            version: 2,
            run: async (executor) => {
              await executor.exec(`
CREATE TABLE IF NOT EXISTS ${p}doc_state_pack (
  db_key TEXT PRIMARY KEY NOT NULL,
  version INTEGER NOT NULL,
  data BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS ${p}doc_state_pack_changes (
  db_key TEXT PRIMARY KEY NOT NULL,
  changed INTEGER NOT NULL
);
`);
              await addColumnIfMissing(executor, `${p}doc_state`, "row_version", "INTEGER NOT NULL DEFAULT 0");
              await executor.exec(`CREATE INDEX IF NOT EXISTS ${p}idx_doc_state_version ON ${p}doc_state(db_key, row_version)`);
            },
          },
        ],
      });
    }
    return this.initialized;
  }

  /** Snapshot state per database: rows written since it, or none. */
  private readonly packState = new Map<string, { changed: number } | null>();

  wantsSnapshot(dbKey: string, rowCount: number): boolean {
    if (rowCount < this.snapshotMinRows) return false;
    const state = this.packState.get(dbKey);
    return !state || state.changed > Math.max(this.snapshotMinChanged, Math.min(rowCount * 0.1, this.snapshotMaxChanged));
  }

  async readSnapshot(dbKey: string): Promise<DocStateRow[] | null> {
    await this.init();
    const p = this.prefix;
    return this.enqueue(async () => {
      const pack = await this.executor.get(
        `SELECT version, data, IFNULL((SELECT changed FROM ${p}doc_state_pack_changes c WHERE c.db_key = ${p}doc_state_pack.db_key), 0) AS changed ` +
          `FROM ${p}doc_state_pack WHERE db_key = ?`,
        [dbKey],
      );
      if (!pack) {
        this.packState.set(dbKey, null);
        return null;
      }
      let rows: DocStateRow[];
      try {
        rows = decodeDocStatePack(pack.data as Uint8Array);
      } catch {
        this.packState.set(dbKey, null);
        return null;
      }
      const newer = (
        await this.executor.all(
          `SELECT doc_id, change_seq, last_modified, flags, key_id, l2_seq, l2_deltas FROM ${p}doc_state ` +
            `WHERE db_key = ? AND row_version > ?`,
          [dbKey, Number(pack.version)],
        )
      ).map(decodeRow);
      if (newer.length > 0) {
        const position = new Map<string, number>();
        rows.forEach((row, i) => position.set(row.docId, i));
        for (const row of newer) {
          const at = position.get(row.docId);
          if (at === undefined) rows.push(row);
          else rows[at] = row;
        }
      }
      this.packState.set(dbKey, { changed: Number(pack.changed) });
      return rows;
    });
  }

  /** Runs `work` after every earlier call settled (one writer at a time). */
  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.catch(() => undefined);
    return run;
  }

  async readMeta(dbKey: string): Promise<string | null> {
    await this.init();
    return this.enqueue(async () => {
      const row = await this.executor.get(
        `SELECT meta_json FROM ${this.prefix}doc_state_meta WHERE db_key = ?`,
        [dbKey],
      );
      return row ? String(row.meta_json) : null;
    });
  }

  async readRows(
    dbKey: string,
    after: { changeSeq: number; docId: string } | null,
    limit: number,
  ): Promise<DocStateRow[]> {
    await this.init();
    const p = this.prefix;
    const rows = await this.enqueue(() =>
      after === null
        ? this.executor.all(
            `SELECT doc_id, change_seq, last_modified, flags, key_id, l2_seq, l2_deltas FROM ${p}doc_state ` +
              `WHERE db_key = ? ORDER BY change_seq, doc_id LIMIT ?`,
            [dbKey, limit],
          )
        : this.executor.all(
            `SELECT doc_id, change_seq, last_modified, flags, key_id, l2_seq, l2_deltas FROM ${p}doc_state ` +
              `WHERE db_key = ? AND (change_seq, doc_id) > (?, ?) ORDER BY change_seq, doc_id LIMIT ?`,
            [dbKey, after.changeSeq, after.docId, limit],
          ),
    );
    return rows.map(decodeRow);
  }

  async write(dbKey: string, change: DocStateWrite): Promise<void> {
    await this.init();
    const p = this.prefix;
    await this.enqueue(async () => {
      if (this.explicitTransactions) {
        await this.executor.exec("BEGIN IMMEDIATE");
      }
      try {
        const last = await this.executor.get(
          `SELECT IFNULL(max(row_version), 0) AS v FROM ${p}doc_state WHERE db_key = ?`,
          [dbKey],
        );
        const pack = await this.executor.get(`SELECT version FROM ${p}doc_state_pack WHERE db_key = ?`, [dbKey]);
        // Above every row and the snapshot: rows of this write count as newer.
        const version = Math.max(Number(last?.v ?? 0), Number(pack?.version ?? 0)) + 1;
        if (change.replaceAll) {
          await this.executor.run(`DELETE FROM ${p}doc_state WHERE db_key = ?`, [dbKey]);
        } else {
          for (const docId of change.deletes) {
            await this.executor.run(
              `DELETE FROM ${p}doc_state WHERE db_key = ? AND doc_id = ?`,
              [dbKey, docId],
            );
          }
        }
        for (let i = 0; i < change.upserts.length; i += this.insertBatchRows) {
          const batch = change.upserts.slice(i, i + this.insertBatchRows);
          const params: Array<string | number | null> = [];
          for (const row of batch) {
            params.push(
              version,
              dbKey,
              row.docId,
              row.changeSeq,
              row.lastModified,
              (row.isDeleted ? FLAG_DELETED : 0) |
                (row.awaitingWitness ? FLAG_AWAITING_WITNESS : 0) |
                (row.witnessed ? FLAG_WITNESSED : 0) |
                (row.accessState === "inaccessible" ? FLAG_INACCESSIBLE : 0),
              row.decryptionKeyId,
              row.l2ChangeSeq,
              row.l2DeltaCount,
            );
          }
          await this.executor.run(
            `INSERT OR REPLACE INTO ${p}doc_state ` +
              `(row_version, db_key, doc_id, change_seq, last_modified, flags, key_id, l2_seq, l2_deltas) VALUES ` +
              new Array(batch.length).fill("(?, ?, ?, ?, ?, ?, ?, ?, ?)").join(", "),
            params,
          );
        }
        await this.executor.run(
          `INSERT OR REPLACE INTO ${p}doc_state_meta (db_key, meta_json) VALUES (?, ?)`,
          [dbKey, change.metaJson],
        );
        let packState: { changed: number } | null;
        const data = change.snapshot ? encodeDocStatePack(change.snapshot) : null;
        if (data) {
          await this.executor.run(
            `INSERT OR REPLACE INTO ${p}doc_state_pack (db_key, version, data) VALUES (?, ?, ?)`,
            [dbKey, version, data],
          );
          await this.executor.run(`INSERT OR REPLACE INTO ${p}doc_state_pack_changes (db_key, changed) VALUES (?, 0)`, [dbKey]);
          packState = { changed: 0 };
        } else if (change.replaceAll || change.deletes.length > 0) {
          // A snapshot cannot tell removed rows: drop it.
          await this.executor.run(`DELETE FROM ${p}doc_state_pack WHERE db_key = ?`, [dbKey]);
          await this.executor.run(`DELETE FROM ${p}doc_state_pack_changes WHERE db_key = ?`, [dbKey]);
          packState = null;
        } else {
          // (a small row of its own: updating the blob's row would rewrite the blob)
          if (pack && change.upserts.length > 0) {
            await this.executor.run(
              `UPDATE ${p}doc_state_pack_changes SET changed = changed + ? WHERE db_key = ?`,
              [change.upserts.length, dbKey],
            );
          }
          const before = this.packState.get(dbKey);
          packState = pack ? { changed: (before?.changed ?? 0) + change.upserts.length } : null;
        }
        if (this.explicitTransactions) {
          await this.executor.exec("COMMIT");
        }
        this.packState.set(dbKey, packState);
      } catch (error) {
        if (this.explicitTransactions) {
          await this.executor.exec("ROLLBACK").catch(() => undefined);
        }
        throw error;
      }
    });
  }

  async clearAll(): Promise<void> {
    await this.init();
    const p = this.prefix;
    await this.enqueue(async () => {
      await this.executor.run(`DELETE FROM ${p}doc_state`);
      await this.executor.run(`DELETE FROM ${p}doc_state_meta`);
      await this.executor.run(`DELETE FROM ${p}doc_state_pack`);
      await this.executor.run(`DELETE FROM ${p}doc_state_pack_changes`);
      this.packState.clear();
    });
  }

  async clear(dbKey: string): Promise<void> {
    await this.init();
    const p = this.prefix;
    await this.enqueue(async () => {
      await this.executor.run(`DELETE FROM ${p}doc_state WHERE db_key = ?`, [dbKey]);
      await this.executor.run(`DELETE FROM ${p}doc_state_meta WHERE db_key = ?`, [dbKey]);
      await this.executor.run(`DELETE FROM ${p}doc_state_pack WHERE db_key = ?`, [dbKey]);
      await this.executor.run(`DELETE FROM ${p}doc_state_pack_changes WHERE db_key = ?`, [dbKey]);
      this.packState.delete(dbKey);
    });
  }
}
