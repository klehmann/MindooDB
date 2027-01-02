/**
 * A database object's read-only copy of the tenant's directory, or of its user
 * directory, where people certify their own devices.
 *
 * The directory is small, but every database object needs all of it, and
 * Cloudflare bills each row and each index entry an object writes or reads. As
 * an ordinary store a copy costs about seven written rows per entry, and the
 * tenant manager reads all of them again whenever the object wakes up. A tenant
 * with one database per attachment pays that for every attachment.
 *
 * So the entries are served from memory and kept in SQLite as pages: each pull
 * from the directory object appends one page with the entries that arrived and
 * the cursor after them. Small pages are merged now and then.
 */

import {
  deserializeStoreEntry,
  serializeStoreEntry,
  type SerializedEntry,
} from "../core/appendonlystores/network/entryWireCodec";
import { InMemoryContentAddressedStore } from "../core/appendonlystores/InMemoryContentAddressedStore";
import { StoreKind, type StoreScanCursor } from "../core/appendonlystores/types";
import type { StoreEntry } from "../core/types";
import type { SqlStorage } from "./types";

/** Most of a page is base64 and repeated names and keys. */
async function recode(bytes: Uint8Array<ArrayBuffer>, through: CompressionStream | DecompressionStream): Promise<Uint8Array> {
  return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(through)).arrayBuffer());
}

/** A page is cut into rows of this size; a row holds at most 2 MB. */
const ROW_BYTES = 1024 * 1024;
/** Entries of a page written by a merge. */
const PAGE_ENTRIES = 200;
/** So many pages more than needed lead to a merge. */
const SPARE_PAGES = 32;

interface ReplicaPage {
  cursor: StoreScanCursor | null;
  entries: SerializedEntry[];
}

export class DirectoryReplica {
  readonly docs: InMemoryContentAddressedStore;
  /** The directory's attachments are not copied; nothing in a database object reads them. */
  readonly attachments: InMemoryContentAddressedStore;
  /** Where the next pull continues. */
  cursor: StoreScanCursor | null = null;
  private nextPage = 1;
  private pages = 0;
  private loading: Promise<void> | null = null;

  constructor(
    private readonly sql: SqlStorage,
    dbId: string,
    /** Where the pages are kept. */
    private readonly table: "directory_replica" | "userdirectory_replica" = "directory_replica",
  ) {
    this.docs = new InMemoryContentAddressedStore(dbId, StoreKind.docs);
    this.attachments = new InMemoryContentAddressedStore(dbId, StoreKind.attachments);
  }

  /** Read the pages into memory; once per instance, before the stores are used. */
  load(): Promise<void> {
    this.loading ??= this.readPages().catch((error) => {
      this.loading = null;
      throw error;
    });
    return this.loading;
  }

  private async readPages(): Promise<void> {
    // Copies from before the pages: dropped, the directory is pulled once more.
    for (const store of ["rd_", "ra_"]) {
      for (const table of ["store_meta", "entries", "content", "content_external", "mindoodb_schema"]) {
        this.sql.exec(`DROP TABLE IF EXISTS ${store}${table}`);
      }
    }
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS ${this.table} (page INTEGER NOT NULL, part INTEGER NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY (page, part)) WITHOUT ROWID`,
    );
    const rows = this.sql
      .exec<{ page: number; bytes: ArrayBuffer }>(`SELECT page, bytes FROM ${this.table} ORDER BY page, part`)
      .toArray();
    for (let at = 0; at < rows.length; ) {
      const number = rows[at].page;
      const parts: ArrayBuffer[] = [];
      for (; at < rows.length && rows[at].page === number; at++) parts.push(rows[at].bytes);
      const packed = new Uint8Array(await new Blob(parts).arrayBuffer());
      const json = await recode(packed, new DecompressionStream("gzip"));
      const page = JSON.parse(new TextDecoder().decode(json)) as ReplicaPage;
      await this.take(page.entries.map((entry) => deserializeStoreEntry(entry)));
      this.cursor = page.cursor;
      this.nextPage = number + 1;
      this.pages++;
    }
  }

  /** Add the entries of a pull and where the next one continues. */
  async append(entries: SerializedEntry[], cursor: StoreScanCursor | null): Promise<void> {
    await this.take(entries.map((entry) => deserializeStoreEntry(entry)));
    this.writePage(await this.pack({ cursor, entries }));
    this.cursor = cursor;
    await this.mergePages();
  }

  private async take(entries: StoreEntry[]): Promise<void> {
    await this.docs.putEntries(entries);
    // Receipts of entries that were there already arrive as metadata updates.
    await this.docs.applyWitnessReceipts(entries);
  }

  private pack(page: ReplicaPage): Promise<Uint8Array> {
    return recode(new TextEncoder().encode(JSON.stringify(page)), new CompressionStream("gzip"));
  }

  /** Without an await in between, all statements of a page or a merge are one transaction. */
  private writePage(bytes: Uint8Array): void {
    for (let part = 0; part * ROW_BYTES < bytes.byteLength; part++) {
      this.sql.exec(
        `INSERT INTO ${this.table} (page, part, bytes) VALUES (?, ?, ?)`,
        this.nextPage,
        part,
        bytes.slice(part * ROW_BYTES, (part + 1) * ROW_BYTES).buffer,
      );
    }
    this.nextPage++;
    this.pages++;
  }

  private async mergePages(): Promise<void> {
    const { entryCount } = this.docs.getStats();
    if (this.pages < Math.ceil(entryCount / PAGE_ENTRIES) + SPARE_PAGES) return;
    const { entries: inOrder } = await this.docs.scanEntriesSince(null, Number.MAX_SAFE_INTEGER);
    const entries = (await this.docs.getEntries(inOrder.map((entry) => entry.id))).map((entry) => serializeStoreEntry(entry));
    const merged: Uint8Array[] = [];
    for (let at = 0; at < entries.length; at += PAGE_ENTRIES) {
      merged.push(await this.pack({ cursor: this.cursor, entries: entries.slice(at, at + PAGE_ENTRIES) }));
    }
    const before = this.nextPage;
    this.pages = 0;
    for (const bytes of merged) this.writePage(bytes);
    this.sql.exec(`DELETE FROM ${this.table} WHERE page < ?`, before);
  }
}
