import type { StoreEntry, StoreEntryMetadata, StoreEntryType } from "../types";

/**
 * Options for opening/creating a database store.
 * Factory implementations can use these to customize store behavior.
 * 
 * This is an open interface that allows any implementation-specific options.
 * Examples of options that implementations might support:
 * - preferLocal: boolean - Prefer local storage over remote
 * - cacheSize: number - Maximum cache size
 * - syncMode: "eager" | "lazy" - Synchronization strategy
 */
export interface OpenStoreOptions {
  /**
   * If true, local persisted data is cleared during store initialization.
   * Useful for deterministic test setups that need a clean slate.
   */
  clearLocalDataOnStartup?: boolean;

  /**
   * Optional base path for persistent store implementations.
   * In-memory and remote stores can ignore this option.
   */
  basePath?: string;

  /**
   * Controls whether store-level indexing is enabled.
   * Implementations may fall back to scan-based behavior when false.
   */
  indexingEnabled?: boolean;

  /**
   * Minimum number of metadata segment files before compaction runs.
   * Applies to append-only on-disk stores. Use 0 or negative to disable.
   */
  metadataSegmentCompactionMinFiles?: number;

  /**
   * Maximum total bytes of metadata segment files before compaction runs.
   * Applies to append-only on-disk stores. Use 0 or negative to disable.
   */
  metadataSegmentCompactionMaxBytes?: number;

  /**
   * Nothing of this database may outlive the process: a factory should hand
   * out in-memory stores, and the tenant attaches no CacheManager. Used for
   * databases a device only writes into and pushes, never reads, such as a
   * recipient's mailbox for a deposit (docs/accesscontrol.md §6.10). Close the
   * instance with `MindooTenant.closeDB(id, { ephemeral: true })` when done.
   */
  ephemeral?: boolean;

  [key: string]: unknown;
}

/**
 * Represents index build state for stores that support indexing.
 */
export interface StoreIndexBuildStatus {
  phase: "idle" | "building" | "ready";
  indexingEnabled: boolean;
  progress01: number;
}

/**
 * Optional compaction status for stores using appendable index segments.
 */
export interface StoreCompactionStatus {
  enabled: boolean;
  compactionMinFiles: number;
  compactionMaxBytes: number;
  totalCompactions: number;
  totalCompactedFiles: number;
  totalCompactedBytes: number;
  totalCompactionDurationMs: number;
  lastCompactionAt: number | null;
  lastCompactedFiles: number;
  lastCompactedBytes: number;
  lastCompactionDurationMs: number;
}

/**
 * Options for waiting on index readiness.
 */
export interface AwaitIndexReadyOptions {
  timeoutMs?: number;
}

/**
 * Cursor used by cursor-based store scans.
 * Entries are ordered by (receiptOrder, id) ascending.
 */
export interface StoreScanCursor {
  receiptOrder: number;
  id: string;
}

/**
 * Optional filters for cursor-based metadata scans.
 */
export interface StoreScanFilters {
  docId?: string;
  entryTypes?: StoreEntryType[];
  creationDateFrom?: number | null;
  creationDateUntil?: number | null;
}

/**
 * Result payload for cursor-based metadata scans.
 */
export interface StoreScanResult {
  entries: StoreEntryMetadata[];
  nextCursor: StoreScanCursor | null;
  hasMore: boolean;
  /**
   * Cursor epoch of the store that answered the page (as in
   * {@link StoreHead.epoch}). Servers send it with every page, so a client
   * whose cursor lineage broke mid-run (the store was reset or moved to
   * another backend) notices at once and rescans instead of trusting a cursor
   * from the old numbering. Optional: older servers leave it out.
   */
  epoch?: string;
}

/**
 * Lightweight head descriptor of a store's scan feed.
 *
 * `epoch` identifies the current cursor lineage of the store: it stays stable
 * across normal appends but MUST change whenever previously assigned
 * `receiptOrder` values may have been reassigned or the store was reset
 * (clear-all, legacy receipt-order migration). A sync peer that persisted a
 * scan cursor for an older epoch must discard it and re-scan from the start.
 *
 * `maxReceiptOrder` is the highest `receiptOrder` ever assigned by this store
 * (monotonic, never decreases on purge). A peer whose persisted cursor is at
 * or beyond this value has already scanned everything the store can offer.
 */
export interface StoreHead {
  epoch: string;
  maxReceiptOrder: number;
  /**
   * Number of entries currently in the store, when the store can tell
   * without a scan. Sync uses it as the progress denominator so a pull does
   * not have to download the remote bloom summary just to read its
   * `totalIds`. Optional: older servers and stores without a cheap count
   * leave it out, and sync then falls back to the bloom summary.
   */
  entryCount?: number;
}

/**
 * Why a store refused one entry. The pushing side needs this to decide what
 * to do with the entry, because the two ends of the scale want opposite
 * things:
 *
 * - `"signature"` — the entry is corrupt or forged (invalid author signature,
 *   content-hash mismatch, missing v2 metadata signature, unverifiable
 *   replicated receipt). It can never become valid, so there is nothing to keep
 *   and nothing to retry.
 * - `"untrusted-key"` — the author's signing key is not trusted *here yet*.
 *   Kept apart from `"signature"` because it is the one rejection that resolves
 *   without anybody doing anything: the key is usually a live grant that this
 *   target has not replicated from `directory` yet. This is the case the
 *   `"hold"` cursor policy exists for.
 * - `"policy"` — the entry is intact and was legitimate when it was written,
 *   but the rules changed: the author's write right was withdrawn, or the
 *   `userdirectory` invariant no longer admits it. It may become valid again,
 *   so it must be *kept* and offerable later (see
 *   {@link ../quarantine/QuarantineDocument}).
 * - `"purged"` — the document's history was physically purged on the target.
 *   Re-ingesting would resurrect data that must stay deleted, and no later
 *   directory change reverses that.
 * - `"revoked-key"` — the entry carries a revoked `decryptionKeyId`. Only a
 *   re-encryption under a live key can make it acceptable, so the entry as it
 *   stands is final.
 *
 * Absent on acks from servers older than this field; treat a missing value as
 * `"signature"`, which is what those servers could only ever have meant.
 */
export type PutRejectionClass =
  | "signature"
  | "untrusted-key"
  | "policy"
  | "purged"
  | "revoked-key"
  /**
   * A deposit-only principal (docs/accesscontrol.md §6.10) created a document
   * id the store already holds. The depositor reads this as "already
   * delivered"; it is never worth re-offering.
   */
  | "exists";

/** Every value {@link PutRejectionClass} admits, for validating untrusted input. */
export const PUT_REJECTION_CLASSES: readonly PutRejectionClass[] = [
  "signature",
  "untrusted-key",
  "policy",
  "purged",
  "revoked-key",
  "exists",
] as const;

/**
 * Whether re-offering the entry unchanged could succeed on its own.
 *
 * Only `"untrusted-key"` can: the target is expected to learn the key from
 * `directory` shortly. Everything else needs something outside the sync to
 * happen first — an administrator restoring a right (`"policy"`), a
 * re-encryption (`"revoked-key"`), or nothing at all, because the entry is
 * corrupt (`"signature"`) or was deliberately erased (`"purged"`).
 *
 * This is what a cursor may be held for. Holding on any other class pins the
 * cursor to an entry that will be refused for exactly the same reason on every
 * future run: the pair re-scans from that position and re-offers it forever,
 * the scan cost never falls back to the cheap resume path, and the run never
 * reports clean — so a permanent condition presents as a permanent backoff.
 */
export function isSelfResolvingRejection(rejectionClass: PutRejectionClass): boolean {
  return rejectionClass === "untrusted-key";
}

/**
 * Whether offering the entry again is worth trying once the world has changed —
 * a right restored, a key registered — rather than on the same run.
 *
 * Wider than {@link isSelfResolvingRejection} because a deliberate re-submit is
 * allowed to bet on something the sync cannot bring about by itself, but
 * narrower than "everything that was refused", and the two exclusions are not
 * about saving a round trip:
 *
 * - **`"purged"` must never be re-offered.** The document's history was erased
 *   on purpose. Pushing the entry again is an attempt to undo an erasure, so a
 *   re-submit here works against the person who asked for it.
 * - **`"signature"` cannot pass.** The entry does not verify, and nothing
 *   outside the entry can change that.
 *
 * `"revoked-key"` is excluded for the same reason as `"signature"`: the payload
 * is sealed to a key the tenant retired, so it takes a re-encryption — a new
 * entry — not another attempt at this one.
 */
export function isResubmittableRejection(rejectionClass: PutRejectionClass): boolean {
  return rejectionClass === "policy" || rejectionClass === "untrusted-key";
}

/**
 * One entry a store refused to ingest during a putEntries batch
 * (sync-v5, per-entry rejection).
 *
 * Rejections are reported per entry rather than by failing the whole batch, so
 * one refused entry cannot permanently block a database's push sync. What the
 * pushing side then does with it depends on {@link rejectionClass}.
 *
 * A few conditions still fail the whole request, because they are about the
 * session rather than about an entry: a device targeted for remote wipe, and a
 * database that is not in the tenant's allowed list.
 */
export interface RejectedPutEntry {
  id: string;
  reason: string;
  /**
   * Why the entry was refused. Optional for wire compatibility with servers
   * predating the field — read it through `rejectionClassOf`, never directly,
   * so the fallback stays in one place.
   */
  rejectionClass?: PutRejectionClass;
}

/**
 * {@link RejectedPutEntry.rejectionClass} with the pre-field default applied.
 *
 * An older server reported only signature-class failures per entry, so a
 * missing value means exactly that.
 */
export function rejectionClassOf(rejected: RejectedPutEntry): PutRejectionClass {
  return rejected.rejectionClass ?? "signature";
}

/**
 * Structured result of a putEntries push against a witnessing (network)
 * store: witness receipts for the accepted entries
 * (docs/accesscontrol.md §5.3) plus the per-entry rejections the store
 * skipped.
 */
export interface PutEntriesAck {
  receipts: StoreEntryMetadata[];
  rejected: RejectedPutEntry[];
}

/**
 * Bloom filter summary over entry IDs for sync optimization.
 * Can be exchanged between stores/transports to reduce hasEntries checks.
 */
export interface StoreIdBloomSummary {
  version: "bloom-v1";
  totalIds: number;
  bitCount: number;
  hashCount: number;
  salt: string;
  bitsetBase64: string;
}

/**
 * Options for causal document materialization planning.
 * The planner computes which snapshot (if any) should be used and which
 * change entries still need to be applied to reconstruct the latest state.
 */
export interface MaterializationPlanOptions {
  /**
   * If true, include planner diagnostics to aid debugging and tuning.
   */
  includeDiagnostics?: boolean;
}

/**
 * Debug and observability details for materialization planning.
 */
export interface MaterializationPlanDiagnostics {
  /**
   * Current tip entries for the document (entries with no descendants in the
   * doc graph among change/create/delete entries).
   */
  headEntryIds: string[];
  /**
   * Number of latest-state entries causally covered by the selected snapshot.
   */
  coveredLatestEntryCount: number;
  /**
   * Number of latest-state entries not covered by the selected snapshot.
   */
  uncoveredLatestEntryCount: number;
}

/**
 * Store-level causal replay plan for one document.
 */
export interface DocumentMaterializationPlan {
  /**
   * Document ID this plan is for.
   */
  docId: string;
  /**
   * Snapshot entry to load first (if present).
   */
  snapshotEntryId: string | null;
  /**
   * Change entry IDs to apply after the snapshot (or from empty doc if no snapshot).
   * The order is dependency-first (oldest first).
   */
  entryIdsToApply: string[];
  /**
   * Optional debug details.
   */
  diagnostics?: MaterializationPlanDiagnostics;
}

/**
 * Batched materialization planning result.
 */
export interface DocumentMaterializationBatchPlan {
  /**
   * Per-document plans.
   */
  plans: DocumentMaterializationPlan[];
}

/**
 * Byte-range request for attachment reads.
 */
export interface AttachmentReadPlanOptions {
  /**
   * Inclusive start byte within the plaintext attachment.
   */
  startByte: number;
  /**
   * Exclusive end byte within the plaintext attachment.
   * Defaults to the attachment size.
   */
  endByteExclusive?: number;
}

/**
 * One planned attachment chunk covering a plaintext byte window.
 */
export interface AttachmentReadPlanChunk {
  /**
   * Store entry ID of the chunk.
   */
  id: string;
  /**
   * Inclusive plaintext start byte of this chunk within the full attachment.
   */
  startByte: number;
  /**
   * Exclusive plaintext end byte of this chunk within the full attachment.
   */
  endByteExclusive: number;
  /**
   * Plaintext size of this chunk as stored in metadata.
   */
  originalSize: number;
}

/**
 * Store-level plan for reading a plaintext attachment byte range.
 */
export interface AttachmentReadPlan {
  /**
   * Declared plaintext attachment size.
   */
  attachmentSize: number;
  /**
   * Inclusive requested start byte.
   */
  startByte: number;
  /**
   * Exclusive requested end byte.
   */
  endByteExclusive: number;
  /**
   * Ordered chunk plans needed to satisfy the read.
   */
  chunkPlans: AttachmentReadPlanChunk[];
  /**
   * Number of bytes to skip from the first planned chunk.
   */
  offsetInFirstChunk: number;
}

export enum StoreKind {
  docs = "docs",
  attachments = "attachments",
}

/**
 * Result of creating stores for a database.
 * Contains the document store and the attachment store.
 */
export interface CreateStoreResult {
  /**
   * The store for document changes (doc_create, doc_change, doc_snapshot, doc_delete).
   * This is required.
   */
  docStore: ContentAddressedStore;
  
  /**
   * Separate store for attachment chunks (attachment_chunk).
   */
  attachmentStore: ContentAddressedStore;
}

/**
 * ContentAddressedStoreFactory creates ContentAddressedStore instances for a given database ID.
 * This allows different implementations to provide different storage backends
 * (e.g., in-memory, file-based, database-backed, cloud storage) while maintaining a consistent interface.
 */
export interface ContentAddressedStoreFactory {
  /**
   * Create stores for the given database ID.
   * Returns a document store and a separate attachment store.
   * 
   * @param dbId The ID of the database (e.g., "directory" for the tenant directory database)
   * @param options Optional configuration for store creation (e.g., preferLocal, custom settings)
   * @return An object containing the document store and attachment store
   */
  createStore(dbId: string, options?: OpenStoreOptions): CreateStoreResult;
}

/**
 * A ContentAddressedStore is a store that stores signed and optionally encrypted
 * binary entries. Each entry has:
 * - A unique `id` (primary key for lookups)
 * - A `contentHash` (SHA-256 of encrypted data, for deduplication)
 * 
 * The store supports both Automerge document changes and attachment chunks through
 * a unified interface, with storage-level deduplication based on contentHash.
 * 
 * The store is responsible for:
 * - Storing entries with metadata indexed by id
 * - Deduplicating encrypted bytes by contentHash (same content stored once)
 * - Providing methods to retrieve entries by id
 * - Finding new entries for synchronization
 * - Resolving dependency chains (for traversing DAG structures)
 * 
 * The append-only structure makes synchronization easy between peers (client-client,
 * client-server, server-server). Store implementations can optimize storage based on
 * entry type (e.g., inline small doc changes, external storage for large attachment chunks).
 */
export interface ContentAddressedStore {
  /**
   * Get the ID of the store
   *
   * @return The ID of the store
   */
  getId(): string;

  /**
   * Get the store kind so callers can distinguish docs and attachments stores
   * even when they belong to the same logical database.
   */
  getStoreKind(): StoreKind;

  /**
   * Store one or more entries. 
   * - Metadata is stored by entry id (always unique)
   * - Encrypted bytes are deduplicated by contentHash (same bytes stored once)
   *
   * A remote (network) store may return witness receipts (stamped metadata with
   * `receivedAt`/`receivedByPublicKey`/`receivedDateSignature`) for the accepted
   * entries so the pushing client can persist the attestation on its local copy
   * via {@link applyWitnessReceipts} (docs/accesscontrol.md §5.3). Local stores
   * return `void`; callers that do not need receipts can ignore the result.
   *
   * A network store may also return a structured {@link PutEntriesAck} that
   * additionally carries per-entry rejections the remote skipped
   * (signature-class validation failures) so the sync orchestrator can report
   * them without failing the whole push.
   *
   * @param entries The entries to store
   * @return A promise that resolves when all entries are stored, optionally
   *   carrying witness receipts for the accepted entries.
   */
  putEntries(entries: StoreEntry[]): Promise<void | StoreEntryMetadata[] | PutEntriesAck>;

  /**
   * Apply witness receipts to entries already present in this (local) store.
   *
   * Each receipt is the server-stamped metadata for an entry this store
   * authored and pushed; applying it copies the witness fields (`receivedAt`,
   * `receivedByPublicKey`, `receivedDateSignature`, `receiptScheme`) onto the
   * stored entry and assigns it a fresh `receiptOrder` so the revision feed's
   * `scanEntriesSince` cursor re-discovers it and re-anchors it from the
   * provisional head to its committed `receivedAt` position (docs/accesscontrol.md
   * §5.3, §8). Receipts for entries not present locally are ignored.
   *
   * Optional: stores without a receipt-order backbone may omit this.
   */
  applyWitnessReceipts?(receipts: StoreEntryMetadata[]): Promise<void>;

  /**
   * Get entries by their IDs.
   * Returns only entries that exist in this store.
   *
   * @param ids The IDs of the entries to fetch
   * @return A list of entries (may be shorter than input if some don't exist)
   */
  getEntries(ids: string[]): Promise<StoreEntry[]>;

  /**
   * Get metadata for a single entry without loading its encrypted payload.
   *
   * This is useful for dependency planning and attachment range access where
   * callers only need dependency links, sizes, or timestamps before deciding
   * which payload entries to fetch.
   *
   * @param id The entry ID to look up
   * @return The entry metadata, or null if the entry does not exist
   */
  getEntryMetadata(id: string): Promise<StoreEntryMetadata | null>;

  /**
   * Optionally plan a plaintext attachment read range.
   *
   * Implementations may optimize metadata traversal (for example via batching,
   * dependency pre-resolution, or caching) while callers still receive a
   * backend-agnostic chunk plan.
   *
   * Custom stores do not need to implement this from scratch: core helper
   * planners can compose existing methods like `getEntryMetadata()` and
   * `resolveDependencies()`.
   *
   * @param lastChunkId The newest attachment chunk entry ID
   * @param attachmentSize Declared plaintext attachment size
   * @param options Requested plaintext byte window
   * @return A read plan for the requested attachment bytes
   */
  planAttachmentReadByWalkingMetadata?(
    lastChunkId: string,
    attachmentSize: number,
    options: AttachmentReadPlanOptions
  ): Promise<AttachmentReadPlan>;

  /**
   * Check which IDs from the provided list exist in this store.
   *
   * @param ids The IDs to check
   * @return A list of IDs that exist in this store
   */
  hasEntries(ids: string[]): Promise<string[]>;

  /**
   * Find entries in the store that are not listed in the given list of IDs.
   * Used for synchronization to identify which entries we have that the peer doesn't.
   *
   * @param knownIds The list of entry IDs we already have
   * @return A list of entry metadata for entries we have that aren't in knownIds
   */
  findNewEntries(knownIds: string[]): Promise<StoreEntryMetadata[]>;

  /**
   * Find entries in the store for a specific document that are not listed in the given list of IDs.
   *
   * @param knownIds The list of entry IDs we already have
   * @param docId The ID of the document
   * @return A list of entry metadata for entries we have that aren't in knownIds
   */
  findNewEntriesForDoc(knownIds: string[], docId: string): Promise<StoreEntryMetadata[]>;

  /**
   * Find entries by type and creation date range.
   * 
   * This method allows efficient filtering of entries at the store level,
   * which is especially important for network stores where server-side filtering
   * reduces data transfer.
   * 
   * @param type The entry type to filter by (e.g., "doc_create", "doc_delete")
   * @param creationDateFrom Optional start timestamp (inclusive). If null, no lower bound.
   * @param creationDateUntil Optional end timestamp (exclusive). If null, no upper bound.
   * @return A list of entry metadata matching the criteria
   */
  findEntries(
    type: StoreEntryType,
    creationDateFrom: number | null,
    creationDateUntil: number | null
  ): Promise<StoreEntryMetadata[]>;

  /**
   * Get all entry IDs in the store.
   * Used for synchronization to identify which entries we have.
   *
   * @return A list of all entry IDs in the store
   */
  getAllIds(): Promise<string[]>;

  /**
   * Cursor-based metadata scan.
   * Preferred for large stores to avoid known-id set exchange.
   *
   * Ordering is deterministic: (receiptOrder ASC, id ASC).
   * Returned entries are strictly after `cursor`.
   */
  scanEntriesSince?(
    cursor: StoreScanCursor | null,
    limit?: number,
    filters?: StoreScanFilters
  ): Promise<StoreScanResult>;

  /**
   * Optional probabilistic summary over entry IDs for sync optimization.
   * Callers must still perform exact reconciliation for correctness.
   */
  getIdBloomSummary?(): Promise<StoreIdBloomSummary>;

  /**
   * Optional cheap head descriptor for incremental sync.
   *
   * Returns the store's current cursor epoch and the highest receiptOrder
   * assigned so far. Sync peers persist the scan cursor together with the
   * epoch: on the next sync, an unchanged epoch with
   * `maxReceiptOrder <= cursor.receiptOrder` means there is nothing new to
   * scan, and a changed epoch invalidates the persisted cursor entirely.
   */
  getStoreHead?(): Promise<StoreHead>;

  /**
   * Optional record of a completed copy of this store into another one: the
   * epoch of the target, or `null`. Kept by stores that data is moved out of
   * (see `migrateStoreEntries`).
   */
  getMigratedTo?(): Promise<string | null>;
  setMigratedTo?(targetEpoch: string): Promise<void>;

  /**
   * Plan causal materialization for a single document.
   * This allows callers to fetch only required entries instead of scanning/applying
   * full history every time.
   */
  planDocumentMaterialization(
    docId: string,
    options?: MaterializationPlanOptions
  ): Promise<DocumentMaterializationPlan>;

  /**
   * Plan causal materialization for multiple documents in one call.
   * Batch planning is important for high-latency network stores to reduce round trips.
   */
  planDocumentMaterializationBatch(
    docIds: string[],
    options?: MaterializationPlanOptions
  ): Promise<DocumentMaterializationBatchPlan>;

  /**
   * Resolve the dependency chain starting from an entry ID.
   * Returns IDs in dependency order, traversing backward through dependencyIds.
   * 
   * This is useful for:
   * - Loading all chunks of an attachment (traverse from last to first chunk)
   * - Finding all changes needed to reconstruct a document state
   * - Stopping at snapshots when loading documents (use options.stopAtEntryType)
   *
   * @param startId The entry ID to start traversal from
   * @param options Optional traversal options:
   *   - stopAtEntryType: Stop when encountering an entry of this type (e.g., "doc_snapshot")
   *   - maxDepth: Maximum number of hops to traverse
   *   - includeStart: Whether to include startId in the result (default: true)
   * @return A list of entry IDs in dependency order (oldest first by default)
   * @throws MissingDependencyError when the start entry or an entry on the
   *   chain is not in the store (entries cut off by `maxDepth` or behind a
   *   `stopAtEntryType` entry are not visited, so they never count as missing)
   */
  resolveDependencies(
    startId: string,
    options?: Record<string, unknown>
  ): Promise<string[]>;

  /**
   * Purge all entries for a specific document from the store.
   * This breaks append-only semantics but is required for GDPR compliance
   * (right to be forgotten).
   * 
   * After purging, all entries for the specified document will be removed
   * from the store. Content bytes that are no longer referenced by any
   * entry should also be cleaned up.
   * 
   * @param docId The document ID whose entries should be purged
   * @return A promise that resolves when the purge is complete
   * @throws Error if the store implementation does not support purging
   */
  purgeDocHistory(docId: string): Promise<void>;

  /**
   * Delete chunks for one attachment that never committed to document history.
   * Implementations must update content refcounts and byte accounting.
   */
  deleteEntriesForAttachment?(docId: string, attachmentId: string): Promise<number>;

  /**
   * Delete specific entry ids, used for small local recovery ledger records.
   */
  deleteEntriesById?(entryIds: string[]): Promise<number>;

  /**
   * Optional lifecycle hook for stores that persist local data.
   * Implementations should delete all local store data and reset in-memory state.
   */
  clearAllLocalData?(): Promise<void>;

  /**
   * Optional readiness API for stores with background index creation.
   * Stores without indexing should resolve immediately with ready status.
   */
  awaitIndexReady?(options?: AwaitIndexReadyOptions): Promise<StoreIndexBuildStatus>;

  /**
   * Optional status API for index build progress.
   */
  getIndexBuildStatus?(): StoreIndexBuildStatus;

  /**
   * Optional status API for metadata-segment compaction observability.
   */
  getCompactionStatus?(): Promise<StoreCompactionStatus>;

  /**
   * Optional unique fingerprint for local cache scoping.
   * Must be stable across restarts and unique per store backend/location.
   *
   * Examples:
   * - On-disk store: "disk:/data/myapp/contacts"
   * - IndexedDB store: "idb:default/contacts"
   * - Network store: "net:https://sync.example.com/contacts"
   *
   * If not implemented, BaseMindooDB falls back to getId().
   */
  getCacheIdentity?(): string;
}
