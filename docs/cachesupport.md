# Local Cache Support

MindooDB uses Automerge CRDTs for document state. When a database is opened, every document must be rebuilt from raw changes and snapshots stored in the `ContentAddressedStore`. For databases with hundreds or thousands of documents, this full rebuild is expensive — especially on mobile devices where memory is constrained and the OS may terminate the app at any time.

The local cache system solves this by persisting fully-materialized Automerge documents and Virtual View indexes to a fast local store. On the next startup, the cached state is loaded directly and only new (delta) entries from the store are processed. This turns a cold start into a warm start.

All cached data is encrypted at rest using AES-256-GCM with a key derived from the user's password.

---

## Architecture Overview

The cache system consists of four layers:

```
┌──────────────────────────────────────────────┐
│  Cacheable Consumers                         │
│  (BaseMindooDB, VirtualView)                 │
│  ─ implement ICacheable                      │
│  ─ track dirty state                         │
│  ─ serialize / deserialize their own data    │
├──────────────────────────────────────────────┤
│  CacheManager                                │
│  ─ one per tenant                            │
│  ─ periodic + on-demand flush                │
│  ─ registers / deregisters cacheables        │
├──────────────────────────────────────────────┤
│  EncryptedLocalCacheStore                    │
│  ─ transparent AES-256-GCM encrypt/decrypt   │
│  ─ wraps any LocalCacheStore                 │
├──────────────────────────────────────────────┤
│  LocalCacheStore (platform-specific)         │
│  ─ FileSystemLocalCacheStore  (Node.js)      │
│  ─ IndexedDBLocalCacheStore   (Browser)      │
│  ─ MMKVLocalCacheStore        (React Native) │
│  ─ SqliteLocalCacheStore      (any SQLite)   │
└──────────────────────────────────────────────┘
```

### Data flow

1. A consumer (database or view) mutates state and marks itself dirty.
2. The `CacheManager` periodically flushes all dirty consumers, or the application can call `flush()` explicitly.
3. Each consumer serializes its dirty state and writes it through the `EncryptedLocalCacheStore`.
4. The `EncryptedLocalCacheStore` encrypts the value and delegates to the platform-specific `LocalCacheStore`.
5. On startup, consumers attempt to restore from cache before falling back to a full rebuild.

---

## Enabling the Cache

Pass a `LocalCacheStore` when constructing the `BaseMindooTenantFactory`. The factory passes it to every tenant, which wraps it in an `EncryptedLocalCacheStore` and creates a `CacheManager`.

```typescript
import { BaseMindooTenantFactory } from "mindoodb";
import { FileSystemLocalCacheStore } from "mindoodb/node";

const cacheStore = new FileSystemLocalCacheStore("/path/to/cache");

const factory = new BaseMindooTenantFactory(
  storeFactory,
  cryptoAdapter,
  undefined,       // optional logger
  cacheStore,      // enables caching
);
```

If no `LocalCacheStore` is provided, the system operates without caching — all databases are rebuilt from raw store entries on every open. No `CacheManager` is created.

---

## What Gets Cached

### Database documents (`BaseMindooDB`)

Each `BaseMindooDB` instance caches two kinds of data:

**Document entries** (type `"doc"`)

One cache entry per document containing:
- A JSON header with document metadata (`version`, `id`, `createdAt`, `lastModified`, `decryptionKeyId`, `isDeleted`, `changeSeq`, `automergeHeads`, and since v3 `kind: "base"` and a random `gen`)
- The Automerge binary state (`Automerge.save()`)

Binary format: `[4-byte header length (big-endian)] [header JSON] [Automerge binary]`

**Incremental entries** (type `"docdelta"`, header v3)

Saving a large document in full after every small change is expensive: `Automerge.save()` takes roughly 65 ms per MB of document (blocking), and the whole binary is encrypted and written again. For documents whose full record is at least 256 kB, a flush therefore writes only the changes since the previous flush (`Automerge.saveSince()`) as an extra entry `<prefix>/<docId>#<seq>`, in the same binary format. Its header (`kind: "delta"`, the base's `gen`, `seq`) carries the full metadata of the state it brings the document to.

- Reading loads the base and its deltas with one `Automerge.load()` (the saved document followed by the change chunks). Only as many deltas are read as the metadata checkpoint lists (`l2DeltaCounts`), and a delta only counts with the base's `gen` and the next `seq`. A delta written after the last checkpoint (crash), a torn or unreadable delta, or deltas of an older base are therefore ignored; the document is then brought up to date from the store like any stale cache entry.
- The chain is compacted into a new full entry (new `gen`, old deltas deleted) after 32 deltas, when the deltas add up to more than 25% of the base, when the document no longer contains the heads of the last flush, and on the first flush after the chain was read with deltas (base + deltas load up to ~1.6x slower than one full entry on large collaborative texts, so a chain is read that way at most once).
- Stores need no append support: deltas are ordinary entries.
- v2 entries are still read (as a base without deltas). Older MindooDB versions skip v3 entries and materialize the document from the store.

**Metadata checkpoint** (type `"db-meta"`)

One cache entry per database containing:
- `processedEntryCursor` — the cursor position up to which store entries have been processed
- `index` — the document index array
- `automergeHashToEntryId` — mapping from Automerge change hashes to store entry IDs (for deduplication)
- `processedEntryIds` — for stores that do not support cursor-based scanning
- `l2RecordChangeSeqs`, `l2DeltaCounts` — per document, the `changeSeq` of its cache entry and how many incremental entries follow it

The metadata checkpoint is what enables delta processing: on restore, the database resumes scanning from the saved cursor position instead of replaying every entry from the beginning.

**Doc-state rows (index backend "sqlite")**

The checkpoint above is one value that is rewritten on every flush and parsed on every open: about 390 bytes per document, so 370 MB at a million documents. When the cache store offers a `DocStateTable`, a database keeps its per-document state as one row per document instead:

- table `doc_state`: index entry (`changeSeq`, `lastModified`, deleted/witness/access flags, key id) and the L2 bookkeeping (`l2RecordChangeSeqs`, `l2DeltaCounts`) of each document
- table `doc_state_meta`: the rest of the checkpoint (cursor, `nextChangeSeq`, epoch, small maps), a few KB
- a flush writes the meta and the rows of documents that changed since the last flush, in one transaction
- every so often (from 2,000 rows, then after more than 1,000 or 10 % changed rows) a flush also writes all rows as one packed snapshot (table `doc_state_pack`); an open reads the snapshot plus the rows written after it (`row_version`) instead of a row per document: about 1 s instead of 2.7 s at a million documents. Removing rows drops the snapshot until the next one
- `automergeHashToEntryId` is not persisted: after an open it is read from the store per document, when that document is changed for the first time
- switching works both ways: an existing `db-meta` checkpoint is restored and written as rows (then deleted); without a table, a database whose state lives in rows is rebuilt from the store once
- stores without cursor scan and time-travel snapshots keep the checkpoint

```typescript
import { DatabaseSync } from "node:sqlite";
import { SqliteDocStateTable, withDocStateTable } from "mindoodb";
import { createNodeSqliteExecutor } from "mindoodb/node";

const table = new SqliteDocStateTable(createNodeSqliteExecutor(new DatabaseSync("index.db")));
const factory = new BaseMindooTenantFactory(storeFactory, crypto, logger, withDocStateTable(cacheStore, table));
```

The rows are not encrypted by MindooDB (the encryption wrapper of the cache passes the table through): on devices the table belongs in an encrypted database (SQLCipher). Give it its own connection, writes run in `BEGIN IMMEDIATE`. On Expo use `createExpoSqliteExecutor`.

**Summary rows (`SummaryTable`)**

The summary buffer of ad-hoc queries (see [adhoc-queries.md](adhoc-queries.md)) can keep its entries as rows of a `SummaryTable` instead of bucket snapshots and journal segments:

- table `summary_row`: one row per document with the summary fields as JSON (`fields`), one sort key per indexed field (`sort_keys`, ordered like `compareValues` with the [collation keys](collation.md) of the device locale) and a key of the document id (`doc_key`)
- table `summary_meta`: cursor, configuration fingerprint, sequences and tombstones of the summary, plus the collation and fields of the stored sort keys
- two expression indexes per declared field index (`indexes` of the summary configuration; `type` and `_lastModified` always): one on the sort keys for ordering, one on the stored values of the leading fields for `eq` lookups and counts; created and dropped as the declarations change
- a flush writes the rows of documents that changed since the last write, and the meta, in one transaction; the first write with a table writes every row and removes the bucket and journal records
- queries filter, sort, count and page in SQL where they can (see "Cost model" in adhoc-queries.md)
- after a restart the rows stay in the table: the summary reads only its meta and the row count (kept by triggers in `summary_count`). Indexed queries read the rows of their page; views, include lookups and queries no index answers read every row once (`ensureAllEntries()`)
- when the device locale or the indexed fields change, the stored sort keys no longer match: every row is rewritten on the next write
- time-travel snapshots keep bucket records

```typescript
import { SqliteSummaryTable, withSummaryTable, withDocStateTable } from "mindoodb";

const db = new DatabaseSync("index.db");
const store = withSummaryTable(
  withDocStateTable(cacheStore, new SqliteDocStateTable(createNodeSqliteExecutor(db))),
  new SqliteSummaryTable(createNodeSqliteExecutor(db)),
);
```

Like the doc-state rows, the summary rows are not encrypted by MindooDB and belong in an encrypted database (SQLCipher) on devices. `withSummaryTable` and `withDocStateTable` can be combined in either order.

#### History table

The [history index](history-index.md) (opt-in via `historySetup`) keeps every past value of the tracked fields. With a `SqliteHistoryTable` on the cache store its rows live in SQLite (about 55 bytes per field change); without one it uses a `MemoryHistoryTable` and is rebuilt in every session.

```typescript
import { SqliteHistoryTable, withHistoryTable } from "mindoodb";

const store = withHistoryTable(
  withSummaryTable(cacheStore, new SqliteSummaryTable(createNodeSqliteExecutor(db))),
  new SqliteHistoryTable(createNodeSqliteExecutor(db)),
);
```

- tables `hist_key`, `hist_doc`, `hist_dict`, `hist_field` (one row per field and value span, `WITHOUT ROWID`) and one version table `hist_ver_<n>` per database; `tablePrefix` lets them share a database file with the other tables
- one key per database (`<tenantId>/<cacheIdentity>/history`); a changed `historySetup` drops and rebuilds that key's rows
- purge and key revocation delete a document's rows at once; `clear()` of the cache store clears the table too
- the rows are plaintext like the summary rows: keep them in an encrypted database (SQLCipher) on devices
- `withHistoryTable`, `withSummaryTable`, `withFulltextTable` and `withDocStateTable` combine in any order

#### Cache key scoping

Each database's cache entries are scoped by a prefix constructed from the tenant ID and a store identity:

```
<tenantId>/<cacheIdentity>
```

The `cacheIdentity` comes from the `ContentAddressedStore.getCacheIdentity()` method. Each store type produces a distinct identity so that the same database ID opened against different backends produces different cache entries:

| Store type | Identity format | Example |
|---|---|---|
| `BasicOnDiskContentAddressedStore` | `disk:<storeRoot>` | `disk:/data/stores/mydb` |
| `IndexedDBContentAddressedStore` | `idb:<dbName>` | `idb:mindoodb-mydb` |
| `ClientNetworkContentAddressedStore` | `net:<serverUrl>/<dbId>` | `net:https://sync.example.com/mydb` |

#### Dirty tracking

Documents are marked dirty when they are created, modified, deleted, or loaded from a sync operation. The metadata checkpoint is marked dirty after every `syncStoreChanges()` call. On flush, only dirty documents are serialized — unchanged documents are skipped.

#### Startup sequence

When `BaseMindooDB.initialize()` is called:

1. If a `CacheManager` is present, attempt to restore from cache.
2. If the cache restore succeeds, process only delta entries (new entries since the cached cursor).
3. If the cache is missing or invalid, fall back to a full rebuild from raw store entries.

### Virtual View indexes (`VirtualView`)

Each `VirtualView` caches a snapshot (type `"vv"`) containing the full pre-built tree structure, plus a change journal (type `"vvj"`, see [Snapshot + journal](#snapshot--journal)):

- `version` — the cache format version (currently `2`)
- `categoryIdCounter` — the internal counter for category IDs
- `categorizationStyle` — the style used when the tree was built (documents-before-categories or categories-before-documents)
- `docOrderDescending` — per-column sort direction flags for document ordering
- `tree` — the complete tree structure serialized as a recursive node hierarchy, where each node stores its sort key, column values, counts (child, descendant, document, category), total values, sibling index, indent levels, and children
- `providerStates` — serialized state of each data provider (e.g. the `MindooDBVirtualViewDataProvider` saves its cursor and known document IDs)

By caching the fully-built tree rather than a flat entry list, restoration is O(n) — each node is reconstructed directly with its sort key, comparator, counts, and children. No re-sorting, no category re-creation, and no count recalculation is needed.

#### Cache key scoping

Virtual View cache entries are keyed by:

```
<viewCacheId>/<viewCacheVersion>
```

The `viewCacheId` is set by the application (e.g. `"contacts-by-department"`). The `viewCacheVersion` acts as an invalidation mechanism — if the application changes the view definition (columns, sorting), it bumps the version string and the old cache is automatically ignored.

#### Dirty tracking

The view is marked dirty after `applyChanges()` produces any index changes. On flush, only the change batches applied since the previous flush are appended as a journal segment; the full snapshot is rewritten only now and then (see below).

#### Startup sequence

Cache restoration happens automatically when `setCacheManager` is called:

```typescript
const view = new VirtualView(columns);
const restoredFromCache = await view.setCacheManager(cacheManager, "contacts-by-dept", "v1");

if (!restoredFromCache) {
  // No cache available — populate the view from scratch
  await view.update();
}
```

`setCacheManager` registers the view with the `CacheManager` and immediately attempts a cache restore. It returns `true` if the tree was successfully restored, or `false` if the cache was missing, corrupt, or the version didn't match. Incremental changes can be applied on top of the restored state via `applyChanges()`.

### Snapshot + journal

Three caches persist as a **snapshot plus a change journal**, so a flush after a small change writes that change instead of the whole structure:

| Cache | Snapshot | Journal segments |
|---|---|---|
| `VirtualView` | `vv` (tree + provider cursors) | `vvj`: applied change batches + provider cursors + filing positions |
| `DocumentSummaryStore` | `summary` buckets + meta | `summaryj`: changed/removed entries, new tombstones, meta (cursors) |
| `FilingIndex` | `filing` (all sidecars and folders) | `filingj`: changed sidecars/folders, change-log entries, cursor |

Rules (the same for all three):

- **Every snapshot and every segment carries the cursors** of the state it describes (changefeed cursors, summary positions, filing positions). Restoring loads the snapshot, replays the segments in order and continues from the cursors of the last replayed one; the changefeed catches up from there.
- **Compaction happens inside the regular flush**: the snapshot is rewritten when the journal exceeds 10 % of it (view: at least 100 entries, summary: 500, filing: 200), on forced flushes (shutdown, deregister — "on close"), and as the first write of an instance restored from the cache. Old segments are deleted after a snapshot. (Full view snapshots are still throttled by the view's minimum flush interval; a throttled compaction writes a segment instead.)
- **One journal chain per writer**: several instances may cache under one key (several navigators over one view, several browser tabs, a restarted app racing an old one). Each instance writes `…/<writer>/<n>` and a snapshot names the chain that continues it, so chains never interleave. Hosts should still avoid duplicate writers for efficiency — Haven shares one view per cache key and uses Web Locks across tabs.
- **Failed writes** (e.g. disk full): the pending changes and cursors stay in memory and go out with the next flush; nothing on disk points past the last successful write. A missing or unreadable segment ends the replay; the data catches up from the last good cursor.

Measured (one changed document): view cache 5.5 MB → 317 B per flush at 20,000 documents; summary buffer 61 KB → 725 B at 20,000 documents; filing index 321 KB → 434 B at 2,000 filed documents.

---

## Encryption

All cache values pass through the `EncryptedLocalCacheStore` before reaching the platform store. Cache keys (type + id) are **not** encrypted — only the values are.

**Key derivation:**

The encryption key is derived from the user's password using PBKDF2:

- Algorithm: PBKDF2 with SHA-256
- Salt: `"mindoodb-cache-encryption:v1"` (deterministic, so the same password always produces the same key)
- Iterations: configurable, defaults to 600,000
- Output: AES-256 key

**Encryption scheme:**

- Algorithm: AES-256-GCM
- IV: 12 random bytes, unique per write
- Tag length: 128 bits
- Storage format: `[12-byte IV] [ciphertext + authentication tag]`

If decryption fails (wrong password, data corruption), the entry is treated as missing and the consumer falls back to a full rebuild. This ensures that a password change gracefully invalidates the cache without requiring an explicit wipe.

---

## Platform-Specific Store Implementations

### Node.js — `FileSystemLocalCacheStore`

**Import:** `import { FileSystemLocalCacheStore } from "mindoodb/node"`

Stores each cache entry as a file on disk:

```
<basePath>/<type>/<percent-encoded-id>.bin
```

Writes use an atomic temp-file + `rename` pattern for crash safety. If the process terminates mid-write, the incomplete temp file is left behind and the previous version of the entry remains intact.

```typescript
const store = new FileSystemLocalCacheStore("/path/to/cache");
```

### Browser — `IndexedDBLocalCacheStore`

**Import:** `import { IndexedDBLocalCacheStore } from "mindoodb/browser"`

Uses a single IndexedDB database with one object store. Keys are stored as `<type>\0<id>` strings, which enables efficient prefix-based listing using `IDBKeyRange`.

```typescript
const store = new IndexedDBLocalCacheStore("mindoodb-cache");
```

### React Native — `MMKVLocalCacheStore`

**Import:** `import { MMKVLocalCacheStore } from "mindoodb/reactnative"`

Accepts an MMKV instance (from `react-native-mmkv`) for fast synchronous binary storage. Falls back to AsyncStorage if MMKV is not available — values are base64-encoded in that case since AsyncStorage only supports strings.

Keys are prefixed with a configurable namespace (default: `"mindoodb-cache:"`).

```typescript
import { MMKV } from "react-native-mmkv";

const mmkv = new MMKV({ id: "mindoodb-cache" });
const store = new MMKVLocalCacheStore(mmkv);
```

Or with AsyncStorage fallback:

```typescript
import AsyncStorage from "@react-native-async-storage/async-storage";

const store = new MMKVLocalCacheStore(null, AsyncStorage);
```

### SQLite — `SqliteLocalCacheStore`

**Import:** `import { SqliteLocalCacheStore } from "mindoodb"`

Keeps every record as a row of one table (`cache_record`, keyed by type and id) on any `SqliteExecutor` (node:sqlite, Expo SQLite, a native bridge). `getMany` reads a batch in one query, and `listPrefix` lists the records of one database from the key index: an open lists only its own L2 records, not those of every database in the cache. Values are stored as given: keep the `EncryptedLocalCacheStore` around it, or put the table into an encrypted database (SQLCipher). It combines with `withDocStateTable` and `withSummaryTable`, also on the same database file.

```typescript
const db = new DatabaseSync("cache.db");
const store = new SqliteLocalCacheStore(createNodeSqliteExecutor(db));
```

### The whole cache in SQLite — `createSqliteCacheStore`

`createSqliteCacheStore(executor, options)` puts a tenant's whole cache into one SQLite database: cache records (`SqliteLocalCacheStore`) plus the doc-state, summary, full-text and history tables. `executor(connection)` returns the executor of each part (`"cache"`, `"doc_state"`, `"summary"`, `"fulltext"`, `"history"`); the parts may share a database file but need connections of their own, because each runs its own transactions. The history connection is used only by databases that enable their [history index](history-index.md).

With `encryptedAtRest: true` (a SQLCipher database) the store says so (`LocalCacheStore.encryptedAtRest`), and the tenant uses it without its AES-GCM layer per value.

**Across a bridge (`RpcSqliteExecutor` / `SqlRpcServer`).** When the database lives in another runtime — Haven's native app keeps it in a SQLCipher file, MindooDB runs in the WebView — `RpcSqliteExecutor` sends the statements to a `SqlRpcServer` on the other side (same transport shape as the store RPC: requests plus a binary channel for blobs). Inside a transaction, statements are sent together with the next read or the COMMIT, so a flush costs a few round trips instead of one per row; an error of such a statement surfaces at that point and the caller's ROLLBACK undoes the transaction. The optional `key` (hex) travels with each request, and the server uses it when it opens the database (`PRAGMA key`). The store RPC takes a `key` the same way (`RpcContentAddressedStoreFactory` option) for encrypted store files.

```typescript
const cache = createSqliteCacheStore(
  (connection) => new RpcSqliteExecutor(transport, { scope: namespace, connection, key }),
  { encryptedAtRest: true },
);
```

### Schema versions of the SQLite tables

Every SQLite part of MindooDB — store files, `doc_state`, summary, full text, cache records — records its schema in a table `mindoodb_schema` of the file (one row per part: `version`, `min_reader`), so parts sharing a file version independently. On open, `migrateSchema` applies the numbered steps above the file's version. Two rules keep app rollbacks safe:

- **Steps are additive by default** (a column with a default, a table, an index): `min_reader` stays, and older code keeps using the file, ignoring what it does not know. Only a step marked `breaking` raises `min_reader`.
- **A file older code cannot follow** (`min_reader` above the code's version): a cache part is dropped and rebuilt; a store refuses to open with `SchemaTooNewError` and keeps its data in the file until a newer build opens it. Store migrations should therefore stay additive.

Steps run without a transaction and must be idempotent (`IF NOT EXISTS`, `addColumnIfMissing`): an interrupted step runs again, and files from before schema versions run every step.

### In-Memory — `InMemoryLocalCacheStore`

**Import:** `import { InMemoryLocalCacheStore } from "mindoodb"`

A trivial `Map`-based implementation for tests and development. Data does not survive process restarts.

### Custom implementations

The `LocalCacheStore` interface is open — applications can provide their own implementation for any storage backend:

```typescript
interface LocalCacheStore {
  get(type: string, id: string): Promise<Uint8Array | null>;
  put(type: string, id: string, value: Uint8Array): Promise<void>;
  /** Optional: several values in one transaction. */
  putMany?(records: Array<{ type: string; id: string; value: Uint8Array }>): Promise<void>;
  delete(type: string, id: string): Promise<void>;
  getMany(type: string, ids: string[]): Promise<Array<Uint8Array | null>>;
  list(type: string): Promise<string[]>;
  /** Optional: ids of a type starting with a prefix (one database's records). */
  listPrefix?(type: string, prefix: string): Promise<string[]>;
  clear(): Promise<void>;
}
```

Implement `listPrefix` when the backend keeps its keys sorted: without it, an open lists the ids of every database in the cache and filters them. Implement `putMany` when one transaction for many records is cheaper than one each: a bulk change writes the records of its documents together. A store that wraps another one must forward it.

---

## CacheManager Lifecycle

The `CacheManager` is created per tenant and manages all cacheable consumers within that tenant.

**Periodic flushing:** After any consumer is marked dirty, the `CacheManager` schedules a flush after a configurable interval (default: 5 seconds). This batches multiple rapid changes into a single write pass.

**On-demand flushing:** Call `cacheManager.flush()` to immediately persist all dirty state — useful before the application goes to the background on mobile.

**Deregistration:** When a database or view is closed, it is deregistered from the `CacheManager`. Any pending dirty state is flushed before removal.

**Disposal:** Call `cacheManager.dispose()` to flush all pending state and stop the periodic timer. This is called when the tenant is closed.

---

## Cache Invalidation

The cache is automatically invalidated in these scenarios:

| Scenario | Behavior |
|---|---|
| User password changes | Decryption fails, cache entries return `null`, full rebuild occurs |
| Cache format version changes | Version check fails, cache is ignored |
| Virtual View definition changes | Application bumps `viewCacheVersion`, old cache is skipped |
| Store backend changes | Different `cacheIdentity` produces different cache keys |
| Explicit wipe | Call `store.clear()` to remove all cache data |

The cache is always treated as a performance optimization, never as a source of truth. If any cache entry is missing or corrupt, the system falls back to rebuilding from the `ContentAddressedStore`, which remains the authoritative data source.
