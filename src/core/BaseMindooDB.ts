// Import platform-appropriate Automerge implementation
// React Native: native Rust (react-native-automerge-generated)
// Browser/Node.js: WASM (@automerge/automerge/slim)
import { isAtomicDirectoryField, withAtomicStrings } from "./accesscontrol/atomicFields";
import { MindooFilingStore, type FilingStoreOptions } from "./filing/MindooFilingStore";
import type { FilingIndex } from "./filing/FilingIndex";
import { Automerge } from "./automerge-adapter";
import { applyChangesInSlices } from "./applyChangesInSlices";
import type { MaterializeEntry, MaterializeResult, MaterializeTask } from "./materialize/materializeCore";
import type { ResolvedSummaryConfig } from "./indexing/summary/types";
import type { ResolvedFulltextConfig } from "./indexing/fulltext/types";
import {
  assertDocumentLoadWithinBudget,
  getDocumentLoadBudget,
  estimateDocumentLoad,
  isDocumentTooLargeError,
} from "./documentLoadGuard";
import { ChangeDocDraft, diffTextSplice, fieldTypeOf, type DraftOp } from "./ChangeDocDraft";
import {
  LARGE_STRING_ATOMIC_THRESHOLD,
  MINDOO_VALUE_TAG,
  TEXT_ASSIGN_SPLICE_THRESHOLD,
  assertCounterAmount,
  parseTypedValue,
  toTimestampDate,
} from "./values";
import {
  entryTrustedTime,
  isProvisional,
  isVersioned,
  metadataWitnessState,
} from "./storeEntryTime";
import {
  decodeChangeAttribution,
  encodeChangeAttribution,
  type ChangeAttribution,
  type ChangeAttributionInput,
} from "./changeAttribution";
// Import types from WASM package (types are compatible across implementations)
import type * as AutomergeTypes from "@automerge/automerge/slim";
import {
  MindooDB,
  CreateOptions,
  DeleteOptions,
  ListDocumentIdsOptions,
  InaccessibleDocumentInfo,
  ListDocumentCreationDatesOptions,
  DocumentCreationDate,
  IterateChangesOptions,
  UndeleteOptions,
  BulkChangeOptions,
  BulkChangeResult,
  BulkUndeleteOptions,
  ChangeOptions,
  PatchOptions,
  CUSTOM_DOC_ID_REGEX,
  DOC_ID_PREFIX_REGEX,
  DIRECTORY_DB_ID,
  USER_DIRECTORY_DB_ID,
  PUBLIC_INFOS_KEY_ID,
  DocumentDagAnalysisTimestamp,
  DocumentDagAnalysisResult,
  DocumentDagBranchMaterializationResult,
  DocumentRestoreResult,
  DocumentDagDecodedChangeSummary,
  DocumentDagEntryDetails,
  DocumentConflictAnalysisEvent,
  DocumentConflictAnalysisOptions,
  DocumentConflictBaseValue,
  DocumentConflictBaseValueQuery,
  DocumentConflictLocation,
  DocumentConflictPath,
  DocumentConflictReport,
  DocumentConflictReportOptions,
  DocumentConflictSummary,
  DocumentConflictValueSummary,
  ConflictScanCheckpoint,
  MindooDoc,
  MindooDocPayload,
  MindooDocumentPayloads,
  MindooFieldType,
  StoreEntry,
  StoreEntryMetadata,
  StoreEntryAttachmentRef,
  StoreEntryType,
  CURRENT_STORE_ENTRY_VERSION,
  MindooTenant,
  ProcessChangesCursor,
  ProcessChangesResult,
  DocumentHistoryResult,
  RevisionCursor,
  ChangeRevisionResult,
  AttachmentReference,
  AttachmentExtractionStatus,
  ATTACHMENT_EXTRACTED_TEXT_MAX_CHARS,
  AttachmentConfig,
  DocumentCacheConfig,
  SnapshotConfig,
  SigningKeyPair,
  EncryptedPrivateKey,
  PerformanceCallback,
  ProcessChangeSummaryResult,
  IncompleteAttachmentUploadReclaimResult,
  SyncOptions,
  SyncResult,
  DocumentHistoryPageEntry,
  DocumentHistoryPageOptions,
  DocumentHistoryPageResult,
  MindooTextEdit,
  MindooJsonPatch,
  MindooTextCursorOptions,
  MindooTextCursorPosition,
  MindooTextCursorPositionsResult,
  MindooTextCursorsResult,
  MindooJsonPatchResult,
  MindooRichTextPatch,
  MindooRichTextPatchResult,
  MindooRichTextStepPatch,
  MindooDocumentUpdate,
  MindooRichTextSnapshot,
  MindooAutomergeSnapshot,
  MindooAutomergeChangesPatch,
  MindooAutomergePatchResult,
  MindooRichTextSpan,
  MindooTextPatch,
  MindooTextPatchResult,
  WarmerScheduler,
  StartBackgroundWarmerOptions,
  BackgroundWarmerProgress,
  DbChange,
  DbChangeEvent,
  DbChangeListener,
  RejectedPutEntry,
  PutEntriesAck,
} from "./types";
import { commonUpdateBaseHeads } from "./types";
import type { BuiltinIngestEntry } from "./types";
import { BaseMindooTenant } from "./BaseMindooTenant";
import { JOIN_REQUESTS_DB_ID } from "./joinrequests/types";
import { StoreKind } from "./appendonlystores/types";
import type {
  ContentAddressedStore,
  StoreScanCursor,
  StoreScanFilters,
  StoreScanResult,
  StoreIdBloomSummary,
  StoreHead,
} from "./appendonlystores/types";
import { bloomMightContainId } from "./appendonlystores/bloom";
import {
  syncEntriesBetweenStores,
  setSyncAbortSignalOnStore,
  getStoreBloomSummary,
  filterMissingIds,
} from "./appendonlystores/syncStores";
import type { SyncScanCursorStore } from "./appendonlystores/syncStores";
import { NetworkErrorType } from "./appendonlystores/network/types";
import {
  computeDocumentMaterializationPlan,
  topologicalByDependencies,
} from "./appendonlystores/MaterializationPlanner";
import {
  computeBranchMaterializationPlan,
  computeDocumentDagAnalysis,
  computeHeadsMaterializationPlan,
  isDeletedFromHeads,
  isDagEntry,
  orderDagEntriesCausally,
  pruneToGroundedEntries,
} from "./DocumentDagAnalysis";
import {
  computeDocumentConflictAnalysisPlan,
  formatDocumentConflictPath,
} from "./DocumentConflictAnalysis";
import { planAttachmentReadByWalkingMetadata } from "./appendonlystores/AttachmentReadPlanner";
import { guardStoreAgainstPurgedDocuments } from "./appendonlystores/purgedDocumentGuard";
import {
  purgeDocumentHistoryFromStores,
  type DocumentHistoryPurgeOutcome,
} from "./appendonlystores/purgeDocumentHistory";
import {
  generateDocEntryId,
  computeContentHash,
  parseDocEntryId,
  generateDocId,
  matchesAnyDocIdPrefix,
  normalizeDocIdPrefixes,
  generateUniqueAttachmentChunkId,
  generateAttachmentId,
  generateRandomUuid,
} from "./utils/idGeneration";
import { semanticNow } from "./utils/timeSource";
import {
  BulkChangeError,
  isDocumentMissingError,
  DocumentDeletedError,
  DocumentNotFoundError,
  isSymmetricKeyNotFound,
  SymmetricKeyNotFoundError,
} from "./errors";
import { withScopedSealedKeys } from "./userkeys/scopedSealedKeys";
import {
  buildEntrySigningBytes,
  entrySignatureFieldsFromEntry,
  verifyEntrySignatureWithImportedKey,
} from "./crypto/EntrySignature";
import type { EntryProvenance } from "./crypto/EntrySignature";
import type { CopyEngineHost } from "./copy/host";
import { canCopyDocument, copyDocument } from "./copy/copyDocument";
import { copyDocuments } from "./copy/copyDocuments";
import {
  checkDocumentArchiveImport,
  exportDocumentArchive,
  importDocumentArchive,
  readDocumentArchive,
  type DocumentArchive,
  type DocumentArchiveFiles,
  type DocumentArchiveImportCheck,
  type ExportDocumentArchiveOptions,
  type ImportDocumentArchiveOptions,
  type ImportDocumentArchiveResult,
} from "./archive/documentArchive";
import type {
  CopyDocumentOptions,
  CopyDocumentResult,
  CopyDocumentSelector,
  CopyDocumentsOptions,
  CopyDocumentsResult,
  CopyFeasibility,
} from "./copy/types";
import {
  QuarantineRecord,
  snapshotHeadsMatch,
} from "./accesscontrol/materializationGuard";
import {
  DocumentVerdictFold,
  compareVerdictOrder,
  verdictTime,
  type VerdictDirectory,
  type VerdictFoldHost,
} from "./accesscontrol/DocumentVerdictFold";
import type { RuleType, AccessDecision } from "./accesscontrol/types";
import { AccessDeniedError } from "./accesscontrol/AccessDeniedError";
import { grantForSigningKey, signingKeysEqual } from "./accesscontrol/DirectoryStateNode";
import { Logger, MindooLogger, getDefaultLogLevel, LogLevel } from "./logging";
import { validateDatabaseId } from "./databaseIdValidation";
import {
  evaluateBuiltinWrite,
  hasBuiltinWriteInvariant,
  isPersonalUserdirectoryDocId,
  entryTypeToBuiltinOp,
  shouldSkipLoadedEntry,
  usernameHashFromCreateChangeBytes,
  isPurgeRequestDocId,
  personalDatabaseOwner,
  resolvePersonalDatabaseOwner,
  PURGE_REQUEST_FORM,
  PURGE_REQUEST_ID_PREFIX,
  type BuiltinWriteOp,
} from "./builtinDbInvariants";
import {
  applyEncryptForAdds,
  applyEncryptForCreate,
  applyEncryptForRemoves,
  newestRecipientBlock,
  readEncryptFor,
  resolveRecipientSpecs,
  resolveRecipientsFromPayload,
  isPayloadEncryptedFor,
  sealToTargets,
  type ResolvedWrapTarget,
} from "./userkeys/recipients";
import {
  ENCRYPT_FOR_FIELD,
  DEFAULT_RECIPIENT_HISTORY,
  groupKeyDocIdOf,
  allRecipientWraps,
  hasRecipientWraps,
  isSealedKeyId,
  sealedKeyDocId,
  sealedKeyId,
  type EntryRecipients,
  type RecipientChangeOptions,
  type RecipientChangeResult,
  type RecipientRepairNeed,
  type RecipientSpec,
} from "./userkeys/sealedTypes";
import {
  DEPOSIT_KEY_DOC_PREFIX,
  depositKeyDocId,
  depositKeyInfoOf,
  generateDepositKey,
  importDepositPrivateKey,
  isDepositKeyDocId,
  type DepositKeyInfo,
} from "./userkeys/depositKeys";
import { fingerprintPublicKeyPem } from "./userkeys/fingerprint";
import { listCacheIds, putCacheRecords, type LocalCacheRecord, type LocalCacheStore } from "./cache/LocalCacheStore";
import type { ICacheable } from "./cache/CacheManager";
import type { CacheManager } from "./cache/CacheManager";
import { DocumentSummaryStore } from "./indexing/summary/DocumentSummaryStore";
import { DraftSummaryStore } from "./drafts/DraftSummaryStore";
import { DraftFullTextIndex } from "./drafts/DraftFullTextIndex";
import { DraftNotAllowedError, type DraftDatabaseContext } from "./drafts/DraftDatabaseContext";
import type { SummaryConfig } from "./indexing/summary/types";
import {
  sanitizeSummaryConfig,
  DB_SETUP_DOC_ID,
  SUMMARY_SETUP_FIELD,
} from "./indexing/summary/types";
import { DocumentFullTextIndex } from "./indexing/fulltext/DocumentFullTextIndex";
import type {
  AttachmentTextExtractor,
  FulltextConfig,
  FulltextSearchOptions,
  FulltextSearchResult,
} from "./indexing/fulltext/types";
import {
  sanitizeFulltextConfig,
  wantsFulltextIndex,
  FULLTEXT_SETUP_FIELD,
} from "./indexing/fulltext/types";
import {
  sanitizeExtractionConfig,
  EXTRACTION_SETUP_FIELD,
  ExtractionConfig,
} from "./extraction/types";
import { executeQuery } from "./query/executeQuery";
import { executeAggregate } from "./query/executeAggregate";
import type {
  MindooAggregateRequest,
  MindooAggregateResult,
  MindooQuery,
  MindooQueryOptions,
  MindooQueryResult,
  MindooTimePoint,
  TimeBasis,
  TimeRounding,
} from "./query/types";
import { MindooQueryError } from "./query/types";
import {
  diffQueryResults,
  normalizeTimeBasis,
  normalizeTimePoint,
  roundTimePoint,
  type MindooCompareAtRequest,
  type MindooCompareAtResult,
} from "./query/compareAt";
import { createEphemeralSummaryView } from "./query/queryView";
import { HistoryIndex } from "./history/HistoryIndex";
import { UnreadableEntryError, type HistoryAccessControl } from "./history/historyAccess";
import { getHistoryTable, MemoryHistoryTable, type HistoryTable } from "./history/HistoryTable";
import {
  HISTORY_SETUP_FIELD,
  sanitizeHistoryConfig,
  type HistoryConfig,
  type HistoryIndexStatus,
  type HistoryIndexUpdateOptions,
} from "./history/types";
import { InlineMaterializationPool } from "./materialize/pool";
import {
  aggregateAtSql as historyAggregateAtSql,
  agentRuns as historyAgentRuns,
  type MindooAgentRunsRequest,
  type MindooAgentRunsResult,
  docsWithRunAt as historyDocsWithRunAt,
  changeStats as historyChangeStats,
  durations as historyDurations,
  compileHistoryFilter,
  filterCovered,
  queryHistory as runHistoryQuery,
  stateAt as historyStateAt,
  transitions as historyTransitions,
  trend as historyTrend,
  type HistoryCoverage,
  type HistoryQueryOptions,
  type HistoryQuerySource,
  type MindooChangeStat,
  type MindooChangeStatsRequest,
  type MindooDurationStats,
  type MindooDurationsRequest,
  type MindooHistoryQuery,
  type MindooHistoryQueryResult,
  type MindooTransition,
  type MindooTransitionsRequest,
  type MindooTrendRequest,
  type MindooTrendResult,
} from "./history/historyQueries";
import { aggregateRows } from "./query/executeAggregate";
import type {
  EphemeralSummaryView,
  MindooQueryViewDefinition,
} from "./query/queryView";
import { executeQueryLive } from "./query/queryLive";
import type { MindooQuerySubscription } from "./query/queryLive";
import type { VirtualViewUpdateOptions } from "./indexing/virtualviews/IVirtualViewDataProvider";
import { maxOf, minOf, pushAll } from "./utils/largeArrays";
import { BackgroundTaskTracker } from "./BackgroundTaskTracker";
import { ChangefeedIndex, type ChangefeedReader } from "./indexing/ChangefeedIndex";
import {
  getDocStateTable,
  type DocStateRow,
  type DocStateTable,
} from "./cache/DocStateTable";

/** Entries that delete or restore a document. */
const isLifecycleSwitch = (entry: StoreEntryMetadata): boolean =>
  entry.entryType === "doc_delete" || entry.entryType === "doc_undelete";

/**
 * Default chunk size for attachments: 256KB
 */
const DEFAULT_CHUNK_SIZE_BYTES = 256 * 1024;
const ATTACHMENT_WRITE_BATCH_BYTES = 16 * 1024 * 1024;
const ATTACHMENT_WRITE_RETRY_DELAYS_MS = [50, 250, 1000];
const DEFAULT_ATTACHMENT_STREAM_BATCH_SIZE = 4;
const DEFAULT_SNAPSHOT_MIN_CHANGES = 100;
/** L2 records written together at most, by number and by size. */
const L2_FLUSH_BATCH_DOCS = 100;
const L2_FLUSH_BATCH_BYTES = 2 * 1024 * 1024;
/** Limits of one part of a bulk change, see `BulkChangeOptions.batchSize`. */
const DEFAULT_BULK_CHANGE_DOCS = 200;
const BULK_CHANGE_BYTES = 4 * 1024 * 1024;
const BULK_CHANGE_CONCURRENCY = 8;
/**
 * Entries per store read of the cursor walk over local writes: their
 * metadata only, and few round trips, which wait behind the writes of a bulk
 * import.
 */
const CURSOR_WALK_PAGE = 5000;
const DEFAULT_SNAPSHOT_COOLDOWN_MS = 10 * 60 * 1000;
const DEFAULT_MAX_CACHED_DOCS = 128;
/**
 * Documents materialized ahead during changefeed iteration. Kept well below
 * {@link DEFAULT_MAX_CACHED_DOCS} so a window cannot evict itself out of L1
 * before the iteration reaches it.
 */
const DEFAULT_ITERATE_PREFETCH_WINDOW_DOCS = 32;
const DEFAULT_WARMER_BATCH_SIZE = 50;
/**
 * Default number of cached documents fetched per `getMany` batch during
 * the eager startup restore. 256 is a balance between IDB transaction
 * overhead (favours larger batches) and transient memory pressure
 * during decryption (favours smaller batches): at ~50 KB/doc this is
 * roughly 25 MB of transient encrypted+decrypted bytes per batch.
 * Tunable via {@link DocumentCacheConfig.restoreBatchSize}.
 */
const DEFAULT_RESTORE_BATCH_SIZE = 256;
/**
 * Cap for {@link BaseMindooDB.scannedEntryMetadata}, counted in retained
 * metadata entries (not documents). Metadata is small (~300 bytes), so this
 * is a few tens of MB at the ceiling; past it, materialization falls back to
 * the per-document scan it would have done anyway.
 */
const MAX_SCANNED_ENTRY_METADATA_ENTRIES = 200_000;
/** Time-travel instances kept open for `asOf` queries per database (LRU). */
const MAX_AS_OF_INSTANCES = 3;
/**
 * Encrypted payload bytes per batched entry fetch
 * ({@link BaseMindooDB.prefetchEntriesForDocuments}). Bounds response size
 * and peak memory; the count limit below stays far under the server's
 * per-request id cap, so bytes are the binding constraint in practice.
 */
const MATERIALIZATION_PREFETCH_PAGE_BYTES = 8 * 1024 * 1024;
const MATERIALIZATION_PREFETCH_MAX_IDS = 5_000;
/**
 * Documents in a prefetch window without retained metadata that justify one
 * bulk metadata scan of the whole store
 * ({@link BaseMindooDB.warmScannedEntryMetadataFromStore}). A store-wide scan
 * costs one request per 1000 entries, so it repays itself after a handful of
 * per-document scans.
 */
/** A bulk pass (summary build) whose windows may be materialized in workers. */
interface BulkExtraction {
  /** What the pass extracts: summary fields or full-text fields (one consumer per pass). */
  summary?: ResolvedSummaryConfig;
  fulltext?: { config: ResolvedFulltextConfig; extractors: boolean };
  /** Prepared summary entries per document, taken by the iteration. */
  results: Map<string, { changeSeq: number; value: unknown }>;
  /** Documents of windows still in the pool: the iteration waits for these. */
  pending: Map<string, Promise<void>>;
}

/**
 * Prefetch window of a bulk pass with a materialization pool. Larger than the
 * regular window: its results are summary entries, not documents in L1, and
 * the workers get enough per message.
 */
const BULK_PREFETCH_WINDOW_DOCS = 256;

/** Documents of a bulk window prepared at the same time (see materializeWindowInPool). */
const BULK_PREPARE_CONCURRENCY = 16;

/** Smallest prefetch window worth sending to the materialization pool. */
const BULK_MATERIALIZE_MIN_DOCS = 8;

const METADATA_WARMUP_MIN_UNCOVERED_DOCS = 8;
/**
 * Backoff before retrying a rate-limited prefetch request when the server
 * sends no `Retry-After`. The number of entries also caps the retry count.
 */
const PREFETCH_RATE_LIMIT_DELAYS_MS = [250, 1_000, 3_000];
/** Upper bound for an honoured `Retry-After`, so a prefetch cannot hang. */
const PREFETCH_MAX_RATE_LIMIT_DELAY_MS = 10_000;

/**
 * Read the type off a transport error by shape rather than `instanceof`:
 * the error crosses module and bundle boundaries, where prototype identity is
 * not reliable. Returns null for anything that is not a `NetworkError`.
 */
function networkErrorType(error: unknown): NetworkErrorType | null {
  const candidate = error as { name?: unknown; type?: unknown } | null;
  if (
    !candidate ||
    candidate.name !== "NetworkError" ||
    typeof candidate.type !== "string"
  ) {
    return null;
  }
  return candidate.type as NetworkErrorType;
}

/**
 * How long to wait before retrying a rate-limited request, or null when the
 * error is not a rate limit or the retries are exhausted. Honours the
 * server's `Retry-After` when it asks for a longer wait than our backoff.
 */
function rateLimitRetryDelayMs(error: unknown, attempt: number): number | null {
  if (
    networkErrorType(error) !== NetworkErrorType.RATE_LIMITED ||
    attempt >= PREFETCH_RATE_LIMIT_DELAYS_MS.length
  ) {
    return null;
  }
  const retryAfterMs = (error as { retryAfterMs?: unknown }).retryAfterMs;
  const requested =
    typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs)
      ? retryAfterMs
      : 0;
  return Math.min(
    Math.max(requested, PREFETCH_RATE_LIMIT_DELAYS_MS[attempt]),
    PREFETCH_MAX_RATE_LIMIT_DELAY_MS,
  );
}

/**
 * Default {@link WarmerScheduler}: a simple `setTimeout(0)` yield that
 * works in Node, browsers, and React Native without pulling in any
 * runtime-specific APIs.
 */
const DEFAULT_WARMER_SCHEDULER: WarmerScheduler = {
  yield(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, 0));
  },
};

/**
 * On-disk format version for L2 (persisted) document cache records.
 *
 * v1 (implicit): legacy header with `id, createdAt, lastModified,
 * decryptionKeyId, isDeleted` only. No version field.
 *
 * v2: explicit `version: 2` header, plus `changeSeq` and
 * `automergeHeads` so the L2 read path can detect freshness without
 * touching the document store, and apply only missing changes when
 * stale (see Phase 1c of the L1/L2 cache plan).
 *
 * v3: a record may be followed by incremental records (type
 * {@link DOC_DELTA_CACHE_TYPE}): `Automerge.saveSince()` of the changes
 * flushed after it, each with a full v3 header of the state it brings the
 * document to. The base header carries a random `gen`; a delta only counts
 * when it has the same `gen` and the next `seq`, and only as many deltas
 * as the metadata checkpoint lists (`l2DeltaCounts`) are read. So a delta
 * left behind by a crash or by an older base is ignored, and the document
 * is then brought up to date from the store like any stale L2 record.
 * v2 records are still read (as a base without deltas); readers of v2
 * skip v3 records and materialize the document from the store.
 *
 * v1 records are silently ignored on restore - the next read of that
 * doc falls through to the normal materialization path and re-flushes
 * with a v3 header.
 */
const DOC_CACHE_HEADER_VERSION = 3;

/** Header versions of L2 document records this code can read. */
const READABLE_DOC_CACHE_HEADER_VERSIONS = new Set([2, 3]);

/** Cache store type of incremental L2 document records (see v3 above). */
const DOC_DELTA_CACHE_TYPE = "docdelta";

/**
 * When a flush writes only the changes since the last flush instead of the
 * whole document: a full `Automerge.save()` costs roughly 65 ms per MB of
 * document (blocking) and rewrites all of it, a delta of a small change
 * well under 1 ms and a few hundred bytes. Small documents are always
 * saved in full (one record, no read overhead). The chain is compacted
 * into a new full record once it is long or large, so reading a document
 * stays about as fast as loading one full record.
 */
const L2_DELTA_MIN_BASE_BYTES = 256 * 1024;
const L2_DELTA_MAX_COUNT = 32;

/** Doc-state rows read per query when a database opens. */
const DOC_STATE_READ_PAGE = 5000;
const L2_DELTA_MAX_BASE_RATIO = 0.25;

/** What the writer knows about the L2 record chain of one document. */
interface L2DeltaChain {
  /** `gen` of the base record; deltas of another base are ignored. */
  gen: string;
  /** Automerge heads of base + deltas, i.e. what the L2 record holds. */
  heads: string[];
  /** Deltas written after the base. */
  count: number;
  deltaBytes: number;
  baseBytes: number;
  /**
   * Read from L2 with deltas: the next flush writes a full record, so the
   * chain is read at most once. Loading base + deltas costs more than
   * loading one full record (on large collaborative texts up to ~1.6x).
   */
  compactDue?: boolean;
}

function newL2Gen(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Frame an L2 record: 4-byte header length (big-endian) + header JSON + payload. */
function frameDocCacheRecord(header: Record<string, unknown>, payload: Uint8Array): Uint8Array {
  const headerBytes = new TextEncoder().encode(JSON.stringify(header));
  const value = new Uint8Array(4 + headerBytes.length + payload.length);
  new DataView(value.buffer).setUint32(0, headerBytes.length, false);
  value.set(headerBytes, 4);
  value.set(payload, 4 + headerBytes.length);
  return value;
}

/**
 * How many quarantine records one document keeps in the audit log.
 *
 * One refused entry usually taints its causal dependents too (the
 * `cascade_dependent` reason), so a single bad entry near the start of a long
 * history can quarantine everything after it. The log exists to say which
 * document is affected and why; a bounded sample of entry ids answers that as
 * well as an unbounded one, and keeps one broken document from crowding every
 * other out of the log — and out of the checkpoint it is written to.
 */
const MAX_QUARANTINE_RECORDS_PER_DOC = 200;

/**
 * How many documents the audit log covers at once. Oldest-first eviction: a
 * document that started failing long ago has had its chance to be noticed,
 * whereas dropping the newest would hide the problem the user is looking at.
 */
const MAX_QUARANTINE_DOCS = 500;

/**
 * Result of deserializing a persisted L2 document cache record.
 *
 * `internal` is the materialized {@link InternalDoc}. `persistedChangeSeq`
 * and `persistedHeads` are the freshness sentinels written at flush
 * time, used by the L2 read path to decide whether the record is up to
 * date or needs incremental delta application.
 *
 * Returned only for v2 records; v1 (legacy) records yield `null` so
 * callers can skip them gracefully.
 */
interface DeserializedCachedDoc {
  internal: InternalDoc;
  persistedChangeSeq: number;
  /** The document's `lastModified` in the index that wrote the record (`null`: record of an older version). */
  persistedIndexLastModified: number | null;
  persistedHeads: string[];
  /** The record chain as read (base + the deltas that applied), for the next delta flush. */
  chain: L2DeltaChain | null;
}

/**
 * Internal representation of a document with its Automerge state
 */
/** A change that passed every check and waits for the write of its {@link ChangeBatch}. */
interface PreparedDocChange {
  /** The working copy the change was made on. */
  fork: InternalDoc;
  entries: StoreEntry[];
  changeBytes: Uint8Array[];
  now: number;
  recipients?: EntryRecipients;
  signingKeyPair?: SigningKeyPair;
  signingKeyPassword?: string;
}

/**
 * Collects the changes of one part of a bulk change. The changes are made on
 * copies of the cached documents, so nothing of a part that is not written
 * reaches a cache or a reader.
 */
interface ChangeBatch {
  forks: Map<string, { doc: InternalDoc; changeSeq: number | undefined }>;
  changes: PreparedDocChange[];
  bytes: number;
  /** Attachments the callbacks uploaded, removed again if the part fails. */
  uploads: Array<{ docId: string; attachmentId: string }>;
  /** The changes bring deleted documents back. */
  undelete: boolean;
}

interface InternalDoc {
  id: string;
  doc: AutomergeTypes.Doc<MindooDocPayload>;
  /**
   * Materialized by a scan (index build) and therefore not marked for the
   * persistent L2 cache; the first regular read promotes it (see
   * loadDocumentInternal).
   */
  scanOnly?: boolean;
  createdAt: number;
  lastModified: number;
  decryptionKeyId: string;
  isDeleted: boolean;
  /**
   * Whether any of this document's store entries is versioned but not yet
   * witnessed ({@link isProvisional}). Surfaced via
   * {@link MindooDoc.isAwaitingWitness}. Optional on the in-memory shape:
   * construction sites that have the document's metadata compute it; the rest
   * default to `false` (legacy / unknown docs are never awaiting witness).
   */
  awaitingWitness?: boolean;
  /**
   * Whether this document is witness-era (has a versioned store entry) AND fully
   * witnessed (no entry still provisional). Surfaced via
   * {@link MindooDoc.isWitnessed}. Mutually exclusive with
   * {@link awaitingWitness}; legacy docs (no versioned entries) are neither.
   * Optional on the in-memory shape: defaults to `false` for legacy/unknown docs.
   */
  witnessed?: boolean;
  /**
   * Whether the current KeyBag can decrypt this document. Surfaced via
   * {@link MindooDoc.isAccessible}. Optional on the in-memory shape: normally
   * loaded docs omit it (treated as `true`); only the inaccessible-key
   * changefeed tombstone built by {@link BaseMindooDB.buildInaccessibleDoc}
   * sets it to `false` (docs/accesscontrol.md §13).
   */
  accessible?: boolean;
  /**
   * Memoized result of converting {@link doc} to a plain JS object
   * ({@link BaseMindooDB.convertAutomergeToJS}), keyed by the Automerge heads
   * that produced it ({@link jsCacheHeads}). Repeated `getData()` calls on an
   * unchanged document (view indexing, formulas, consumers iterating the same
   * doc) then skip the full re-materialization. Never mutated: `getData()`
   * always hands out a read-only proxy over this object.
   */
  jsCache?: MindooDocPayload;
  /** Automerge heads (joined) that {@link jsCache} was computed from. */
  jsCacheHeads?: string;
  /** Latest recipient block for a sealed document, used by `getRecipients()`. */
  sealedRecipients?: EntryRecipients;
}

/**
 * Cached per-document merged state for the revision-grain changefeed LRU
 * (see {@link BaseMindooDB.revisionFeedDocCache}). `doc` is the merge of exactly
 * the replay entries in `coveredIds`; `createdAt`/`decryptionKeyId` come from the
 * document's `doc_create` entry.
 */
interface RevisionFeedDocState {
  doc: AutomergeTypes.Doc<MindooDocPayload>;
  /** Replay entry ids whose merge `doc` represents. */
  coveredIds: Set<string>;
  createdAt: number;
  decryptionKeyId: string;
}

/**
 * Local visibility state for an index entry.
 *
 * - `"visible"`: the current tenant KeyBag can resolve the document's
 *   encryption key, so the doc participates in the public read paths
 *   (`getAllDocumentIds`, `iterateChangesSince`, virtual views, ...).
 * - `"inaccessible"`: the doc exists in the underlying store but the
 *   current KeyBag cannot decrypt it. The entry stays in the index as
 *   an internal tombstone so metadata-only consumers can emit a
 *   `isDeleted: true` change and removal from caches/views happens
 *   exactly once. The doc body is never materialized while in this
 *   state.
 *
 * Visibility is local cache/index state, *not* persisted into the
 * append-only store. The store entries are unchanged; only this
 * database instance's view of them flips.
 */
type DocumentAccessState = "visible" | "inaccessible";

/**
 * One row in the in-memory changefeed index.
 *
 * The index is the source of truth for what this `BaseMindooDB`
 * exposes to readers, ordered by `(changeSeq, docId)`. `decryptionKeyId`
 * and `accessState` are required to keep the visibility reconciliation
 * layer (see {@link BaseMindooDB.reconcileKeyVisibility}) self-contained:
 * they let cache/view consumers drop entries by key id without touching
 * document bodies, and let the read paths refuse to surface entries
 * whose key has been revoked.
 */
interface DocumentIndexEntry {
  /** Document id this entry represents. */
  docId: string;
  /** Monotonic local sequence assigned at the latest visibility transition. */
  changeSeq: number;
  /** Latest user-visible modification timestamp from the underlying store. */
  lastModified: number;
  /** Whether the latest known state is a tombstone (deleted *or* inaccessible). */
  isDeleted: boolean;
  /** Encryption key id used to decrypt this document's payload. */
  decryptionKeyId: string;
  /** See {@link DocumentAccessState}. */
  accessState: DocumentAccessState;
  /**
   * Whether the document has a versioned-but-un-witnessed entry
   * ({@link isProvisional}). Part of the change identity so a witness receipt
   * (which flips this from `true`→`false` without touching Automerge content)
   * bumps {@link changeSeq} and re-emits the doc on the metadata feed, letting
   * VirtualViews filtered on witness status re-evaluate it.
   */
  awaitingWitness: boolean;
  /**
   * Whether the document is witness-era and fully witnessed (see
   * {@link InternalDoc.witnessed}). Part of the change identity alongside
   * {@link awaitingWitness} so a witness receipt re-emits the doc on the
   * metadata feed.
   */
  witnessed: boolean;
}

interface VerifiedReplayChange {
  entry: StoreEntryMetadata;
  changeBytes: Uint8Array;
  automergeHash: string | null;
  dependencyHashes: string[];
}

interface ConflictDetectionResult {
  conflicts: DocumentConflictSummary[];
  resolutions: Array<
    Extract<DocumentConflictAnalysisEvent, { type: "conflictResolved" }>
  >;
  entriesApplied: number;
}

/**
 * Hard-coded initial Automerge change bytes that seed every document created
 * with a caller-provided id (`createDocument({ id })`).
 *
 * Two replicas independently invoking `createDocument({ id: ... })` must
 * produce the same initial Automerge change bytes/hash so the resulting
 * `doc_create` entries converge. We hard-code the bytes (rather than
 * regenerating them at runtime) for two reasons recommended by the Automerge
 * cookbook:
 *
 *  1. Future Automerge releases may change change-byte encoding. Hard-coding
 *     pins the wire format we shipped, so old custom-id docs stay mergeable.
 *  2. It prevents accidental schema drift in this file from silently shifting
 *     the doc_create entry id of every newly-created custom-id document.
 *
 * To intentionally regenerate these bytes (a breaking change for existing
 * custom-id documents in the field), run
 *   `node scripts/regen-custom-id-initial-change.js`
 * paste the new array below, then update the expected hash in
 * `__tests__/CustomIdInitialChange.test.ts`.
 *
 * The encoded change is:
 *   actor: 00000000000000c0  (well-known, 8 bytes; only used for this seed)
 *   time:  0
 *   deps:  []
 *   ops:   set `_attachments` = []
 *   hash:  b55efb45769e62bff921fd6f4fbb325a446d788ded077ec2a625c32e7631a190
 */
/** @internal Exported for tests only; do not import from app code. */
export const CUSTOM_DOC_ID_INITIAL_CHANGE_BYTES = new Uint8Array([
  133, 111, 74, 131, 181, 94, 251, 69, 1, 47, 0, 8, 0, 0, 0, 0, 0, 0, 0, 192, 1,
  1, 0, 0, 0, 5, 21, 14, 52, 1, 66, 2, 86, 2, 112, 2, 127, 12, 95, 97, 116, 116,
  97, 99, 104, 109, 101, 110, 116, 115, 1, 127, 2, 127, 0, 127, 0,
]);

/**
 * Returns the hard-coded initial Automerge change bytes used to seed every
 * custom-id document. Callers must apply these bytes into a fresh
 * `Automerge.init()` so that subsequent edits use the replica's own actor id
 * while still sharing Automerge ancestry with peers.
 */
function getCustomIdInitialChangeBytes(): Uint8Array {
  return CUSTOM_DOC_ID_INITIAL_CHANGE_BYTES;
}

/**
 * Whether a document's entries contain what it starts from: its `doc_create`, or a
 * snapshot (the only entry a dense sync may transfer). Change entries alone do not
 * make a document; they wait for their create (docs/accesscontrol.md §10).
 */
function hasDocumentOrigin(metadata: readonly StoreEntryMetadata[]): boolean {
  return metadata.some((entry) => entry.entryType === "doc_create" || entry.entryType === "doc_snapshot");
}

/**
 * BaseMindooDB is a platform-agnostic implementation of MindooDB
 * that works in both browser and server environments.
 *
 * It receives MindooTenant and ContentAddressedStore in the constructor,
 * allowing platform-specific implementations of those interfaces.
 *
 * Dependencies:
 * - @automerge/automerge: For CRDT document management
 * - Web Crypto API: Available in both browser (window.crypto) and Node.js (crypto)
 *   - Ed25519 signing/verification (Node.js 15+, Chrome 92+)
 *   - AES-256-GCM encryption (widely supported)
 *
 * TODO: Verify Automerge 2.x API methods:
 * - Automerge.getChangeHash(change) - verify method name
 * - Automerge.getHeads(doc) - verify method name  
 * - Automerge.load(bytes) - verify method name for snapshots
 * - Automerge.applyChanges(doc, changes) - verify method signature
 */
/** How far the changefeed numbering jumps when restored from a checkpoint. */
const CHANGE_SEQ_RESTORE_JUMP = 2 ** 30;


/**
 * Access-controlled materializations running per tenant. Directory syncs
 * return at once while one runs (see maybeMaterializeWithAccessControl).
 */
const aclMaterializeDepth = new WeakMap<object, number>();

export class BaseMindooDB implements MindooDB {
  private tenant: BaseMindooTenant;
  /** The tenant as passed in, for {@link getTenant}; {@link tenant} is its sealed-scoped view. */
  private readonly ownerTenant: BaseMindooTenant;
  private store: ContentAddressedStore;
  private attachmentStore: ContentAddressedStore;
  /**
   * Per-tenant quarantine/audit log of entries rejected during materialization
   * (docs/accesscontrol.md §10), grouped by document and persisted in the
   * metadata checkpoint. Surfaced via {@link getQuarantineLog} for Haven's
   * audit view.
   *
   * Grouped by document because that is the unit a verdict is recomputed in: a
   * materialization pass re-evaluates every entry of one document and knows the
   * complete set of quarantined ones when it ends. Replacing that document's
   * group with the pass result is what makes recording idempotent — the log
   * would otherwise gain a duplicate of every record on every re-materialization
   * — and what lets it heal once trust is restored, since an entry that is
   * accepted this time is simply absent from the new group.
   */
  private quarantineLog: Map<string, QuarantineRecord[]> = new Map();
  /**
   * Last known "is access control active for this tenant?" verdict. Only used
   * as the fail-closed fallback when the directory cannot be consulted; the
   * live check itself is cheap because the directory skips its rebuild while
   * its changefeed `changeSeq` is unchanged.
   */
  private aclActiveLastKnown: boolean | null = null;
  /**
   * Per-document cache of the original creator's signing public key and the
   * trusted time of the `doc_create` entry. Used by the client write prechecks
   * to resolve `$author` (`isAuthor`) at grant level without re-scanning
   * metadata on every change/delete. Populated on create and lazily on first
   * lookup.
   */
  private creatorInfoCache = new Map<
    string,
    { signingKey: string; trustedTime: number }
  >();
  private chunkSizeBytes: number;

  // Admin-only mode: only entries signed by the admin key are loaded
  private _isAdminOnlyDb: boolean;
  private readonly timeTravelDate: number | null;
  /** Clock that decides whether an entry lies before {@link timeTravelDate}. */
  private readonly timeBasis: TimeBasis;
  /**
   * Time-travel instances opened for `asOf` queries, most recently used
   * last (see {@link openAsOfInstance}). Only instances this database
   * opened itself are closed on eviction.
   */
  private asOfInstances = new Map<string, { db: MindooDB; owned: boolean }>();

  // Internal changefeed index: ordered by (changeSeq, docId) for deterministic
  // iteration, O(1) lookup by docId and O(1) amortized updates (see
  // ChangefeedIndex). lastModified remains available for UX metadata but is
  // not the primary cursor key.
  private index = new ChangefeedIndex<DocumentIndexEntry>();
  private nextChangeSeq: number = 1;
  /**
   * Identity of this changefeed numbering. Cursors carry it (`feedEpoch`): a
   * cursor of another numbering (the index was rebuilt from the store, or
   * built without a checkpoint) cannot be compared by `changeSeq` and starts
   * from the beginning instead of silently skipping documents.
   */
  private changeFeedEpoch: string = generateRandomUuid();

  // Cache of loaded documents: Map<docId, InternalDoc>
  private docCache: Map<string, InternalDoc> = new Map();
  /** Document loads in progress; see {@link loadDocumentInternal}. */
  private documentLoadsInFlight = new Map<
    string,
    { generation: number; promise: Promise<InternalDoc | null> }
  >();
  private wrappedInternalDocs: WeakMap<MindooDoc, InternalDoc> = new WeakMap();
  private readonly maxCachedDocs: number;
  /** Tail of the serialized eviction passes (see evictCachedDocsIfNeeded). */
  private evictionQueue: Promise<void> = Promise.resolve();
  private readonly iteratePrefetchWindowDocs: number;
  private readonly cacheRestoreLimit: number;
  private readonly cacheRestoreBatchSize: number;
  private readonly reconcileRestoredIndexOnInit: boolean;
  /**
   * When `true`, startup leaves the in-memory L1 cache empty and lets
   * subsequent reads pull documents lazily from L2 via
   * {@link tryLoadFromL2}. See `DocumentCacheConfig.restoreToL2`.
   */
  private readonly restoreToL2: boolean;
  private readonly snapshotMinChanges: number;
  private readonly snapshotCooldownMs: number;
  /**
   * Per-document count of local writes since the last snapshot eligibility
   * check that scanned the store. Lets {@link maybeWriteSnapshotForDocument}
   * skip the per-doc metadata scan entirely while a document is still far
   * below {@link snapshotMinChanges}. Absent key = unknown (scan once).
   */
  private writesSinceSnapshotCheck = new Map<string, number>();

  /**
   * Full entry metadata per document, kept from the sync walk that already
   * read it, so the following materialization does not scan the store for
   * the same document again. On a network-backed store that scan is an HTTP
   * request per document — the dominant cost of a cold open.
   *
   * Only ever holds a document's *complete* history: the sync path fills it
   * from the unfiltered cold-sync batch or from an explicit per-doc scan,
   * both of which are complete by construction. A partial history here would
   * materialize a document from a truncated DAG.
   *
   * Invalidated by {@link updateIndex} (every path that writes entries for a
   * document goes through it) and consumed on first read, since the
   * materialized document then lives in L1/L2.
   */
  private scannedEntryMetadata = new Map<string, StoreEntryMetadata[]>();
  /** Retained entry count across {@link scannedEntryMetadata}. */
  private scannedEntryMetadataSize = 0;
  /**
   * One bulk metadata scan per pass over the changefeed
   * ({@link warmScannedEntryMetadataFromStore}); set before the scan runs so
   * a failed or oversized attempt is not repeated on every window. A pass
   * from the start re-arms it ({@link iterateChangesSince}): the first pass
   * consumes the retained metadata, and without a new scan every later pass
   * (a summary or full-text rebuild) would read the store once per document.
   */
  private scannedEntryMetadataWarmed = false;
  /**
   * The store held more entries than a warm-up may retain: passes do not
   * re-arm it, since stores only grow and each attempt would scan up to the
   * cap for nothing.
   */
  private scannedEntryMetadataOversized = false;

  /**
   * Entries fetched ahead for a batch of documents about to be materialized
   * (see {@link prefetchEntriesForDocuments}). Read through
   * {@link fetchEntries}, which falls back to the store for anything the
   * buffer does not hold — a partial buffer is always safe.
   *
   * Non-null only for the duration of one prefetch batch.
   */
  private materializationEntryBuffer: Map<string, StoreEntry> | null = null;

  // Track which entry IDs we've already processed
  private processedEntryIds: string[] = [];
  private processedEntryCursor: StoreScanCursor | null = null;

  /**
   * Persisted sync scan cursors (sync-v5, phase 1), keyed by
   * `"<sourceIdentity>-><targetIdentity>/<storeKind>"` (see
   * {@link syncScanCursorKey}). Each record remembers how far a previous
   * pull/push already scanned the source store, together with the epochs of
   * both stores at that time. On the next sync with the same pair the scan
   * resumes from the cursor — or is skipped entirely when the source head
   * shows nothing new. An epoch change on either side invalidates the record.
   *
   * Persisted in the metadata checkpoint when a cache store is configured;
   * otherwise this only accelerates repeat syncs within the same session.
   */
  private syncScanCursors: Map<
    string,
    { sourceEpoch: string; targetEpoch: string; cursor: StoreScanCursor }
  > = new Map();

  /**
   * In-memory LRU of per-document merged state used by the revision-grain
   * changefeed ({@link iterateRevisionsInternal}). Each entry holds a document's
   * fully-merged Automerge doc together with the exact set of replay entry ids
   * that merge covers, so an incremental feed advance can seed the next fold
   * from the cached state (applying only the newly-arrived suffix) instead of
   * re-decrypting and re-folding the document's whole history. Bounded by
   * {@link revisionFeedCacheLimit}; least-recently-used docs are evicted and
   * reconstructed from the best snapshot on the next touch.
   */
  private revisionFeedDocCache = new Map<string, RevisionFeedDocState>();
  private readonly revisionFeedCacheLimit = 256;
  /**
   * Revisions of documents whose fold suffix holds un-witnessed entries, keyed
   * by the exact fold (entry order, witness state and prefix). The feed
   * re-discovers such entries on every resume, since their trusted time is the
   * provisional `now`; while nothing about the document changed, only that
   * trusted time differs, so the revisions are re-emitted from here instead
   * of being loaded, verified, decrypted and folded again. Without it, every
   * pass re-folded every un-witnessed document: registering N users offline
   * cost O(N) per registration. An entry is replaced on any change and
   * dropped once the document has no un-witnessed entries left.
   *
   * Each revision holds its own document state, so the cache is bounded: a
   * document with a longer suffix, or one arriving when the cache is full, is
   * folded every pass as before.
   */
  private provisionalRevisionCache = new Map<
    string,
    { key: string; revisions: Array<Omit<ChangeRevisionResult, "trustedTime" | "cursor">> }
  >();
  private provisionalRevisionCacheSize = 0;
  private readonly provisionalRevisionCacheLimit = 4096;
  private readonly provisionalRevisionCacheDocLimit = 32;
  /**
   * Window size for batching encrypted-payload loads while folding a document's
   * revision suffix ({@link foldDocRevisions}): one {@link ContentAddressedStore.getEntries}
   * round trip per window instead of one per revision, while bounding peak
   * memory and response size on a snapshot-less cold-start re-fold.
   */
  private readonly revisionFoldLoadWindow = 256;

  // Index: automergeHash -> entryId for each document
  // Used for resolving Automerge dependency hashes to entry IDs
  private automergeHashToEntryId: Map<string, Map<string, string>> = new Map(); // Map<docId, Map<automergeHash, entryId>>
  /**
   * Documents whose automerge-hash lookup stays in memory when the cache keeps
   * document state as rows: the lookup is then not part of the checkpoint and
   * comes back per document from the store (ensureAutomergeDepsResolved).
   * Without a bound it held every document written or read (~350 bytes
   * each, 350 MB at 1M documents).
   */
  private static HASH_LOOKUP_DOC_LIMIT = 4096;
  /**
   * Entries of {@link locallyIndexedEntryIds} whose change is in the
   * materialized document (its hash was registered for it): what
   * isIndexedLocalEntry needs, kept apart from the bounded lookup.
   */
  private locallyAppliedEntryIds = new Set<string>();
  /**
   * Entries registered in the lookup since the last local write: a local
   * write may register its change before the entry is written (and the
   * lookup may drop the document in between). Cleared on every local write
   * and after sync runs.
   */
  private registeredSinceLocalWrite = new Set<string>();
  private logger: Logger;
  private performanceCallback?: PerformanceCallback;

  // Cache for imported public keys (CryptoKey objects) to avoid re-importing the same key
  // Map<publicKeyPEM, CryptoKey>
  private publicKeyCache: Map<string, CryptoKey> = new Map();

  /**
   * Author signing keys whose entries were skipped during materialization
   * because the key was not (yet) trusted by the tenant directory, mapped to
   * the ids of the affected documents.
   *
   * This is the record that makes skipped entries recoverable: when the
   * directory later learns about the author (a `grantaccess` document arrives
   * on sync), {@link reconcileAuthorTrust} purges and force-re-emits exactly
   * these documents so they re-materialize with the now-trusted entries and
   * every `iterateChangesSince` consumer (views, summary, full-text) catches
   * up. Persisted in the metadata checkpoint so the healing also works when
   * the directory is synced in a later session while this DB is closed.
   */
  private pendingUntrustedAuthors: Map<string, Set<string>> = new Map();
  /**
   * Set while restoring a metadata checkpoint that predates the
   * `pendingUntrustedAuthors` field. Triggers a one-time heal scan at open
   * ({@link reconcileAuthorTrustAtOpen}) that detects store entries missing
   * from the cached materialization and seeds the pending map from them.
   */
  private legacyCheckpointNeedsAuthorTrustScan = false;
  /**
   * Set while restoring a metadata checkpoint written before the author-trust
   * heal read the sealed key of a document sealed to its recipients. Such a
   * heal could skip the changeSeq bump in a cold session after purging the
   * summary and full-text entries, so the document stayed readable but missing
   * from the summary, every view and the full-text index. At open, every
   * document with its own sealed key series is re-emitted once
   * ({@link reemitSealedDocumentsOnce}).
   */
  private sealedTrustHealReemitPending = false;
  /**
   * Set while restoring a metadata checkpoint written when the first read of a
   * cached sealed document in a fresh session could drop its entry from the
   * summary and the full-text index (see {@link keyForCachedDocument}). Every
   * readable document of a sealed key series is then re-emitted once
   * ({@link reemitSealedDocumentsOnce}).
   */
  private sealedFirstReadReemitPending = false;
  /** The restored checkpoint took deletions from metadata alone (see {@link repairRefusedDeletionsOnce}). */
  private refusedDeletionRepairPending = false;
  /**
   * Set while restoring a metadata checkpoint written when access rules for
   * groups were judged with the current group members instead of those at the
   * trusted time of the entry. The cached documents may hold such verdicts;
   * the ones that can are judged again once, at open
   * ({@link rejudgeGroupVerdictsOnce}).
   */
  private groupVerdictRejudgePending = false;
  /**
   * Ids of documents that exist in the local store but cannot be read with
   * the current KeyBag, so they are absent from the index and from every
   * document listing.
   *
   * The index alone cannot answer "how much is hidden from me": a document
   * that was never readable on this device gets no index entry at all (see
   * {@link reconcileKeyVisibility}), and one that lost its key becomes an
   * `"inaccessible"` tombstone that listings filter out. This set is the
   * only place that remembers both cases, which is what
   * {@link getInaccessibleDocumentCount} reports so a UI can tell an empty
   * database apart from one whose keys have not arrived yet.
   *
   * Counts documents regardless of their deletion state - the question it
   * answers is "is it here and unreadable", which is knowable without the
   * key, unlike a reliable lifecycle state for a doc we cannot decrypt.
   *
   * Persisted in the metadata checkpoint: a warm start with an unchanged
   * KeyBag skips the visibility scan, so an in-memory-only tally would
   * silently reset to zero on every restart.
   */
  private readonly inaccessibleDocIds = new Set<string>();
  /**
   * Set while restoring a metadata checkpoint that predates
   * {@link inaccessibleDocIds}. Forces one visibility scan at open so the
   * tally starts out complete instead of counting only what happens to
   * arrive in this session.
   */
  private legacyCheckpointNeedsVisibilityTally = false;

  // Local cache support
  private cacheManager: CacheManager | null = null;
  private cachePrefix: string | null = null;
  /**
   * Lazily created document summary buffer backing ad-hoc queries and
   * summary-based views. `null` until {@link getSummaryStore} is first
   * called, so databases that never query pay no cost.
   */
  private summaryStore: DocumentSummaryStore | null = null;
  /**
   * Lazily created full-text index (opt-in via `fulltextSetup` or an
   * explicit config). `null` until {@link getFullTextIndex} is first
   * called or the setup document enables indexing.
   */
  private fulltextIndex: DocumentFullTextIndex | null = null;
  /** Filing stores (`filing(store)`) and their indexes, by store name. */
  private filingStores: Map<string, MindooFilingStore> = new Map();
  private filingIndexes: Set<FilingIndex> = new Set();
  /**
   * Attachment text extractors registered by the host environment (see
   * {@link registerAttachmentTextExtractor}). Consulted lazily by the
   * full-text index while documents with attachments are indexed.
   */
  private attachmentTextExtractors: AttachmentTextExtractor[] = [];

  // ---------------------------------------------------------------------------
  // Change notification state (see addChangeListener). `updateIndex` is the
  // common choke point of all mutation paths, so it only records pending
  // docIds; emission is coalesced per sync batch / event-loop turn.
  // ---------------------------------------------------------------------------
  /**
   * Single-flight for {@link syncStoreChanges}. `processedEntryCursor`
   * only advances once a run finishes, so overlapping callers would
   * otherwise walk the identical cursor sequence — on a remote store that
   * is one duplicated `scanEntriesSince` request per caller and page.
   */
  private syncStoreChangesInFlight: Promise<void> | null = null;
  /** Shared follow-up run for callers that arrive mid-sync. */
  private syncStoreChangesQueued: Promise<void> | null = null;
  /**
   * > 0 while this database hands a sealed document's wrap list to the tenant
   * ({@link ingestSealed}). Unwrapping may resolve the own User-Key, which
   * reads `directory` (grants, username hashes) and so calls
   * {@link syncStoreChanges} on it. When this database *is* `directory` (a
   * sealed admin document there, e.g. a mail gateway configuration sealed to
   * the gateway), that call would wait for the very run that is waiting for
   * it. Such nested calls return at once and read the index as it is.
   */
  private sealedIngestDepth = 0;

  private changeListeners: Set<DbChangeListener> = new Set();
  private pendingChangeNotifications: Map<string, DbChange> = new Map();
  private changeNotifyTimer: ReturnType<typeof setTimeout> | null = null;
  /** While > 0, timer-based emission is suppressed (e.g. during a sync batch). */
  private changeNotificationHolds: number = 0;
  /** Fire-and-forget work of this database; see {@link whenBackgroundIdle}. */
  private readonly backgroundTasks = new BackgroundTaskTracker();
  /** History index (docs/history-index.md), created on first use. */
  private historyIndex: HistoryIndex | null = null;
  /** Rows of the history index when the cache store has no HistoryTable. */
  private historyMemoryTable: MemoryHistoryTable | null = null;
  private historySetupProbed = false;
  private historyAutoUpdateRunning = false;
  private historyAutoUpdatePending = false;

  // ---------------------------------------------------------------------------
  // Summary auto-follow (see setSummaryAutoUpdateEnabled): keeps the summary
  // buffer current as changes arrive (local writes and sync batches), so the
  // first query after receiving thousands of documents doesn't stall on a
  // full catch-up run.
  // ---------------------------------------------------------------------------
  private summaryAutoUpdateEnabled: boolean = true;
  private summaryAutoUpdateRunning: boolean = false;
  private summaryAutoUpdatePending: boolean = false;
  /** Whether the setup document was already probed for auto-activation. */
  private summarySetupProbed: boolean = false;

  // ---------------------------------------------------------------------------
  // Full-text auto-follow: mirrors the summary auto-follow, but the index
  // is opt-in — auto-activation only happens when the setup document has
  // `fulltextSetup.enabled: true`.
  // ---------------------------------------------------------------------------
  private fulltextAutoUpdateEnabled: boolean = true;
  private fulltextAutoUpdateRunning: boolean = false;
  private fulltextAutoUpdatePending: boolean = false;
  /** Whether the setup document was already probed for FTS auto-activation. */
  private fulltextSetupProbed: boolean = false;
  private dirtyDocIds: Set<string> = new Set();
  /**
   * The dirty documents a running {@link flushToCache} took over, until it
   * has written them (see there). Documents changed meanwhile go into a new
   * {@link dirtyDocIds} for the next flush.
   */
  private flushingDocIds: Set<string> | null = null;
  /** Set by {@link flushToCache}: the following clearDirty keeps what got dirty during the flush. */
  private flushHandledDirty = false;
  /**
   * Per-document counter bumped by {@link updateIndex}, i.e. whenever new
   * entries of a document are indexed. A materialization compares it before
   * caching its result: if entries arrived while it was reading (a sync
   * ingested the next page while a changefeed consumer was materializing),
   * the result reflects an older entry set and must not land in L1 — the
   * index already points past it, so a cached copy would be served (and
   * flushed to L2 under the new changeSeq) as if it were current.
   */
  private docEntryGeneration: Map<string, number> = new Map();
  /**
   * Ids of entries this instance wrote itself (local writes) that the next
   * {@link syncStoreChanges} run has not consumed yet. Local writes update
   * the index directly but do not advance the processed-entry cursor, so
   * that run (at the latest on the next open) re-reads them as "new". For a
   * cached doc that is a no-op; for an uncached one the metadata-first path
   * used to force a changeSeq bump, re-emitting unchanged documents to every
   * changefeed consumer (summary, views, full-text) and invalidating their
   * L2 records. Entries listed here are known to be indexed already, so the
   * bump is only taken when the recomputed index state actually differs.
   * Persisted in the metadata checkpoint (the restart case).
   */
  private locallyIndexedEntryIds: Set<string> = new Set();
  private cacheMetaDirty: boolean = false;
  /**
   * Documents whose persisted state (index entry, L2 bookkeeping) changed
   * since the last flush. Only used when the cache store offers a
   * {@link DocStateTable}: the flush then writes just these rows instead of
   * the whole checkpoint.
   */
  private docStateDirty = new Set<string>();
  /** The next doc-state flush rewrites every row (index rebuilt or migrated). */
  private docStateReplaceAll = true;
  /** A `db-meta` checkpoint may still exist next to the doc-state rows. */
  private docStateLegacyMetaPresent = true;
  /** Mark of the doc-state metadata last read or written by this instance. */
  private docStateStamp: string | null = null;
  /**
   * How far every row of the doc-state table is known to reach, when another
   * object of this tenant wrote rows too (`undefined`: only this one did).
   * Its rows may lack entries this instance has processed, so the persisted
   * cursor stays there and the next open reads the entries after it again.
   */
  private docStateCursorLimit: StoreScanCursor | null | undefined = undefined;
  /**
   * Per-document fingerprint (`changeSeq:automergeHeads`) of the state last
   * written to the L2 cache by {@link flushDirtyDocToCache}. Lets the periodic
   * flush skip the expensive `Automerge.save` + L2 write for documents that
   * were marked dirty but whose persisted state is already current (e.g. docs
   * that were merely loaded and cached, not changed).
   */
  private lastFlushedDocState = new Map<string, string>();
  /**
   * Per-document `changeSeq` of the record known to be in the L2 cache.
   * Unlike {@link lastFlushedDocState} it is persisted in the metadata
   * checkpoint, so after a restart the background warmer can tell which
   * documents need work without reading every L2 record. A missing entry
   * means "unknown" (legacy checkpoint): the record header is read once.
   * Maintained only via {@link rememberL2Record} / {@link forgetL2Record}.
   */
  private l2RecordChangeSeqs = new Map<string, number>();

  /**
   * Whether {@link l2RecordChangeSeqs} lists every L2 record this instance
   * may use: true for a fresh cache and for checkpoints that say so
   * (`l2Tracked`), false for older checkpoints. When true, a document
   * without an entry has no usable L2 record and the read skips the L2
   * lookup instead of asking the cache store (one store round trip per
   * document on a cold start). Records another tab wrote meanwhile are
   * missed until the next restore; the document is then materialized from
   * the store, as on any L2 miss.
   */
  private l2RecordsTracked = true;

  /**
   * Per document, how many incremental L2 records follow its base record
   * (see {@link DOC_CACHE_HEADER_VERSION} v3). Persisted in the metadata
   * checkpoint; readers read exactly this many, so a delta written after the
   * last checkpoint (crash) is ignored. Missing entry: no deltas.
   */
  private l2DeltaCounts = new Map<string, number>();

  /** Writer state of the L2 record chain per document (not persisted). */
  private l2Chains = new Map<string, L2DeltaChain>();

  /** L2 records fetched in one batch for a prefetch window (consumed by tryLoadFromL2). */
  private l2Prefetched = new Map<string, Uint8Array | null>();

  /**
   * Tenant KeyBag fingerprint observed at the time the in-memory index
   * was last reconciled with the underlying store.
   *
   * Persisted alongside the cache checkpoint so warm starts can compare
   * the current fingerprint against the stored one and skip a full
   * metadata scan (and the associated REST round-trips against remote
   * stores) when the bag composition has not changed since the last
   * flush.
   *
   * Set to `null` when no reconciliation has been performed yet, or
   * when the tenant does not expose a fingerprint method.
   */
  private lastReconciledKeyBagFingerprint: string | null = null;

  // ---------------------------------------------------------------------------
  // Background L2 warmer state (single-flight + cancellation).
  // ---------------------------------------------------------------------------
  private readonly warmerBatchSize: number;
  private readonly warmerScheduler: WarmerScheduler;
  /**
   * Resolves when the currently-running warmer pass finishes. `null`
   * when no warmer is running. Re-used to enforce single-flight: a
   * second `startBackgroundWarmer()` call returns the same promise.
   */
  private warmerPromise: Promise<void> | null = null;
  /**
   * AbortController for the in-flight warmer. `null` when no warmer is
   * running. {@link stopBackgroundWarmer} aborts via this controller.
   */
  private warmerAbort: AbortController | null = null;
  /**
   * Snapshot of the most recent warmer pass's progress. Updated
   * in-place by {@link runBackgroundWarmer} so {@link getBackgroundWarmerProgress}
   * can return the current state without additional bookkeeping. Set
   * back to a fresh `{ processed: 0, total, phase: "warming" }` at the
   * start of each new pass; the final value (`"done"` or
   * `"cancelled"`) lingers between passes so a UI that mounts after
   * the warmer settled can still display its outcome.
   */
  private warmerProgress: BackgroundWarmerProgress | null = null;
  /** `username_hash` per userdirectory document, filled from creates. */
  private userdirectoryHashByDocId = new Map<string, string>();
  /** Grant `username_hash` for a signing public key at "now". */
  private signerUsernameHashByKey = new Map<string, string>();
  /** Owning person per personal userdirectory document (its create signer). */
  private personalDocCreatorHashByDocId = new Map<string, string>();

  constructor(
    tenant: BaseMindooTenant,
    store: ContentAddressedStore,
    attachmentStore: ContentAddressedStore,
    attachmentConfig?: AttachmentConfig,
    documentCacheConfig?: DocumentCacheConfig,
    snapshotConfig?: SnapshotConfig,
    adminOnlyDb: boolean = false,
    logger?: Logger,
    performanceCallback?: PerformanceCallback,
    timeTravelDate: number | null = null,
    timeBasis: TimeBasis = "author",
  ) {
    validateDatabaseId(store.getId(), "dbId");
    validateDatabaseId(attachmentStore.getId(), "dbId");
    if (store.getId() !== attachmentStore.getId()) {
      throw new Error(
        `[BaseMindooDB] Expected document and attachment stores to share dbId but received ${store.getId()} and ${attachmentStore.getId()}`,
      );
    }
    if (store.getStoreKind() !== StoreKind.docs) {
      throw new Error(
        `[BaseMindooDB] Expected primary store kind ${StoreKind.docs} but received ${store.getStoreKind()}`,
      );
    }
    if (attachmentStore.getStoreKind() !== StoreKind.attachments) {
      throw new Error(
        `[BaseMindooDB] Expected attachment store kind ${StoreKind.attachments} but received ${attachmentStore.getStoreKind()}`,
      );
    }
    // Sealed key series are named after a document id, which is unique per
    // database only: keep this database's series apart in the session cache.
    this.ownerTenant = tenant;
    this.tenant = withScopedSealedKeys(tenant, store.getId());
    this.store = store;
    this.attachmentStore = attachmentStore;
    this.chunkSizeBytes =
      attachmentConfig?.chunkSizeBytes ?? DEFAULT_CHUNK_SIZE_BYTES;
    this._isAdminOnlyDb = adminOnlyDb;
    this.timeTravelDate = timeTravelDate;
    this.timeBasis = timeBasis;
    // Register the store-level admin-key resolver (§6.13) before anything loads,
    // so admin checks reached from this directory's own load path never have to
    // open the directory again.
    if (adminOnlyDb && store.getId() === DIRECTORY_DB_ID) {
      tenant.getDirectoryAdminResolver(store);
    }
    this.maxCachedDocs = Math.max(
      1,
      Math.floor(documentCacheConfig?.maxEntries ?? DEFAULT_MAX_CACHED_DOCS),
    );
    const requestedPrefetchWindowDocs = Math.max(
      0,
      Math.floor(
        documentCacheConfig?.iteratePrefetchWindowDocs ??
          DEFAULT_ITERATE_PREFETCH_WINDOW_DOCS,
      ),
    );
    // A window refills with up to half a window of runway left, so it can
    // reach 1.5x its size ahead of the cursor. Keep that under the L1 cache,
    // or the prefetch evicts the documents it just materialized and iteration
    // fetches them a second time.
    this.iteratePrefetchWindowDocs =
      requestedPrefetchWindowDocs > 0
        ? Math.max(
            1,
            Math.min(
              requestedPrefetchWindowDocs,
              Math.floor(this.maxCachedDocs / 2),
            ),
          )
        : 0;
    this.cacheRestoreLimit = Math.max(
      1,
      Math.floor(documentCacheConfig?.restoreLimit ?? this.maxCachedDocs),
    );
    this.cacheRestoreBatchSize = Math.max(
      1,
      Math.floor(
        documentCacheConfig?.restoreBatchSize ?? DEFAULT_RESTORE_BATCH_SIZE,
      ),
    );
    this.reconcileRestoredIndexOnInit =
      documentCacheConfig?.reconcileRestoredIndexOnInit ?? false;
    this.restoreToL2 = documentCacheConfig?.restoreToL2 ?? false;
    this.warmerBatchSize = Math.max(
      1,
      Math.floor(
        documentCacheConfig?.warmer?.batchSize ?? DEFAULT_WARMER_BATCH_SIZE,
      ),
    );
    this.warmerScheduler =
      documentCacheConfig?.warmer?.scheduler ?? DEFAULT_WARMER_SCHEDULER;
    this.snapshotMinChanges = Math.max(
      1,
      Math.floor(snapshotConfig?.minChanges ?? DEFAULT_SNAPSHOT_MIN_CHANGES),
    );
    this.snapshotCooldownMs = Math.max(
      0,
      Math.floor(snapshotConfig?.cooldownMs ?? DEFAULT_SNAPSHOT_COOLDOWN_MS),
    );
    // Create logger if not provided (for backward compatibility)
    this.logger =
      logger || new MindooLogger(getDefaultLogLevel(), "BaseMindooDB", true);
    this.performanceCallback = performanceCallback;

    // Summary auto-follow: piggybacks on the coalesced change events (one
    // per sync batch / event-loop turn). Costs a docId check per event for
    // databases that never use summaries.
    this.addChangeListener((event) => {
      this.handleChangesForSummaryAutoUpdate(event.changes);
    });

    // Full-text auto-follow: same coalesced events, opt-in activation.
    this.addChangeListener((event) => {
      this.handleChangesForFulltextAutoUpdate(event.changes);
    });

    // History index auto-follow: opt-in via historySetup.
    this.addChangeListener((event) => {
      this.handleChangesForHistoryAutoUpdate(event.changes);
    });
  }

  /**
   * Whether debug logging is enabled. Used to guard hot-path debug statements
   * whose message interpolation is itself expensive (e.g.
   * `JSON.stringify(Automerge.getHeads(...))` — a WASM call plus stringify per
   * document), so bulk operations don't pay for logging that is discarded.
   */
  private isDebugEnabled(): boolean {
    return this.logger.isLevelEnabled(LogLevel.DEBUG);
  }

  /**
   * Get the admin public key from the tenant.
   * Only used when adminOnlyDb is true.
   */
  private getAdminPublicKey(): string {
    return this.tenant.getAdministrationPublicKey();
  }

  /**
   * Database id used by the builtin-write registry. Admin-only databases that
   * are not `userdirectory` are treated like `directory` (admin-only writes).
   */
  private effectiveBuiltinDbId(): string {
    const dbId = this.store.getId();
    if (this._isAdminOnlyDb && dbId !== USER_DIRECTORY_DB_ID) {
      return DIRECTORY_DB_ID;
    }
    return dbId;
  }

  private usernameHashFromRecord(payload: unknown): string | null {
    if (!payload || typeof payload !== "object") return null;
    const value = this.readAutomergeScalar(
      (payload as Record<string, unknown>).username_hash,
    );
    return typeof value === "string" && value.length > 0 ? value : null;
  }

  private usernameHashFromInternalDoc(internalDoc: InternalDoc): string | null {
    return this.usernameHashFromRecord(
      this.convertAutomergeToJS(internalDoc.doc) as unknown as Record<
        string,
        unknown
      >,
    );
  }

  private async resolveSignerUsernameHash(
    signerKey: string,
  ): Promise<string | null> {
    try {
      const directory = await this.tenant.openDirectory();
      if (typeof directory.resolveUsernameHashForSigningKey !== "function") {
        return null;
      }
      return directory.resolveUsernameHashForSigningKey(
        signerKey,
        Number.MAX_SAFE_INTEGER,
      );
    } catch {
      return null;
    }
  }

  /** Like {@link resolveSignerUsernameHash}, also for a device its person has lost since. */
  private async resolveCreatorUsernameHash(creatorKey: string): Promise<string | null> {
    try {
      const directory = await this.tenant.openDirectory();
      if (typeof directory.resolveCreatorUsernameHash !== "function") {
        return this.resolveSignerUsernameHash(creatorKey);
      }
      return await directory.resolveCreatorUsernameHash(creatorKey, Number.MAX_SAFE_INTEGER);
    } catch {
      return null;
    }
  }

  private async resolveSignerPublicKey(
    signingKeyPair?: SigningKeyPair,
  ): Promise<string> {
    if (signingKeyPair) return signingKeyPair.publicKey;
    return (await this.tenant.getCurrentUserId()).userSigningPublicKey;
  }

  /**
   * Hard-wired write gate for `directory` / `userdirectory` (and other
   * admin-only databases). Independent of the ACL master switch.
   */
  private async assertBuiltinWriteAllowed(
    op: BuiltinWriteOp,
    signerPublicKey: string,
    documentUsernameHash?: string | null,
    docId?: string,
  ): Promise<void> {
    const dbId = this.effectiveBuiltinDbId();
    if (!hasBuiltinWriteInvariant(dbId) && !this._isAdminOnlyDb) {
      return;
    }
    let signerUsernameHash: string | null = null;
    let creatorUsernameHash: string | null = null;
    if (dbId === USER_DIRECTORY_DB_ID) {
      signerUsernameHash =
        await this.resolveSignerUsernameHash(signerPublicKey);
      if (signerUsernameHash) this.signerUsernameHashByKey.set(signerPublicKey, signerUsernameHash);
      if (isPersonalUserdirectoryDocId(docId)) {
        creatorUsernameHash =
          op === "doc_create"
            ? signerUsernameHash
            : await this.ensurePersonalDocCreatorHash(docId!);
      }
    }
    // A delegated admin (§6.13) writes here and pushes later: its own entries
    // count on this device until a witness stamps them.
    const signerIsAdmin =
      this.isAdminKey(signerPublicKey) ||
      (await this.tenant.isAdminSigningKeyAt(signerPublicKey, semanticNow()));
    if (signerIsAdmin && !this.isAdminKey(signerPublicKey)) {
      this.tenant.noteLocalSigningKey(signerPublicKey);
    }
    const signerIsJoinRequestServer =
      dbId === JOIN_REQUESTS_DB_ID
        ? await (this.tenant as BaseMindooTenant).isJoinRequestServerKey(signerPublicKey)
        : false;
    const decision = evaluateBuiltinWrite({
      dbId,
      op,
      signerKey: signerPublicKey,
      adminPublicKey: this.getAdminPublicKey(),
      signerIsAdmin,
      documentUsernameHash,
      signerUsernameHash,
      docId,
      creatorUsernameHash,
      signerIsJoinRequestServer,
    });
    if (!decision.allowed) {
      throw new Error(decision.reason);
    }
  }

  /**
   * Load-path counterpart: drop entries that the builtin invariant forbids.
   * Username-hash matching for userdirectory creates is enforced on write and
   * on the server. Admin-signed changes load only when the signer is also the
   * person named by the document (the tenant founder wrapping their own key).
   */
  private async shouldSkipLoadedEntryForBuiltin(entry: BuiltinIngestEntry): Promise<boolean> {
    const dbId = this.effectiveBuiltinDbId();
    const entryType = entry.entryType ?? "doc_change";
    let documentUsernameHash: string | null = null;
    let signerUsernameHash: string | null = null;
    let creatorUsernameHash: string | null = null;
    if (
      dbId === USER_DIRECTORY_DB_ID &&
      isPersonalUserdirectoryDocId(entry.docId)
    ) {
      if (entryType !== "doc_create") {
        creatorUsernameHash = await this.ensurePersonalDocCreatorHash(
          entry.docId!,
        );
        signerUsernameHash = await this.ensureSignerUsernameHash(
          entry.createdByPublicKey,
        );
      }
    } else if (
      dbId === USER_DIRECTORY_DB_ID &&
      (entryType === "doc_change" || entryType === "doc_snapshot") &&
      entry.docId
    ) {
      documentUsernameHash = await this.ensureUserdirectoryDocHash(entry.docId);
      signerUsernameHash = await this.ensureSignerUsernameHash(
        entry.createdByPublicKey,
      );
    }
    // Delegated admins (§6.13). In `userdirectory` the admin flag only keeps
    // lifecycle entries alive on this lenient path (the server enforced the
    // write), so the store lookup is skipped for everything else.
    const signerIsAdmin =
      dbId === DIRECTORY_DB_ID ||
      dbId === JOIN_REQUESTS_DB_ID ||
      (dbId === USER_DIRECTORY_DB_ID && (entryType === "doc_delete" || entryType === "doc_undelete"))
        ? await this.builtinSignerIsAdmin(entry, { allowLocalUnwitnessed: true })
        : false;
    const signerIsJoinRequestServer =
      dbId === JOIN_REQUESTS_DB_ID && !signerIsAdmin
        ? await (this.tenant as BaseMindooTenant).isJoinRequestServerKey(entry.createdByPublicKey)
        : false;
    return shouldSkipLoadedEntry({
      signerIsJoinRequestServer,
      dbId,
      entryType,
      signerKey: entry.createdByPublicKey,
      adminPublicKey: this.getAdminPublicKey(),
      signerIsAdmin,
      documentUsernameHash,
      signerUsernameHash,
      docId: entry.docId,
      creatorUsernameHash,
    });
  }

  /**
   * Would the builtin `directory` / `userdirectory` invariant forbid this
   * entry? For callers that accept entries from somewhere other than a server
   * — a peer sync — and therefore have to apply the admin/owner rules
   * themselves.
   *
   * This is the server's write rule ({@link evaluateBuiltinWrite}), not the
   * lenient load-path filter. The load path may fail open because whatever it
   * reads already passed a server; an entry arriving from a peer has passed
   * nothing, so an owner hash that cannot be resolved is a refusal here, as it
   * is on the server. Everything this admits also passes the load path, so an
   * admitted entry still materializes.
   *
   * `batch` is the rest of the delivery: a new document arrives as its
   * `doc_create` plus later changes in one batch, and the create is what names
   * the owner. Pass entries with their payload (`encryptedData`) where you have
   * it; a `doc_create` of a userkey document is decrypted to read
   * `username_hash`.
   *
   * Returns false for databases without a builtin invariant, so callers can
   * ask unconditionally.
   */
  async violatesBuiltinWriteInvariant(
    entry: BuiltinIngestEntry,
    batch: readonly BuiltinIngestEntry[] = [],
  ): Promise<boolean> {
    return (await this.builtinIngestDenial(entry, batch)) !== null;
  }

  /** Reason the builtin invariant refuses `entry` from a peer, or null. */
  private async builtinIngestDenial(
    entry: BuiltinIngestEntry,
    batch: readonly BuiltinIngestEntry[],
  ): Promise<string | null> {
    const dbId = this.effectiveBuiltinDbId();
    if (!hasBuiltinWriteInvariant(dbId)) {
      return null;
    }
    const entryType = entry.entryType ?? "doc_change";
    const op = entryTypeToBuiltinOp(entryType);
    if (!op) {
      // Not a document lifecycle entry (attachment chunks and the like). The
      // admin-only rule still holds for `directory`; `userdirectory` has no
      // rule for them, exactly as on the server.
      if (
        dbId === DIRECTORY_DB_ID &&
        !(await this.builtinSignerIsAdmin(entry, { allowLocalUnwitnessed: false }))
      ) {
        return "Admin-only database: only the admin key can modify data";
      }
      return null;
    }
    let documentUsernameHash: string | null = null;
    let signerUsernameHash: string | null = null;
    let creatorUsernameHash: string | null = null;
    if (dbId === USER_DIRECTORY_DB_ID) {
      // Fresh, not the load-path cache: that one remembers a miss for a key
      // that has since been granted.
      signerUsernameHash = await this.resolveSignerUsernameHash(entry.createdByPublicKey);
      const createInBatch =
        entryType === "doc_create"
          ? entry
          : batch.find(
              (candidate) =>
                candidate.entryType === "doc_create" && candidate.docId === entry.docId,
            );
      if (isPersonalUserdirectoryDocId(entry.docId)) {
        if (op === "doc_create") {
          creatorUsernameHash = signerUsernameHash;
        } else if (createInBatch) {
          creatorUsernameHash = await this.resolveCreatorUsernameHash(
            createInBatch.createdByPublicKey,
          );
        } else if (entry.docId) {
          creatorUsernameHash = await this.ensurePersonalDocCreatorHash(entry.docId);
        }
      } else if (createInBatch?.encryptedData) {
        documentUsernameHash = await this.usernameHashFromCreateEntry(createInBatch);
      } else if (entry.docId && op !== "doc_create") {
        documentUsernameHash = await this.ensureUserdirectoryDocHash(entry.docId);
      }
    }
    const decision = evaluateBuiltinWrite({
      dbId,
      op,
      signerKey: entry.createdByPublicKey,
      adminPublicKey: this.getAdminPublicKey(),
      signerIsAdmin: await this.builtinSignerIsAdmin(entry, { allowLocalUnwitnessed: false }),
      documentUsernameHash,
      signerUsernameHash,
      docId: entry.docId,
      creatorUsernameHash,
      signerIsJoinRequestServer:
        dbId === JOIN_REQUESTS_DB_ID
          ? await (this.tenant as BaseMindooTenant).isJoinRequestServerKey(entry.createdByPublicKey)
          : false,
    });
    return decision.allowed ? null : decision.reason;
  }

  private isAdminKey(publicKey: string): boolean {
    return signingKeysEqual(publicKey, this.getAdminPublicKey());
  }

  /**
   * Whether the signer of a builtin `directory` / `userdirectory` entry counts as
   * a tenant admin (docs/accesscontrol.md §6.13). The root always does. A
   * delegated admin key does when it was an admin at the entry's witness time,
   * which needs a valid receipt of a trusted witness — or, for an entry this
   * process wrote and has not pushed yet, when it is an admin now. Peer
   * deliveries (`allowLocalUnwitnessed: false`) never get the local exception.
   */
  private async builtinSignerIsAdmin(
    entry: BuiltinIngestEntry | StoreEntryMetadata,
    options: { allowLocalUnwitnessed: boolean },
  ): Promise<boolean> {
    if (this.isAdminKey(entry.createdByPublicKey)) return true;
    const resolver = this.tenant.getDirectoryAdminResolver(
      this.effectiveBuiltinDbId() === DIRECTORY_DB_ID
        ? this.store
        : ((await this.tenant.openDB(DIRECTORY_DB_ID, { adminOnlyDb: true })) as BaseMindooDB).getStore(),
    );
    const decision = await resolver.judgeEntry(
      {
        id: (entry as StoreEntryMetadata).id ?? "",
        docId: entry.docId ?? "",
        entryType: (entry.entryType ?? "doc_change") as StoreEntryMetadata["entryType"],
        contentHash: (entry as StoreEntryMetadata).contentHash ?? "",
        decryptionKeyId: (entry as StoreEntryMetadata).decryptionKeyId ?? "",
        createdAt: (entry as StoreEntryMetadata).createdAt ?? 0,
        createdByPublicKey: entry.createdByPublicKey,
        receivedAt: entry.receivedAt,
        receivedByPublicKey: entry.receivedByPublicKey,
        receivedDateSignature: entry.receivedDateSignature,
        receiptScheme: entry.receiptScheme as StoreEntryMetadata["receiptScheme"],
      },
      { dbid: this.store.getId(), allowLocalUnwitnessed: options.allowLocalUnwitnessed },
    );
    if (!decision.allowed && this.isDebugEnabled()) {
      this.logger.debug(`Builtin admin check refused ${entry.docId ?? ""}: ${decision.reason}`);
    }
    return decision.allowed;
  }

  /** `username_hash` out of a userkey document's `doc_create` payload. */
  private async usernameHashFromCreateEntry(entry: BuiltinIngestEntry): Promise<string | null> {
    if (!entry.encryptedData || !entry.decryptionKeyId) {
      return null;
    }
    try {
      const decrypted = await this.tenant.decryptPayload(
        entry.encryptedData,
        entry.decryptionKeyId,
      );
      return usernameHashFromCreateChangeBytes(decrypted);
    } catch {
      return null;
    }
  }

  private async ensureSignerUsernameHash(
    signerKey: string,
  ): Promise<string | null> {
    const cached = this.signerUsernameHashByKey.get(signerKey);
    if (cached) return cached;
    const hash = await this.resolveSignerUsernameHash(signerKey);
    // Only a resolved person is remembered. A miss is often a device whose
    // certificate has not arrived yet (docs/userkeys.md §9.6); remembering it
    // would later refuse that person's own writes, such as withdrawing a
    // certificate the device issued.
    if (hash) this.signerUsernameHashByKey.set(signerKey, hash);
    return hash;
  }

  /**
   * Owner of a personal `userdirectory` document: the person who signed its
   * `doc_create`, resolved through grants rather than the payload. A sealed
   * document is opaque to everyone but its owner, so the payload is not an
   * option — and grants map every device of a person to one hash, which is
   * exactly the granularity ownership needs.
   */
  private async ensurePersonalDocCreatorHash(
    docId: string,
  ): Promise<string | null> {
    const cached = this.personalDocCreatorHashByDocId.get(docId);
    if (cached !== undefined) return cached;
    let hash: string | null = null;
    try {
      const metas = await this.scanAllMetadata(this.store, { docId });
      const create = metas.find((meta) => meta.entryType === "doc_create");
      if (create) {
        hash = await this.resolveCreatorUsernameHash(create.createdByPublicKey);
      }
    } catch {
      hash = null;
    }
    // Only a resolved owner is worth caching: a miss usually means the create
    // entry has not arrived yet, and the next write must ask again.
    if (hash) this.personalDocCreatorHashByDocId.set(docId, hash);
    return hash;
  }

  private async ensureUserdirectoryDocHash(
    docId: string,
  ): Promise<string | null> {
    const cached = this.userdirectoryHashByDocId.get(docId);
    if (cached) return cached;
    try {
      const metas = await this.scanAllMetadata(this.store, { docId });
      const create = metas.find((meta) => meta.entryType === "doc_create");
      if (!create) return null;
      const [entry] = await this.store.getEntries([create.id]);
      if (!entry) return null;
      const decrypted = await this.tenant.decryptPayload(
        entry.encryptedData,
        entry.decryptionKeyId,
      );
      const hash = usernameHashFromCreateChangeBytes(decrypted);
      if (hash) this.userdirectoryHashByDocId.set(docId, hash);
      return hash;
    } catch {
      return null;
    }
  }

  isAdminOnlyDb(): boolean {
    return this._isAdminOnlyDb;
  }

  isTimeTravelMode(): boolean {
    return this.timeTravelDate !== null;
  }

  /** The draft this instance belongs to (docs/drafts.md), or `null`. */
  private draft: DraftDatabaseContext | null = null;

  /**
   * Make this instance a draft's (before initialize). Its store is a
   * LayeredContentAddressedStore over the live database's.
   * @internal Used by MindooTenant.startDraft / MindooDraft.openDB.
   */
  setDraftContext(context: DraftDatabaseContext): void {
    this.draft = context;
    // Full-text search over a draft comes with the overlay index (docs/drafts.md).
    this.fulltextAutoUpdateEnabled = false;
  }

  /** @internal */
  getDraftContext(): DraftDatabaseContext | null {
    return this.draft;
  }

  getDraftId(): string | null {
    return this.draft?.draftId ?? null;
  }

  /** Throws when this instance belongs to a draft: `operation` would reach beyond it. */
  private assertNotDraft(operation: string): void {
    if (this.draft) {
      throw new DraftNotAllowedError(operation);
    }
  }

  /** A draft copies only into databases of the same draft (else its documents would leave it). */
  private assertDraftCopyTarget(target: MindooDB, operation: string): void {
    if (this.draft && target.getDraftId?.() !== this.draft.draftId) {
      throw new DraftNotAllowedError(`${operation} into a database outside the draft`);
    }
  }

  /** The setup document configures indexes on every replica: drafts do not change it. */
  private assertDraftMayWrite(docId: string | undefined): void {
    if (this.draft && docId === DB_SETUP_DOC_ID) {
      throw new DraftNotAllowedError("Changing the setup document (dbsetup)");
    }
  }

  isReadOnly(): boolean {
    return this.isTimeTravelMode();
  }

  getTimeTravelDate(): number | null {
    return this.timeTravelDate;
  }

  getTimeBasis(): TimeBasis {
    return this.timeBasis;
  }

  private assertWritable(operation: string): void {
    if (this.isReadOnly()) {
      throw new Error(
        `${operation} is not allowed because database "${this.store.getId()}" is opened in time travel read-only mode.`,
      );
    }
  }

  private metadataVisibleAtTimeTravelDate(
    metadata: StoreEntryMetadata,
  ): boolean {
    if (this.timeTravelDate == null) {
      return true;
    }
    if (this.timeBasis === "trusted") {
      // Witness time; an un-witnessed versioned entry counts as "now", so it
      // never falls before a cutoff in the past (storeEntryTime.ts).
      return entryTrustedTime(metadata, semanticNow()) < this.timeTravelDate;
    }
    return metadata.createdAt < this.timeTravelDate;
  }

  /**
   * The entries of a scan page that lie before the cutoff. Scans with the
   * author clock are already bounded by the store (creationDateUntil); the
   * trusted clock is checked here.
   */
  private filterTimeTravelPage(
    metadata: StoreEntryMetadata[],
  ): StoreEntryMetadata[] {
    return this.timeTravelDate == null || this.timeBasis !== "trusted"
      ? metadata
      : metadata.filter((entry) => this.metadataVisibleAtTimeTravelDate(entry));
  }

  private applyTimeTravelFilter(
    metadata: StoreEntryMetadata[],
  ): StoreEntryMetadata[] {
    return this.timeTravelDate == null
      ? metadata
      : metadata.filter((entry) => this.metadataVisibleAtTimeTravelDate(entry));
  }

  private mergeTimeTravelScanFilters(
    filters?: StoreScanFilters,
  ): StoreScanFilters | undefined {
    if (this.timeTravelDate == null || this.timeBasis === "trusted") {
      // The store filters on createdAt only. With the trusted clock an entry
      // can lie before the cutoff although its createdAt does not (a device
      // clock running ahead), so the scan stays open and the pages are
      // filtered in memory (filterTimeTravelPage).
      return filters;
    }
    const existingUntil = filters?.creationDateUntil ?? null;
    const creationDateUntil =
      existingUntil == null
        ? this.timeTravelDate
        : Math.min(existingUntil, this.timeTravelDate);
    return {
      ...filters,
      creationDateUntil,
    };
  }

  // ---------------------------------------------------------------------------
  // Local cache support (ICacheable)
  // ---------------------------------------------------------------------------

  /**
   * Compute the cache prefix for this database. Time-travel instances get a
   * cutoff-scoped prefix (`.../tt/<timeTravelDate>`) so their persisted
   * state (doc cache, metadata checkpoint, summary buckets) is isolated per
   * cutoff and can never collide with — or leak into — the live cache.
   */
  private computeCachePrefix(): string {
    const cacheIdentity = this.store.getCacheIdentity?.() ?? this.store.getId();
    const base = `${this.tenant.getId()}/${cacheIdentity}`;
    return this.timeTravelDate == null
      ? base
      : `${base}/tt/${this.timeTravelDate}`;
  }

  /**
   * Attach a CacheManager so this DB participates in periodic cache flushing.
   */
  setCacheManager(cacheManager: CacheManager): void {
    this.cacheManager = cacheManager;
    this.cachePrefix = this.computeCachePrefix();
    cacheManager.register(this as unknown as ICacheable);
    // A summary store created before the cache manager was attached picks
    // up persistence now.
    this.summaryStore?.attachCache(
      cacheManager,
      `${this.getCachePrefix()}/summary`,
      { useTable: this.summaryTableAllowed() },
    );
    this.fulltextIndex?.attachCache(
      cacheManager,
      `${this.getCachePrefix()}/fulltext`,
      { useTable: this.fulltextTableAllowed() },
    );
    for (const index of this.filingIndexes) {
      this.attachFilingIndexCache(index);
    }
  }

  private attachFilingIndexCache(index: FilingIndex): void {
    if (!this.cacheManager) {
      return;
    }
    // The store name is hashed into the index's id prefix; reuse it so the
    // cache key does not reveal store names either.
    index.attachCache(this.cacheManager, `${this.getCachePrefix()}/filing/${index.getCachePrefix()}`);
  }

  /**
   * The filing store `store` of this database: folders plus the documents
   * filed into them through small sidecar documents (see docs/folders.md).
   * Filing never changes the filed document — it only needs write access
   * to this database, read access to the target suffices — and can file
   * documents of other databases and tenants. Returns the same instance
   * for the same store name.
   */
  filing(store: string, options?: FilingStoreOptions): MindooFilingStore {
    let filingStore = this.filingStores.get(store);
    if (!filingStore) {
      filingStore = new MindooFilingStore(this as unknown as MindooDB, store, options, (index) => {
        this.filingIndexes.add(index);
        this.attachFilingIndexCache(index);
      });
      this.filingStores.set(store, filingStore);
    } else if (
      options?.decryptionKeyId !== undefined &&
      options.decryptionKeyId !== filingStore.getDecryptionKeyId()
    ) {
      throw new Error(
        `Filing store "${store}" is already open with key "${filingStore.getDecryptionKeyId()}".`,
      );
    }
    return filingStore;
  }

  /**
   * Detach this DB (and its summary, full-text and filing cacheables) from
   * the CacheManager, flushing their pending state first, so a later open of
   * the same database restores it. Used by `MindooTenant.closeDB`.
   *
   * @internal
   */
  async detachCacheManager(): Promise<void> {
    const cacheManager = this.cacheManager;
    if (!cacheManager) {
      return;
    }
    const summaryCacheable = this.summaryCacheable();
    const cacheables: ICacheable[] = [
      this as unknown as ICacheable,
      ...(summaryCacheable ? [summaryCacheable] : []),
      ...(this.fulltextCacheable() ? [this.fulltextCacheable()!] : []),
      ...this.filingIndexes,
    ];
    for (const cacheable of cacheables) {
      await cacheManager.deregister(cacheable);
    }
    this.cacheManager = null;
  }

  /**
   * Detach this DB (and its summary/full-text cacheables) from the
   * CacheManager WITHOUT flushing pending state. Used by the tenant's
   * time-travel cache purge: the persisted records are about to be
   * deleted, so a deregister-triggered flush would only resurrect them.
   */
  detachCacheManagerForPurge(): void {
    const cacheManager = this.cacheManager;
    if (!cacheManager) {
      return;
    }
    // Drop dirty markers first so CacheManager.deregister() skips its
    // flush-before-remove step.
    this.dirtyDocIds.clear();
    this.cacheMetaDirty = false;
    this.summaryStore?.discardDirtyState();
    this.fulltextIndex?.discardDirtyState();
    for (const index of this.filingIndexes) {
      index.discardDirtyState();
      void cacheManager.deregister(index);
    }
    void cacheManager.deregister(this as unknown as ICacheable);
    const summaryCacheable = this.summaryCacheable();
    if (summaryCacheable) {
      void cacheManager.deregister(summaryCacheable);
    }
    const fulltextCacheable = this.fulltextCacheable();
    if (fulltextCacheable) {
      void cacheManager.deregister(fulltextCacheable);
    }
    this.cacheManager = null;
  }

  /**
   * Whether the summary keeps its rows in the cache store's SummaryTable.
   * A time-travel snapshot does when it persists its caches (a cache
   * manager is attached): its rows are keyed by its cutoff-scoped prefix,
   * which the tenant lists and purges with the snapshot's other caches.
   */
  private summaryTableAllowed(): boolean {
    return !this.isTimeTravelMode() || this.cacheManager !== null;
  }

  /**
   * Time-travel snapshots keep the full-text index as records: the tenant
   * lists and purges their caches by record type.
   */
  private fulltextTableAllowed(): boolean {
    return !this.isTimeTravelMode();
  }

  /**
   * Get (lazily creating) the document summary buffer for this database.
   *
   * The summary is a changefeed-maintained map of queryable field values
   * per document — the substrate for `query()`/`queryView()` (see
   * docs/adhoc-queries.md). Passing a `config` on a later call replaces the
   * configuration; if it differs from the active one, a resumable backfill
   * re-extracts all documents on the next `update()` (documents are never
   * rewritten).
   */
  getSummaryStore(config?: SummaryConfig): DocumentSummaryStore {
    if (!this.summaryStore) {
      this.summaryStore = this.draft
        ? (this.createDraftSummaryStore(config) as unknown as DocumentSummaryStore)
        : new DocumentSummaryStore(this as unknown as MindooDB, config);
      if (this.cacheManager) {
        this.summaryStore.attachCache(
          this.cacheManager,
          `${this.getCachePrefix()}/summary`,
          { useTable: this.summaryTableAllowed() },
        );
      }
    } else if (config !== undefined) {
      this.summaryStore.setConfig(config);
    }
    return this.summaryStore;
  }

  /**
   * A draft's summary: the live database's for the documents the draft did
   * not change, its own (persisted under this instance's cache prefix) for
   * those it changed (see DraftSummaryStore).
   */
  private createDraftSummaryStore(config?: SummaryConfig): DraftSummaryStore {
    const draft = this.draft!;
    const live = draft.liveDb as BaseMindooDB;
    const base = live.getSummaryStore(config);
    const inner = new DocumentSummaryStore(
      this as unknown as MindooDB,
      // The same configuration as the live summary: a code-provided one is
      // taken over, a setup-document one is read from the same document.
      config ?? (base.isConfigExplicit() ? { ...base.getConfig(), idPrefixes: base.getConfig().idPrefixes ?? undefined } : undefined),
      { docFilter: (docId) => draft.touched.has(docId) },
    );
    return new DraftSummaryStore(base, inner, draft.touched);
  }

  /** The summary store if one was created (without creating one). @internal */
  summaryStoreIfOpen(): DocumentSummaryStore | null {
    return this.summaryStore;
  }

  /**
   * A draft's full-text index: the live database's for the documents the
   * draft did not change, its own for those it changed (see DraftFullTextIndex).
   */
  private createDraftFullTextIndex(config?: FulltextConfig): DraftFullTextIndex {
    const draft = this.draft!;
    const live = draft.liveDb as BaseMindooDB;
    const base = live.getFullTextIndex(config);
    const inner = new DocumentFullTextIndex(
      this as unknown as MindooDB,
      config ?? (base.isConfigExplicit() ? base.getConfig() : undefined),
      {
        getAttachmentExtractors: () => live.attachmentTextExtractors,
        docFilter: (docId) => draft.touched.has(docId),
      },
    );
    return new DraftFullTextIndex(base, inner, draft.touched);
  }

  /** The full-text index if one was created (without creating one). @internal */
  fulltextIndexIfOpen(): DocumentFullTextIndex | null {
    return this.fulltextIndex;
  }

  /** The cacheable of the full-text index (a draft's own index, see DraftFullTextIndex). */
  private fulltextCacheable(): ICacheable | null {
    const index = this.fulltextIndex as unknown;
    if (!index) return null;
    return index instanceof DraftFullTextIndex ? index.getInnerIndex() : (index as ICacheable);
  }

  /** The cacheable of the summary (a draft's own summary, see DraftSummaryStore). */
  private summaryCacheable(): ICacheable | null {
    const store = this.summaryStore as unknown;
    if (!store) return null;
    return store instanceof DraftSummaryStore ? store.getInnerStore() : (store as ICacheable);
  }

  /**
   * Read the summary configuration stored in the synced setup document
   * (`dbsetup`, field `summarySetup`) — the "design document" that lets
   * users/apps (e.g. the Haven UI) configure the summary fields in one
   * place for all replicas. Returns `null` when no setup document or no
   * configuration exists.
   */
  async getSummarySetup(): Promise<SummaryConfig | null> {
    try {
      const doc = await this.getDocument(DB_SETUP_DOC_ID);
      return sanitizeSummaryConfig(doc.getData()[SUMMARY_SETUP_FIELD]) ?? null;
    } catch (error) {
      if (
        error instanceof DocumentNotFoundError ||
        error instanceof DocumentDeletedError
      ) {
        return null;
      }
      throw error;
    }
  }

  /**
   * Write the summary configuration into the synced setup document
   * (creating `dbsetup` idempotently when missing; custom-ID documents
   * share seeded Automerge ancestry, so concurrent creates on different
   * replicas merge). Passing `null` removes the configuration (replicas
   * fall back to the default auto-include config).
   *
   * Summary stores without an explicit code-provided configuration pick
   * the change up through the changefeed and re-extract via a resumable
   * backfill — locally and, after sync, on every other replica.
   */
  async setSummarySetup(config: SummaryConfig | null): Promise<void> {
    this.assertNotDraft("setSummarySetup");
    const doc = await this.createDocument({ id: DB_SETUP_DOC_ID });
    await this.changeDoc(doc, (d) => {
      const data = d.getData();
      if (config === null) {
        delete data[SUMMARY_SETUP_FIELD];
      } else {
        data[SUMMARY_SETUP_FIELD] = sanitizeSummaryConfig(config) ?? {};
      }
    });
  }

  /**
   * Enable/disable summary auto-follow (default: enabled). When enabled,
   * the summary buffer is brought up to date in the background after every
   * coalesced change event — one catch-up run per sync batch, one per
   * event-loop turn for local writes — so queries don't stall on a full
   * catch-up after receiving many documents. Compared to the network I/O
   * of a sync the incremental extraction is cheap; disable it for
   * bulk-import scenarios where even that is unwanted (the next query
   * catches up lazily as before).
   */
  setSummaryAutoUpdateEnabled(enabled: boolean): void {
    this.summaryAutoUpdateEnabled = enabled;
    if (enabled && this.summaryStore) {
      this.scheduleSummaryAutoUpdate();
    }
  }

  /**
   * Change-event hook for summary auto-follow. While no summary store
   * exists, the setup document decides whether to activate one: it is
   * probed on the first event (covers reopening a database whose `dbsetup`
   * synced earlier) and re-checked whenever a `dbsetup` change arrives
   * (covers the configuration being created/updated locally or via sync).
   */
  private handleChangesForSummaryAutoUpdate(changes: DbChange[]): void {
    if (!this.summaryAutoUpdateEnabled) {
      return;
    }
    if (this.summaryStore) {
      this.scheduleSummaryAutoUpdate();
      return;
    }
    // Never auto-activate on system databases: the directory has its own
    // indexing (DirectoryTimeTravelIndex) and its change events interleave
    // with access-control evaluation; admin-only databases hold no user
    // data worth summarizing. Explicit getSummaryStore() calls still work.
    if (
      this._isAdminOnlyDb ||
      this.store.getId() === DIRECTORY_DB_ID ||
      this.store.getId() === USER_DIRECTORY_DB_ID
    ) {
      return;
    }
    const hasSetupChange = changes.some(
      (change) => change.docId === DB_SETUP_DOC_ID,
    );
    if (!hasSetupChange && this.summarySetupProbed) {
      return;
    }
    this.summarySetupProbed = true;
    this.backgroundTasks.run(this.activateSummaryFromSetupDoc());
  }

  /** Create the summary store when the setup document configures one. */
  private async activateSummaryFromSetupDoc(): Promise<void> {
    try {
      const config = await this.getSummarySetup();
      if (
        config === null ||
        this.summaryStore ||
        !this.summaryAutoUpdateEnabled
      ) {
        return;
      }
      // No explicit config: the store adopts the setup-document config on
      // its first update run (seedConfigFromSetupDoc).
      this.getSummaryStore();
      this.scheduleSummaryAutoUpdate();
    } catch (error) {
      this.logger.warn(`Summary auto-activation failed: ${error}`);
    }
  }

  /**
   * Run a background summary catch-up, coalescing further requests into
   * one follow-up run (mirrors the live-view scheduling in VirtualView).
   * Errors are logged and never propagate into write/sync paths.
   */
  private scheduleSummaryAutoUpdate(): void {
    if (this.summaryAutoUpdateRunning) {
      this.summaryAutoUpdatePending = true;
      return;
    }
    this.summaryAutoUpdateRunning = true;
    this.backgroundTasks.run((async () => {
      try {
        do {
          this.summaryAutoUpdatePending = false;
          await this.summaryStore?.update();
        } while (
          this.summaryAutoUpdatePending &&
          this.summaryAutoUpdateEnabled
        );
      } catch (error) {
        this.logger.warn(`Summary auto-update failed: ${error}`);
      } finally {
        this.summaryAutoUpdateRunning = false;
      }
    })());
  }

  // ---------------------------------------------------------------------------
  // History index (see docs/history-index.md)
  // ---------------------------------------------------------------------------

  /** Whether this database can have a history index (not the system databases, not a snapshot). */
  private historyIndexAllowed(): boolean {
    return (
      this.timeTravelDate === null &&
      // A draft's history is the live database's (drafts never enter the index).
      this.draft === null &&
      !this._isAdminOnlyDb &&
      this.bulkMaterializationAllowed()
    );
  }

  /**
   * The history index of this database (created on first use). Its
   * configuration comes from `historySetup` in the `dbsetup` document.
   * @internal Use the db.*History* methods.
   */
  getHistoryIndex(): HistoryIndex {
    if (!this.historyIndexAllowed()) {
      throw new Error(`Database "${this.store.getId()}" has no history index (system database or time-travel instance).`);
    }
    if (!this.historyIndex) {
      this.historyIndex = new HistoryIndex({
        store: this.store,
        logger: this.logger,
        historyKey: `${this.getCachePrefix()}/history`,
        getSetup: () => this.getHistorySetup(),
        getSummaryInclude: async () => (await this.getSummarySetup())?.include ?? [],
        getTable: () => this.getHistoryTableForIndex(),
        getPool: () => this.tenant.getMaterializationPool() ?? new InlineMaterializationPool(this.getSubtle()),
        prepareEntry: async (entry, trustedAuthors) => {
          if (await this.shouldSkipLoadedEntryForBuiltin(entry)) return null;
          let trusted = trustedAuthors.get(entry.createdByPublicKey);
          if (trusted === undefined) {
            trusted = (await this.getOrImportPublicKey(entry.createdByPublicKey)) !== null;
            trustedAuthors.set(entry.createdByPublicKey, trusted);
          }
          if (!trusted) return null;
          const { encryptedData, ...meta } = entry;
          return { meta, data: encryptedData, requireMetadataSignature: await this.requiresMetadataSignature(entry) };
        },
        getKeyVersions: async (keyId) => {
          try {
            return await this.tenant.getDecryptionKeyVersions(keyId);
          } catch {
            return [];
          }
        },
        accessControl: () => this.historyAccessControl(),
        isDeleted: (replayEntries) => this.computeIsDeletedFromMetadata(replayEntries),
        isExcludedDoc: (docId) => docId === DB_SETUP_DOC_ID,
        now: () => semanticNow(),
      });
    }
    return this.historyIndex;
  }

  /** Access control for the history index, `null` when none is enforced. */
  private async historyAccessControl(): Promise<HistoryAccessControl | null> {
    if (!(await this.isAclEnforced())) return null;
    const directory = await this.tenant.openDirectory();
    const { evaluateClientAccess, writeRulesReadContentAt, getWriteVerdictStamp, getWriteVerdictRevisions, getSignerVerdictState } = directory;
    if (!evaluateClientAccess || !writeRulesReadContentAt || !getWriteVerdictStamp || !getWriteVerdictRevisions || !getSignerVerdictState) {
      throw new Error("The history index cannot follow the access rules of this directory.");
    }
    const dbid = this.store.getId();
    return {
      stamp: () => getWriteVerdictStamp.call(directory),
      revisions: () => getWriteVerdictRevisions.call(directory, dbid),
      signerState: (signingKey) => getSignerVerdictState.call(directory, signingKey),
      readsContent: async (metas) => {
        for (const meta of metas) {
          if (await writeRulesReadContentAt.call(directory, meta.entryType as RuleType, dbid, verdictTime(meta))) return true;
        }
        return false;
      },
      judge: (docId, content) => {
        // A document may be judged for several points in time: every question
        // and every check of an entry once.
        const remember = <A extends unknown[], R>(ask: (...args: A) => Promise<R>, key: (...args: A) => string) => {
          const answers = new Map<string, Promise<R>>();
          return (...args: A): Promise<R> => {
            const id = key(...args);
            let answer = answers.get(id);
            if (!answer) answers.set(id, (answer = ask(...args)));
            return answer;
          };
        };
        const ask = directory as VerdictDirectory;
        const verdicts: VerdictDirectory = {
          evaluateClientAccess:
            content === "check"
              ? (input) => ask.evaluateClientAccess(input)
              : remember(
                  (input) => ask.evaluateClientAccess(input),
                  (input) => `${input.op} ${input.trustedTime} ${input.isAuthor} ${input.signingKey}`,
                ),
          ...(ask.getTrustedWitnessKeysAt ? { getTrustedWitnessKeysAt: remember((T) => ask.getTrustedWitnessKeysAt!(T), String) } : {}),
          ...(ask.isSamePerson
            ? {
                isSamePerson: remember(
                  (input) => ask.isSamePerson!(input),
                  (input) => `${input.creatorTrustedTime} ${input.signerTrustedTime} ${input.creatorSigningKey} ${input.signerSigningKey}`,
                ),
              }
            : {}),
        };
        const options: Parameters<BaseMindooDB["createVerdictFold"]>[2] = {
          content,
          trustedAuthorKey: remember(
            (publicKey: string, trustedTime: number) => this.getOrImportPublicKey(publicKey, trustedTime),
            (publicKey, trustedTime) => `${trustedTime} ${publicKey}`,
          ),
          verifySignature: remember(
            (key: CryptoKey, entry: StoreEntry) => this.verifyEntrySignatureWithKey(key, entry),
            (_key, entry) => entry.id,
          ),
          decrypt: remember(
            async (entry: StoreEntry) => {
              try {
                return await this.tenant.decryptPayload(entry.encryptedData, entry.decryptionKeyId);
              } catch (error) {
                throw new UnreadableEntryError(`${error}`);
              }
            },
            (entry) => entry.id,
          ),
        };
        return () => this.createVerdictFold(verdicts, docId, options);
      },
      run: (judge) => this.withoutDirectorySync(judge),
      toInput: async (entry) => {
        const { encryptedData, ...meta } = entry;
        return { meta, data: encryptedData, requireMetadataSignature: await this.requiresMetadataSignature(entry) };
      },
    };
  }

  private getHistoryTableForIndex(): HistoryTable {
    const table = getHistoryTable(this.cacheManager?.getStore());
    if (table) return table;
    if (!this.historyMemoryTable) this.historyMemoryTable = new MemoryHistoryTable();
    return this.historyMemoryTable;
  }

  /**
   * The history index configuration of the synced setup document
   * (`dbsetup`, field `historySetup`), or `null`.
   */
  async getHistorySetup(): Promise<HistoryConfig | null> {
    try {
      const doc = await this.getDocument(DB_SETUP_DOC_ID);
      return sanitizeHistoryConfig(doc.getData()[HISTORY_SETUP_FIELD]) ?? null;
    } catch (error) {
      if (error instanceof DocumentNotFoundError || error instanceof DocumentDeletedError) {
        return null;
      }
      throw error;
    }
  }

  /**
   * Write the history index configuration into the synced setup document
   * (`null` removes it; the index is then dropped on every device).
   * Idempotent: an unchanged configuration writes nothing.
   */
  async setHistorySetup(config: HistoryConfig | null): Promise<void> {
    this.assertNotDraft("setHistorySetup");
    const sanitized = config === null ? null : (sanitizeHistoryConfig(config) ?? {});
    const current = await this.getHistorySetup();
    if (JSON.stringify(current) === JSON.stringify(sanitized)) {
      return;
    }
    const doc = await this.createDocument({ id: DB_SETUP_DOC_ID });
    await this.changeDoc(doc, (d) => {
      const data = d.getData();
      if (sanitized === null) {
        delete data[HISTORY_SETUP_FIELD];
      } else {
        data[HISTORY_SETUP_FIELD] = sanitized;
      }
    });
  }

  /** Progress and coverage of the history index (`disabled` without an enabled setup). */
  async getHistoryIndexStatus(): Promise<HistoryIndexStatus> {
    if (!this.historyIndexAllowed()) {
      return {
        state: "disabled", fields: [], timeBasis: "trusted", entriesDone: 0, entriesTotal: 0, docsDone: 0, docsTotal: 0,
        etaMs: null, coveredFrom: null, coveredUntil: null, docs: 0, versions: 0, rows: 0, sizeBytes: null,
        storage: "memory", undecidedDocs: 0, lastError: null,
      };
    }
    const index = this.getHistoryIndex();
    const status = index.getStatus();
    if (status.state === "idle" && !(await this.getHistorySetup())?.enabled) status.state = "disabled";
    return status;
  }

  /** Listen to the progress of every history index run (also background ones). */
  onHistoryIndexProgress(listener: (status: HistoryIndexStatus) => void): () => void {
    return this.getHistoryIndex().onProgress(listener);
  }

  /**
   * Bring the history index up to date now (a first build, or the new
   * entries since the last update). With `signal`, the run stops after the
   * current batch and continues with the next update.
   */
  async updateHistoryIndex(options?: HistoryIndexUpdateOptions): Promise<HistoryIndexStatus> {
    this.assertNotDraft("updateHistoryIndex");
    return this.getHistoryIndex().update(options);
  }

  /**
   * Change-event hook: while the history setup is enabled, the index
   * follows the database in the background (like the summary).
   */
  private handleChangesForHistoryAutoUpdate(changes: DbChange[]): void {
    if (!this.summaryAutoUpdateEnabled || !this.historyIndexAllowed()) {
      return;
    }
    const hasSetupChange = changes.some((change) => change.docId === DB_SETUP_DOC_ID);
    if (!this.historyIndex) {
      if (!hasSetupChange && this.historySetupProbed) return;
      this.historySetupProbed = true;
      this.backgroundTasks.run((async () => {
        try {
          if ((await this.getHistorySetup())?.enabled !== true) return;
          this.scheduleHistoryAutoUpdate();
        } catch (error) {
          this.logger.warn(`History index auto-activation failed: ${error}`);
        }
      })());
      return;
    }
    this.scheduleHistoryAutoUpdate();
  }

  private scheduleHistoryAutoUpdate(): void {
    if (this.historyAutoUpdateRunning) {
      this.historyAutoUpdatePending = true;
      return;
    }
    this.historyAutoUpdateRunning = true;
    this.backgroundTasks.run((async () => {
      try {
        do {
          this.historyAutoUpdatePending = false;
          await this.getHistoryIndex().update();
        } while (this.historyAutoUpdatePending && this.summaryAutoUpdateEnabled);
      } catch (error) {
        this.logger.warn(`History index auto-update failed: ${error}`);
      } finally {
        this.historyAutoUpdateRunning = false;
      }
    })());
  }

  // ---------------------------------------------------------------------------
  // Full-text index (see docs/fulltext-search.md)
  // ---------------------------------------------------------------------------

  /**
   * Get (lazily creating) the full-text index for this database.
   *
   * The index is a changefeed-maintained, encrypted-at-rest search index
   * over extracted document text — configured via the synced setup
   * document (`dbsetup`, field `fulltextSetup`) or an explicit `config`.
   * Passing a `config` on a later call replaces the configuration; if it
   * differs from the active one, the engine is recreated and a resumable
   * backfill re-indexes all documents on the next `update()`.
   *
   * Note that indexing is OPT-IN: without `enabled: true` (in the setup
   * document or the explicit config) no words are indexed and
   * {@link searchText} throws. Vectors (`vectors`, for the `near` clause of
   * a query) are indexed without it.
   */
  getFullTextIndex(config?: FulltextConfig): DocumentFullTextIndex {
    if (!this.fulltextIndex) {
      this.fulltextIndex = this.draft
        ? (this.createDraftFullTextIndex(config) as unknown as DocumentFullTextIndex)
        : new DocumentFullTextIndex(
            this as unknown as MindooDB,
            config,
            {
              getAttachmentExtractors: () => this.attachmentTextExtractors,
            },
          );
      if (this.cacheManager) {
        this.fulltextIndex.attachCache(
          this.cacheManager,
          `${this.getCachePrefix()}/fulltext`,
          { useTable: this.fulltextTableAllowed() },
        );
      }
    } else if (config !== undefined) {
      this.fulltextIndex.setConfig(config);
    }
    return this.fulltextIndex;
  }

  /**
   * Read the full-text configuration stored in the synced setup document
   * (`dbsetup`, field `fulltextSetup`). Returns `null` when no setup
   * document or no configuration exists.
   */
  async getFulltextSetup(): Promise<FulltextConfig | null> {
    try {
      const doc = await this.getDocument(DB_SETUP_DOC_ID);
      return (
        sanitizeFulltextConfig(doc.getData()[FULLTEXT_SETUP_FIELD]) ?? null
      );
    } catch (error) {
      if (
        error instanceof DocumentNotFoundError ||
        error instanceof DocumentDeletedError
      ) {
        return null;
      }
      throw error;
    }
  }

  /**
   * Write the full-text configuration into the synced setup document
   * (creating `dbsetup` idempotently when missing). Passing `null`
   * removes the configuration (indexing falls back to disabled).
   *
   * Idempotent: when the sanitized config equals what is already stored,
   * no change is written — apps can safely call this on every start
   * without producing changefeed/sync churn.
   *
   * Full-text indexes without an explicit code-provided configuration
   * pick the change up through the changefeed and re-index via a
   * resumable backfill — locally and, after sync, on every other replica.
   */
  async setFulltextSetup(config: FulltextConfig | null): Promise<void> {
    this.assertNotDraft("setFulltextSetup");
    const sanitized =
      config === null ? null : (sanitizeFulltextConfig(config) ?? {});
    const current = await this.getFulltextSetup();
    if (JSON.stringify(current) === JSON.stringify(sanitized)) {
      return;
    }
    const doc = await this.createDocument({ id: DB_SETUP_DOC_ID });
    await this.changeDoc(doc, (d) => {
      const data = d.getData();
      if (sanitized === null) {
        delete data[FULLTEXT_SETUP_FIELD];
      } else {
        data[FULLTEXT_SETUP_FIELD] = sanitized;
      }
    });
  }

  /**
   * Read the attachment extraction configuration stored in the synced
   * setup document (`dbsetup`, field `extractionSetup`). Configures
   * host-side extraction services (e.g. Haven's OCR service) that persist
   * results at the attachment entry via
   * {@link MindooDoc.setAttachmentExtractedText}. Returns `null` when no
   * setup document or no configuration exists.
   */
  async getExtractionSetup(): Promise<ExtractionConfig | null> {
    try {
      const doc = await this.getDocument(DB_SETUP_DOC_ID);
      return (
        sanitizeExtractionConfig(doc.getData()[EXTRACTION_SETUP_FIELD]) ?? null
      );
    } catch (error) {
      if (
        error instanceof DocumentNotFoundError ||
        error instanceof DocumentDeletedError
      ) {
        return null;
      }
      throw error;
    }
  }

  /**
   * Write the attachment extraction configuration into the synced setup
   * document (creating `dbsetup` idempotently when missing). Passing
   * `null` removes the configuration (extraction services stay idle).
   *
   * Idempotent: when the sanitized config equals what is already stored,
   * no change is written — services can safely call this on every start
   * without producing changefeed/sync churn.
   */
  async setExtractionSetup(config: ExtractionConfig | null): Promise<void> {
    this.assertNotDraft("setExtractionSetup");
    const sanitized =
      config === null ? null : (sanitizeExtractionConfig(config) ?? {});
    const current = await this.getExtractionSetup();
    if (JSON.stringify(current) === JSON.stringify(sanitized)) {
      return;
    }
    const doc = await this.createDocument({ id: DB_SETUP_DOC_ID });
    await this.changeDoc(doc, (d) => {
      const data = d.getData();
      if (sanitized === null) {
        delete data[EXTRACTION_SETUP_FIELD];
      } else {
        data[EXTRACTION_SETUP_FIELD] = sanitized;
      }
    });
  }

  /**
   * Register an attachment text extractor for full-text indexing (see
   * {@link AttachmentTextExtractor}). Host environments call this when
   * opening the database (e.g. Haven registers text/PDF/Office extractors
   * from its preview parsers). Extraction only happens for databases
   * whose `fulltextSetup` has `attachments: true`.
   *
   * @returns An unregister function.
   */
  registerAttachmentTextExtractor(
    extractor: AttachmentTextExtractor,
  ): () => void {
    this.attachmentTextExtractors.push(extractor);
    return () => {
      const index = this.attachmentTextExtractors.indexOf(extractor);
      if (index >= 0) {
        this.attachmentTextExtractors.splice(index, 1);
      }
    };
  }

  /**
   * Full-text search over the document full-text index (see
   * docs/fulltext-search.md). Brings the index up to date first, then
   * returns matching documents best-score-first. Results are
   * device-specific under E2EE: documents whose decryption keys are
   * missing from the local KeyBag are not indexed and cannot match.
   *
   * @throws Error when full-text indexing is not enabled for this
   *   database (see {@link setFulltextSetup} / {@link getFullTextIndex}).
   */
  async searchText(
    query: string,
    options?: FulltextSearchOptions,
  ): Promise<FulltextSearchResult> {
    return this.getFullTextIndex().search(query, options);
  }

  /**
   * Enable/disable full-text auto-follow (default: enabled). Mirrors
   * {@link setSummaryAutoUpdateEnabled}: when enabled, an ACTIVE full-text
   * index catches up in the background after every coalesced change
   * event, so the first search after a large sync doesn't stall.
   * Databases without an enabled `fulltextSetup` never pay any cost.
   */
  setFulltextAutoUpdateEnabled(enabled: boolean): void {
    this.fulltextAutoUpdateEnabled = enabled;
    if (enabled && this.fulltextIndex) {
      this.scheduleFulltextAutoUpdate();
    }
  }

  /**
   * Change-event hook for full-text auto-follow. While no index exists,
   * the setup document decides whether to activate one — probed on the
   * first event and re-checked whenever a `dbsetup` change arrives
   * (mirrors {@link handleChangesForSummaryAutoUpdate}).
   */
  private handleChangesForFulltextAutoUpdate(changes: DbChange[]): void {
    if (!this.fulltextAutoUpdateEnabled) {
      return;
    }
    if (this.fulltextIndex) {
      this.scheduleFulltextAutoUpdate();
      return;
    }
    // Same system-database exclusion as the summary auto-activation.
    if (
      this._isAdminOnlyDb ||
      this.store.getId() === DIRECTORY_DB_ID ||
      this.store.getId() === USER_DIRECTORY_DB_ID
    ) {
      return;
    }
    const hasSetupChange = changes.some(
      (change) => change.docId === DB_SETUP_DOC_ID,
    );
    if (!hasSetupChange && this.fulltextSetupProbed) {
      return;
    }
    this.fulltextSetupProbed = true;
    this.backgroundTasks.run(this.activateFulltextFromSetupDoc());
  }

  /** Create the full-text index when the setup document enables one. */
  private async activateFulltextFromSetupDoc(): Promise<void> {
    try {
      const config = await this.getFulltextSetup();
      if (
        !wantsFulltextIndex(config) ||
        this.fulltextIndex ||
        !this.fulltextAutoUpdateEnabled
      ) {
        return;
      }
      // No explicit config: the index adopts the setup-document config on
      // its first update run (seedConfigFromSetupDoc).
      this.getFullTextIndex();
      this.scheduleFulltextAutoUpdate();
    } catch (error) {
      this.logger.warn(`Full-text auto-activation failed: ${error}`);
    }
  }

  /**
   * Run a background full-text catch-up, coalescing further requests into
   * one follow-up run (mirrors {@link scheduleSummaryAutoUpdate}).
   */
  private scheduleFulltextAutoUpdate(): void {
    if (this.fulltextAutoUpdateRunning) {
      this.fulltextAutoUpdatePending = true;
      return;
    }
    this.fulltextAutoUpdateRunning = true;
    this.backgroundTasks.run((async () => {
      try {
        do {
          this.fulltextAutoUpdatePending = false;
          await this.fulltextIndex?.update();
        } while (
          this.fulltextAutoUpdatePending &&
          this.fulltextAutoUpdateEnabled
        );
      } catch (error) {
        this.logger.warn(`Full-text auto-update failed: ${error}`);
      } finally {
        this.fulltextAutoUpdateRunning = false;
      }
    })());
  }

  // ---------------------------------------------------------------------------
  // Change notifications (reactive support)
  // ---------------------------------------------------------------------------

  /**
   * Register a listener notified after documents change (local writes,
   * sync ingest, access flips, witness updates). Events are coalesced:
   * one event per sync batch, one per event-loop turn for local writes.
   * The event carries only lightweight metadata plus the latest change
   * cursor — no replay guarantee; consumers needing completeness read
   * {@link iterateChangesSince} from their own cursor.
   *
   * @returns An unsubscribe function.
   */
  addChangeListener(listener: DbChangeListener): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  /**
   * Resolve once this database has no background work left: no coalesced
   * change event waiting for its timer and no auto-follow catch-up or setup
   * probe in flight (including work those start). Returns whether there was
   * anything to wait for.
   *
   * @internal Shutdown and test hook; not part of the {@link MindooDB}
   *   interface.
   */
  async whenBackgroundIdle(): Promise<boolean> {
    let waited = false;
    for (;;) {
      if (this.changeNotifyTimer !== null) {
        waited = true;
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        continue;
      }
      if (!(await this.backgroundTasks.settle())) {
        return waited;
      }
      waited = true;
    }
  }

  /** Record a document transition for the coalesced change event. */
  private noteChangeForListeners(
    docId: string,
    lastModified: number,
    isDeleted: boolean,
  ): void {
    if (this.changeListeners.size === 0) {
      return;
    }
    this.pendingChangeNotifications.set(docId, {
      docId,
      isDeleted,
      lastModified,
    });
    this.scheduleChangeNotification();
  }

  private scheduleChangeNotification(): void {
    if (this.changeNotifyTimer !== null || this.changeNotificationHolds > 0) {
      return;
    }
    this.changeNotifyTimer = setTimeout(() => {
      this.changeNotifyTimer = null;
      // Timer-based emission only runs outside a change-notification hold,
      // i.e. it coalesces local writes committed this event-loop turn.
      this.emitPendingChangeEvent("local");
    }, 0);
  }

  /**
   * Suppress timer-based change emission for the duration of a batch
   * operation (sync ingest); the release emits one coalesced event.
   *
   * Anything already pending when the outermost hold begins can only be
   * coalesced local writes (ingest additions happen strictly inside a hold),
   * so it is flushed as a `"local"` event first. Without this, a write helper
   * that follows its write with an immediate `syncStoreChanges()` — before
   * the coalescing setTimeout(0) timer gets a macrotask to fire — would see
   * its local write re-labeled `"ingest"` at hold release, and origin-
   * filtering consumers (e.g. auto-push) would miss the user's edit.
   */
  private beginChangeNotificationHold(): void {
    if (this.changeNotificationHolds === 0) {
      this.emitPendingChangeEvent("local");
    }
    this.changeNotificationHolds++;
  }

  private endChangeNotificationHold(): void {
    this.changeNotificationHolds = Math.max(
      0,
      this.changeNotificationHolds - 1,
    );
    if (this.changeNotificationHolds === 0) {
      // A hold wraps a sync-ingest batch, so the released batch is ingest.
      this.emitPendingChangeEvent("ingest");
    }
  }

  private emitPendingChangeEvent(origin: DbChangeEvent["origin"]): void {
    if (this.changeNotificationHolds > 0) {
      return;
    }
    if (this.changeNotifyTimer !== null) {
      clearTimeout(this.changeNotifyTimer);
      this.changeNotifyTimer = null;
    }
    if (this.pendingChangeNotifications.size === 0) {
      return;
    }
    const changes = Array.from(this.pendingChangeNotifications.values());
    this.pendingChangeNotifications.clear();
    if (this.changeListeners.size === 0) {
      return;
    }
    const event: DbChangeEvent = {
      changes,
      cursor: this.getLatestChangeCursor(),
      origin,
    };
    for (const listener of this.changeListeners) {
      try {
        listener(event);
      } catch (error) {
        // Listener errors must never propagate into write/sync paths.
        this.logger.warn(`Change listener threw: ${error}`);
      }
    }
  }

  /**
   * Run an ad-hoc query against the document summary buffer (see
   * docs/adhoc-queries.md). Filters and expression sort keys use the
   * MindooDB expression language; documents are never materialized unless
   * `options.allowFullScan` is set.
   */
  async query(
    query: MindooQuery,
    options?: MindooQueryOptions,
  ): Promise<MindooQueryResult> {
    if (query?.asOf != null) {
      const { asOf, timeBasis, roundTo, ...rest } = query;
      const point = await this.resolveAsOf(asOf, timeBasis, roundTo);
      const snapshot = await this.openAsOfInstance(point.t, point.timeBasis);
      return snapshot.query!(rest, options);
    }
    return executeQuery(
      this as unknown as MindooDB,
      this.getSummaryStore(),
      query,
      options,
    );
  }

  /**
   * Facets and totals per group of the matching documents (like
   * `GROUP BY`), from the summary buffer; see MindooAggregateRequest.
   */
  async aggregate(
    request: MindooAggregateRequest,
    options?: MindooQueryOptions,
  ): Promise<MindooAggregateResult> {
    if (request?.asOf != null) {
      const { asOf, timeBasis: requestedBasis, roundTo, ...rest } = request;
      const { t, timeBasis } = await this.resolveAsOf(asOf, requestedBasis, roundTo);
      const fields = [...(rest.groupBy ?? []), ...Object.values(rest.totals ?? {}).map((total) => total?.field)];
      const source = rest.text ? null : await this.exactHistorySource(t, timeBasis, fields, rest.filter);
      if (source) {
        const fast = await historyAggregateAtSql(source, t, rest);
        if (fast) return { ...fast, coverage: "full" };
        const rows = await this.historyRowsAt(source, t, rest.filter, rest.idPrefix, fields);
        return { groups: aggregateRows(rows, rest), total: rows.length, coverage: "full" };
      }
      const snapshot = await this.openAsOfInstance(t, timeBasis);
      return snapshot.aggregate!(rest, options);
    }
    return executeAggregate(this as unknown as MindooDB, this.getSummaryStore(), request, options);
  }

  /**
   * Build an ephemeral, summary-backed VirtualView (categories, sorting,
   * totals as usual — but fed from the summary buffer, so no documents are
   * materialized and re-sorting via `resort()` is a pure in-memory
   * operation). The view is not cached; call `dispose()` when done.
   */
  async queryView(
    definition: MindooQueryViewDefinition,
    options?: VirtualViewUpdateOptions,
  ): Promise<EphemeralSummaryView> {
    if (definition?.asOf != null) {
      const { asOf, timeBasis, roundTo, ...rest } = definition;
      const point = await this.resolveAsOf(asOf, timeBasis, roundTo);
      const snapshot = await this.openAsOfInstance(point.t, point.timeBasis);
      return snapshot.queryView!(rest, options);
    }
    return createEphemeralSummaryView(
      this as unknown as MindooDB,
      this.getSummaryStore(),
      definition,
      options,
    );
  }

  /**
   * Live query: delivers the initial result asynchronously, then keeps
   * re-evaluating after coalesced change events. `onResult` only fires
   * when the result fingerprint (docIds + lastModified of the matches)
   * actually changed.
   */
  queryLive(
    query: MindooQuery,
    onResult: (result: MindooQueryResult) => void,
    options?: MindooQueryOptions & { onError?: (error: unknown) => void },
  ): MindooQuerySubscription {
    if (query?.asOf != null) {
      // A past state does not change: query it once with db.query().
      throw new MindooQueryError("queryLive does not support asOf; use query() for a point in time.");
    }
    return executeQueryLive(
      this as unknown as MindooDB,
      this.getSummaryStore(),
      query,
      onResult,
      options,
    );
  }

  /**
   * Compare the matching documents at two points in time (see
   * MindooCompareAtRequest): one summary query per point in time, over the
   * time-travel instances (`to` omitted: this database as it is).
   */
  async compareAt(
    request: MindooCompareAtRequest,
    options?: MindooQueryOptions,
  ): Promise<MindooCompareAtResult> {
    if (!request || request.from == null) {
      throw new MindooQueryError("compareAt needs a from time.");
    }
    const timeBasis = request.timeBasis != null ? normalizeTimeBasis(request.timeBasis) : await this.defaultTimeBasis();
    const from = roundTimePoint(normalizeTimePoint(request.from, "from"), request.roundTo);
    const to = request.to == null ? null : roundTimePoint(normalizeTimePoint(request.to, "to"), request.roundTo);
    if (to !== null && to < from) {
      throw new MindooQueryError("compareAt needs from <= to.");
    }
    const totalFields = Object.values(request.totals ?? {})
      .map((total) => total?.field)
      .filter((field): field is string => typeof field === "string");
    const projection = request.fields
      ? [...new Set([...request.fields, ...totalFields])]
      : undefined;
    const query: MindooQuery = {
      filter: request.filter,
      idPrefix: request.idPrefix,
      ...(projection ? { fields: projection } : {}),
    };
    if (projection) {
      // Both points in the covered period of an exact history index: no time-travel instances.
      const at = to ?? semanticNow();
      const source =
        (await this.exactHistorySource(from, timeBasis, projection, request.filter)) &&
        (await this.exactHistorySource(at, timeBasis, projection, request.filter));
      if (source) {
        const rowsAt = async (t: number) => ({
          rows: (await this.historyRowsAt(source, t, request.filter, request.idPrefix, projection)).map((row) => ({
            docId: row.docId,
            fields: Object.fromEntries(projection.filter((f) => row.fields[f] !== undefined).map((f) => [f, row.fields[f]])),
            lastModified: row.lastModified,
          })),
          coverage: "full" as const,
        });
        return diffQueryResults(await rowsAt(from), await rowsAt(at), request, { from, to });
      }
    }
    const before = await (await this.openAsOfInstance(from, timeBasis)).query!(query, options);
    const after =
      to === null
        ? await this.query(query, options)
        : await (await this.openAsOfInstance(to, timeBasis)).query!(query, options);
    return diffQueryResults(before, after, request, { from, to });
  }

  /**
   * The clock of an `asOf`/`compareAt` request that names none: the history
   * index's when one is enabled (so it can answer), else `"author"`.
   */
  private async defaultTimeBasis(): Promise<TimeBasis> {
    if (!this.historyIndexAllowed()) return "author";
    const setup = await this.getHistorySetup().catch(() => null);
    return setup?.enabled ? setup.timeBasis ?? "trusted" : "author";
  }

  /** Point in time and clock of an `asOf` request (rounded, default clock applied). */
  private async resolveAsOf(
    asOf: MindooTimePoint,
    timeBasis: TimeBasis | undefined,
    roundTo: TimeRounding | undefined,
  ): Promise<{ t: number; timeBasis: TimeBasis }> {
    return {
      t: roundTimePoint(normalizeTimePoint(asOf, "asOf"), roundTo),
      timeBasis: timeBasis != null ? normalizeTimeBasis(timeBasis) : await this.defaultTimeBasis(),
    };
  }

  /**
   * The history index's query source when it answers a point-in-time
   * request exactly: enabled with this clock, no coalescing, `t` inside the
   * covered period after an update, every field tracked. `null` otherwise
   * (the caller uses a time-travel instance).
   */
  private async exactHistorySource(
    t: number,
    timeBasis: TimeBasis,
    fields: Array<string | undefined>,
    filter: MindooQuery["filter"],
  ): Promise<HistoryQuerySource | null> {
    if (!this.historyIndexAllowed()) return null;
    const setup = await this.getHistorySetup().catch(() => null);
    // Merged changes (coalesceSeconds, agent runs) do not stop it: documents
    // whose merged changes span t are replayed (historyRowsAt).
    if (!setup?.enabled || (setup.timeBasis ?? "trusted") !== timeBasis) return null;
    try {
      await this.getHistoryIndex().update();
    } catch (error) {
      // With access control the update needs the directory. While that cannot
      // answer, a time-travel instance does what it can.
      if (!(await this.isAclEnforced())) throw error;
      this.logger.warn(`History index not up to date, answering from a time-travel instance: ${error}`);
      return null;
    }
    const source = this.getHistoryIndex().querySource();
    if (!source || source.status.state !== "ready" || source.status.undecidedDocs > 0) return null;
    if (!fields.every((field) => field !== undefined && source.config.fields.includes(field))) return null;
    if (!filterCovered(filter, source.config.fields)) return null;
    if (source.status.coveredFrom !== null && t < source.status.coveredFrom) return null;
    if (source.status.coveredUntil === null || t > source.status.coveredUntil) return null;
    return source;
  }

  /**
   * The documents at `t` from the history index, as summary-like rows.
   * Documents whose merged changes (agent runs, `coalesceSeconds`) span `t`
   * are replayed for `t` instead, so the rows equal a time-travel instance.
   */
  private async historyRowsAt(
    source: HistoryQuerySource,
    t: number,
    filter: MindooQuery["filter"],
    idPrefix: string | string[] | undefined,
    /** Fields the caller reads (all when a filter is given). */
    fields?: Array<string | undefined>,
  ): Promise<Array<{ docId: string; fields: Record<string, unknown>; lastModified: number }>> {
    const compiled = filter === undefined || filter === null ? null : compileHistoryFilter(filter, source.config.fields);
    const onlyFields = compiled || !fields ? undefined : fields.filter((field): field is string => typeof field === "string");
    const prefixes = normalizeDocIdPrefixes(idPrefix);
    const replay = new Set(await historyDocsWithRunAt(source, t));
    this.lastHistoryReplayCount = replay.size;
    const rows: Array<{ docId: string; fields: Record<string, unknown>; lastModified: number }> = [];
    const push = (docId: string, values: unknown[], lastModified: number) => {
      if (compiled && !compiled.matches(values, docId, lastModified)) return;
      const fields: Record<string, unknown> = {};
      source.config.fields.forEach((field, i) => {
        if (values[i] !== undefined) fields[field] = values[i];
      });
      rows.push({ docId, fields, lastModified });
    };
    for (const { docId, version } of await historyStateAt(source, t, idPrefix, onlyFields)) {
      if (!replay.has(docId)) push(docId, version.values, version.from);
    }
    if (replay.size > 0) {
      const ids = [...replay].filter((docId) => !prefixes || matchesAnyDocIdPrefix(docId, prefixes));
      for (const [docId, values] of await this.getHistoryIndex().statesAt(ids, t)) {
        if (values) push(docId, values, t);
      }
    }
    return rows;
  }

  /** Documents replayed by the last history-index `asOf`/`compareAt` side (benchmarks). @internal */
  lastHistoryReplayCount = 0;

  /** The history index brought up to date, as a query source; throws when it is not enabled. */
  private async historyQuerySource(): Promise<HistoryQuerySource> {
    if (this.draft) {
      // History shows what reached the live database (docs/drafts.md).
      return (this.draft.liveDb as BaseMindooDB).historyQuerySource();
    }
    await this.updateHistoryIndex();
    const source = this.getHistoryIndex().querySource();
    if (!source) {
      throw new MindooQueryError("The history index is not enabled for this database (see setHistorySetup).");
    }
    return source;
  }

  /** Field values over time from the history index (docs/history-index.md#queries). */
  async queryHistory(request: MindooHistoryQuery, options?: HistoryQueryOptions): Promise<MindooHistoryQueryResult> {
    return runHistoryQuery(await this.historyQuerySource(), request, options);
  }

  /** A measure per bucket (and group) over time, from the history index. */
  async trend(request: MindooTrendRequest, options?: HistoryQueryOptions): Promise<MindooTrendResult> {
    return historyTrend(await this.historyQuerySource(), request, options);
  }

  /** How long a field kept each value (count, average, median, p90), from the history index. */
  async durations(
    request: MindooDurationsRequest,
    options?: HistoryQueryOptions,
  ): Promise<{ values: MindooDurationStats[]; coverage: HistoryCoverage }> {
    return historyDurations(await this.historyQuerySource(), request, options);
  }

  /** Value changes of a field (from → to) with counts, from the history index. */
  async transitions(
    request: MindooTransitionsRequest,
    options?: HistoryQueryOptions,
  ): Promise<{ transitions: MindooTransition[]; coverage: HistoryCoverage }> {
    return historyTransitions(await this.historyQuerySource(), request, options);
  }

  /** How often values changed, per author, document or field, from the history index. */
  async changeStats(
    request: MindooChangeStatsRequest,
    options?: HistoryQueryOptions,
  ): Promise<{ stats: MindooChangeStat[]; coverage: HistoryCoverage }> {
    return historyChangeStats(await this.historyQuerySource(), request, options);
  }

  /**
   * The AI-agent runs in this database, newest first, from the history
   * index's run index: every agent change on every document (any field),
   * grouped by `runId` (docs/history-index.md#agent-activity).
   */
  async agentRuns(request?: MindooAgentRunsRequest, options?: HistoryQueryOptions): Promise<MindooAgentRunsResult> {
    return historyAgentRuns(await this.historyQuerySource(), request, options);
  }

  /**
   * The read-only time-travel instance of this database at `asOf` (the
   * tenant's, so an instance the caller opened is shared). The last
   * {@link MAX_AS_OF_INSTANCES} are kept open; older ones this database
   * opened itself are closed, so a series of `asOf` queries does not pile
   * up materialized snapshots.
   */
  private async openAsOfInstance(
    asOf: MindooTimePoint,
    timeBasis: TimeBasis | undefined,
  ): Promise<MindooDB> {
    const cutoff = normalizeTimePoint(asOf, "asOf");
    const basis = normalizeTimeBasis(timeBasis);
    const key = `${cutoff}:${basis}`;
    const cached = this.asOfInstances.get(key);
    if (cached) {
      this.asOfInstances.delete(key);
      this.asOfInstances.set(key, cached);
      return cached.db;
    }
    const dbId = this.store.getId();
    const owned = !this.ownerTenant.hasOpenTimeTravelInstance(dbId, cutoff, basis);
    const db = await this.ownerTenant.openDB(dbId, { timeTravelDate: cutoff, timeBasis: basis });
    this.asOfInstances.set(key, { db, owned });
    while (this.asOfInstances.size > MAX_AS_OF_INSTANCES) {
      const [oldestKey, oldest] = this.asOfInstances.entries().next().value as [string, { db: MindooDB; owned: boolean }];
      this.asOfInstances.delete(oldestKey);
      if (oldest.owned) {
        const [oldCutoff, oldBasis] = oldestKey.split(":");
        await this.ownerTenant
          .closeDB(dbId, { timeTravelDate: Number(oldCutoff), timeBasis: oldBasis as TimeBasis })
          .catch((error) => this.logger.warn(`Closing asOf instance ${oldestKey} failed: ${error}`));
      }
    }
    return db;
  }

  getCachePrefix(): string {
    return this.cachePrefix ?? this.computeCachePrefix();
  }

  hasDirtyState(): boolean {
    return this.dirtyDocIds.size > 0 || this.cacheMetaDirty;
  }

  clearDirty(): void {
    if (this.flushHandledDirty) {
      // Follow-up of a flush that took its snapshot of the dirty state:
      // anything dirty now changed during the flush and must stay dirty.
      this.flushHandledDirty = false;
    } else {
      this.dirtyDocIds.clear();
      this.cacheMetaDirty = false;
    }
    // The sync eviction skips documents that are still dirty.
    this.evictCleanCachedDocsIfNeeded();
  }

  private markDocDirty(docId: string): void {
    this.dirtyDocIds.add(docId);
    this.cacheMetaDirty = true;
    this.cacheManager?.markDirty();
  }

  private getCachedDocument(docId: string): InternalDoc | null {
    const cached = this.docCache.get(docId) ?? null;
    if (!cached) {
      return null;
    }
    this.touchCachedDocument(docId, cached);
    return cached;
  }

  private touchCachedDocument(docId: string, internalDoc: InternalDoc): void {
    this.docCache.delete(docId);
    this.docCache.set(docId, internalDoc);
  }

  private async storeCachedDocument(internalDoc: InternalDoc): Promise<void> {
    this.touchCachedDocument(internalDoc.id, internalDoc);
    await this.evictCachedDocsIfNeeded(new Set([internalDoc.id]));
  }

  /**
   * Bring the in-memory L1 cache back under `maxCachedDocs` after a new
   * insert, performing flush-before-evict for any dirty entry that would
   * otherwise be dropped.
   *
   * Without flush-before-evict, an evicted dirty doc loses its in-memory
   * state before the periodic `CacheManager` flush has a chance to
   * persist it, forcing the next read to fall through to the expensive
   * full-materialization path. By writing the doc to L2 inline first, we
   * guarantee the next read can recover it via the cheap L2 read path
   * (Phase 1c) - either as a fresh hit (changeSeq matches) or as a
   * stale hit that only needs the missing deltas re-applied.
   *
   * If no `cacheManager` is attached (i.e. there is no L2 store
   * available), we fall back to the legacy behavior and just drop the
   * dirty marker - matching pre-Phase-1 semantics so embedders who
   * never opted into L2 see no behavior change.
   */
  private async evictCachedDocsIfNeeded(
    protectedDocIds?: Set<string>,
  ): Promise<void> {
    if (this.docCache.size <= this.maxCachedDocs) {
      return;
    }
    // One eviction pass at a time. Concurrent loads (prefetch windows load
    // ~32 documents in parallel) would otherwise all pick the same LRU
    // candidate while its flush is pending and persist it once each — up
    // to ~30 encrypted L2 writes per document during a full scan.
    const run = this.evictionQueue.then(() => this.evictCachedDocsNow(protectedDocIds));
    this.evictionQueue = run.catch(() => undefined);
    return run;
  }

  /** Serialized eviction pass (see {@link evictCachedDocsIfNeeded}). */
  private async evictCachedDocsNow(
    protectedDocIds?: Set<string>,
  ): Promise<void> {
    if (this.docCache.size <= this.maxCachedDocs) {
      return;
    }

    const store = this.cacheManager?.getStore() ?? null;
    const prefix = store ? this.getCachePrefix() : null;

    // Snapshot the iteration order to avoid surprises if a flush ever
    // re-touches a doc mid-loop. Map iteration in insertion order is the
    // LRU eviction order we want.
    const candidates: string[] = [];
    for (const docId of this.docCache.keys()) {
      candidates.push(docId);
    }

    let excess = this.docCache.size - this.maxCachedDocs;
    const evicted: string[] = [];
    for (const docId of candidates) {
      if (excess <= 0) break;
      if (protectedDocIds?.has(docId)) continue;
      evicted.push(docId);
      excess -= 1;
    }

    // A bulk change can leave hundreds of dirty documents over the limit:
    // their records are written together, not one by one.
    for (let at = 0; at < evicted.length; at += L2_FLUSH_BATCH_DOCS) {
      const part = evicted.slice(at, at + L2_FLUSH_BATCH_DOCS);
      if (store && prefix) {
        const dirty = part.filter((docId) => this.dirtyDocIds.has(docId) || this.flushingDocIds?.has(docId));
        try {
          await this.flushDirtyDocsToCache(store, prefix, dirty);
        } catch (e) {
          this.logger.warn(
            `Flush-before-evict failed for ${dirty.length} docs; dropping dirty markers without persisting: ${e}`,
          );
        }
      }
      for (const docId of part) {
        this.docCache.delete(docId);
        this.dirtyDocIds.delete(docId);
        this.flushingDocIds?.delete(docId);
      }
    }
  }

  /**
   * {@link flushDirtyDocToCache} for several documents with one cache write
   * per {@link L2_FLUSH_BATCH_BYTES}. If a write fails, its documents count as
   * having no record, so the next flush writes them in full.
   */
  private async flushDirtyDocsToCache(
    store: LocalCacheStore,
    prefix: string,
    docIds: Iterable<string>,
  ): Promise<number> {
    let written = 0;
    let records: LocalCacheRecord[] = [];
    let deletions: Array<{ type: string; id: string }> = [];
    let flushing: string[] = [];
    let bytes = 0;
    // Takes what flushDirtyDocToCache() writes and deletes, in memory.
    const collector = {
      put: async (type: string, id: string, value: Uint8Array) => {
        records.push({ type, id, value });
        bytes += value.byteLength;
      },
      delete: async (type: string, id: string) => {
        deletions.push({ type, id });
      },
    } as Pick<LocalCacheStore, "put" | "delete"> as LocalCacheStore;
    const write = async () => {
      const [currentRecords, currentDeletions, currentDocIds] = [records, deletions, flushing];
      [records, deletions, flushing, bytes] = [[], [], [], 0];
      try {
        await putCacheRecords(store, currentRecords);
      } catch (error) {
        for (const docId of currentDocIds) this.forgetL2Record(docId);
        throw error;
      }
      // Old deltas go only once the record that replaces them is written.
      for (const { type, id } of currentDeletions) {
        await store.delete(type, id).catch((e) => this.logger.warn(`Failed to delete L2 record ${id}: ${e}`));
      }
    };
    for (const docId of docIds) {
      const internal = this.docCache.get(docId);
      if (!internal) continue;
      flushing.push(docId);
      await this.flushDirtyDocToCache(collector, prefix, docId, internal);
      written++;
      if (bytes >= L2_FLUSH_BATCH_BYTES || flushing.length >= L2_FLUSH_BATCH_DOCS) await write();
    }
    if (flushing.length > 0) await write();
    return written;
  }

  /**
   * Synchronous eviction variant used after the periodic flush. It does no
   * L2 work, so documents that are still dirty (changed during that flush)
   * stay cached for the next one.
   */
  private evictCleanCachedDocsIfNeeded(protectedDocIds?: Set<string>): void {
    if (this.docCache.size <= this.maxCachedDocs) {
      return;
    }

    for (const [docId] of this.docCache) {
      if (this.docCache.size <= this.maxCachedDocs) {
        break;
      }
      if (protectedDocIds?.has(docId) || this.dirtyDocIds.has(docId) || this.flushingDocIds?.has(docId)) {
        continue;
      }
      this.docCache.delete(docId);
    }
  }

  /**
   * Flush dirty documents and metadata to the cache store.
   */
  async flushToCache(store: LocalCacheStore): Promise<number> {
    const prefix = this.getCachePrefix();
    let written = 0;

    // Take the dirty state as it is now. Documents that change while this
    // flush runs are the next flush's: iterating the live set instead would
    // follow a bulk import and reach the metadata (and the cursor) only once
    // the writes pause.
    const docIds = this.dirtyDocIds;
    this.dirtyDocIds = new Set();
    this.flushingDocIds = docIds;
    this.flushHandledDirty = true;
    try {
      written += await this.flushDirtyDocsToCache(store, prefix, docIds);

      await this.advanceCursorPastLocalWrites();

      // Write metadata: rows of changed documents when the cache store has a
      // doc-state table, otherwise the whole checkpoint. Both take the state
      // as it is before their first await, so what changes from here on is
      // the next flush's.
      this.cacheMetaDirty = false;
      const docStateTable = this.getDocStateTableFor(store);
      if (docStateTable) {
        await this.flushDocState(store, docStateTable, prefix);
      } else {
        const meta = this.exportMetadataCheckpoint();
        await store.put("db-meta", prefix, meta);
        this.docStateDirty.clear();
      }
      written++;
    } catch (error) {
      // Written again by the next flush.
      for (const docId of docIds) {
        if (this.docCache.has(docId)) this.dirtyDocIds.add(docId);
      }
      this.cacheMetaDirty = true;
      this.flushHandledDirty = false;
      throw error;
    } finally {
      this.flushingDocIds = null;
    }

    return written;
  }

  /**
   * Move {@link processedEntryCursor} past entries this instance wrote and
   * indexed itself.
   *
   * Local writes index their documents directly but leave the cursor where
   * the last {@link syncStoreChanges} put it, so the next sync (at the latest
   * on the next open) re-reads every local entry since then: after a bulk
   * import of a million documents, one full store scan. Here the cursor
   * walks forward over the entries right behind it as long as each one is a
   * local entry that is indexed already; the first other entry (from a pull,
   * another writer, or a local write that has not been indexed yet) stops
   * the walk and is left to the next sync.
   *
   * Runs inside the sync coalescing slot, so it never interleaves with a
   * sync run over the same cursor.
   */
  private async advanceCursorPastLocalWrites(): Promise<void> {
    if (
      this.locallyIndexedEntryIds.size === 0 ||
      this.isTimeTravelMode() ||
      this.sealedIngestDepth > 0 ||
      this.syncStoreChangesInFlight !== null ||
      !this.supportsCursorScan(this.store)
    ) {
      return;
    }
    const run = (async () => {
      // At most the entries written before this walk: during a bulk import
      // the writer keeps adding more, and a walk that followed it would hold
      // the flush (and the cursor) until the writes pause.
      let budget = this.locallyIndexedEntryIds.size;
      let cursor = this.processedEntryCursor;
      while (budget > 0) {
        const page = await this.store.scanEntriesSince!(cursor, Math.min(CURSOR_WALK_PAGE, budget));
        let blocked = false;
        for (const entry of page.entries) {
          if (!this.isIndexedLocalEntry(entry) || entry.receiptOrder === undefined) {
            blocked = true;
            break;
          }
          this.locallyIndexedEntryIds.delete(entry.id);
          this.locallyAppliedEntryIds.delete(entry.id);
          cursor = { receiptOrder: entry.receiptOrder, id: entry.id };
          budget--;
        }
        if (cursor !== this.processedEntryCursor) {
          // Kept page by page, so a long walk shows its progress.
          this.processedEntryCursor = cursor;
          this.cacheMetaDirty = true;
        }
        if (blocked || !page.hasMore || page.entries.length === 0) {
          break;
        }
      }
    })();
    this.syncStoreChangesInFlight = run.finally(() => {
      this.syncStoreChangesInFlight = null;
    });
    await this.syncStoreChangesInFlight;
  }

  /** Whether `entry` was written by this instance and its document indexed with it. */
  private isIndexedLocalEntry(entry: StoreEntryMetadata): boolean {
    if (!this.locallyIndexedEntryIds.has(entry.id)) {
      return false;
    }
    if (!this.index.has(entry.docId)) {
      return false;
    }
    if (!this.isDocumentReplayEntry(entry)) {
      return true;
    }
    return this.locallyAppliedEntryIds.has(entry.id);
  }

  /**
   * Serialize and persist a single document into the L2 cache store.
   *
   * Header format (v2):
   *   `{ version: 2, id, createdAt, lastModified, decryptionKeyId,
   *      isDeleted, changeSeq, automergeHeads }`
   *
   * `changeSeq` is read from the in-memory changefeed index so that on
   * the next open we can compare it against the live index entry and
   * decide whether the persisted Automerge state is up to date or needs
   * incremental delta application. `automergeHeads` snapshots
   * `Automerge.getHeads(doc)` so a future read can identify which entries
   * (if any) still need to be applied to bring the persisted doc current.
   *
   * Both fields are derived inline (no extra index lookups beyond the
   * O(1) index lookup) so this stays cheap to call from the periodic
   * flush as well as from the upcoming flush-before-evict path.
   */
  private async flushDirtyDocToCache(
    store: LocalCacheStore,
    prefix: string,
    docId: string,
    internal: InternalDoc,
  ): Promise<void> {
    const changeSeq = this.index.get(docId)?.changeSeq ?? 0;
    const automergeHeads = Automerge.getHeads(internal.doc);

    // Skip the Automerge.save + L2 write when the exact same state was
    // already flushed (docs marked dirty by a load rather than a change).
    const flushKey = `${changeSeq}:${automergeHeads.join(",")}`;
    if (
      this.lastFlushedDocState.get(docId) === flushKey &&
      !this.l2Chains.get(docId)?.compactDue
    ) {
      return;
    }

    const key = `${prefix}/${docId}`;
    const header = {
      version: DOC_CACHE_HEADER_VERSION,
      id: internal.id,
      createdAt: internal.createdAt,
      lastModified: internal.lastModified,
      decryptionKeyId: internal.decryptionKeyId,
      isDeleted: internal.isDeleted,
      awaitingWitness: internal.awaitingWitness ?? false,
      witnessed: internal.witnessed ?? false,
      changeSeq,
      indexLastModified: this.index.get(docId)?.lastModified ?? null,
      automergeHeads,
    };

    // Only the changes since the last flush, when the chain allows it.
    const chain = this.l2Chains.get(docId);
    const delta = chain ? this.l2DeltaFor(internal.doc, chain) : null;
    if (chain && delta) {
      const seq = chain.count + 1;
      await store.put(
        DOC_DELTA_CACHE_TYPE,
        `${key}#${seq}`,
        frameDocCacheRecord({ ...header, kind: "delta", gen: chain.gen, seq }, delta),
      );
      chain.count = seq;
      chain.deltaBytes += delta.byteLength;
      chain.heads = automergeHeads;
      this.setL2DeltaCount(docId, seq);
      this.rememberL2Record(docId, changeSeq, flushKey);
      return;
    }

    // Full record: a new base (new `gen`), then the old deltas are dropped.
    const amBinary = Automerge.save(internal.doc);
    const gen = newL2Gen();
    await store.put("doc", key, frameDocCacheRecord({ ...header, kind: "base", gen }, amBinary));
    const staleDeltas = this.l2DeltaCounts.get(docId) ?? 0;
    this.l2Chains.set(docId, {
      gen,
      heads: automergeHeads,
      count: 0,
      deltaBytes: 0,
      baseBytes: amBinary.byteLength,
    });
    this.setL2DeltaCount(docId, 0);
    this.rememberL2Record(docId, changeSeq, flushKey);
    await this.deleteL2Deltas(store, key, staleDeltas);
  }

  /**
   * The bytes to append to the L2 record chain of a document, or `null`
   * when a full record is due: small document, long or large chain, or the
   * document no longer contains the flushed heads (e.g. it was rebuilt).
   */
  private l2DeltaFor(
    doc: AutomergeTypes.Doc<MindooDocPayload>,
    chain: L2DeltaChain,
  ): Uint8Array | null {
    if (
      typeof Automerge.saveSince !== "function" ||
      typeof Automerge.hasHeads !== "function" ||
      chain.compactDue ||
      chain.baseBytes < L2_DELTA_MIN_BASE_BYTES ||
      chain.count >= L2_DELTA_MAX_COUNT
    ) {
      return null;
    }
    try {
      if (!Automerge.hasHeads(doc, chain.heads)) {
        return null;
      }
      const delta = Automerge.saveSince(doc, chain.heads);
      if (chain.deltaBytes + delta.byteLength > chain.baseBytes * L2_DELTA_MAX_BASE_RATIO) {
        return null;
      }
      return delta;
    } catch {
      return null;
    }
  }

  /** Persisted delta count of a document's L2 record (0 = none). */
  private setL2DeltaCount(docId: string, count: number): void {
    const previous = this.l2DeltaCounts.get(docId) ?? 0;
    if (previous === count) {
      return;
    }
    if (count > 0) {
      this.l2DeltaCounts.set(docId, count);
    } else {
      this.l2DeltaCounts.delete(docId);
    }
    this.docStateDirty.add(docId);
    this.cacheMetaDirty = true;
    this.cacheManager?.markDirty();
  }

  /** Best effort: drop deltas `1..count` of the record at `key`. */
  private async deleteL2Deltas(
    store: LocalCacheStore,
    key: string,
    count: number,
  ): Promise<void> {
    for (let seq = 1; seq <= count; seq++) {
      try {
        await store.delete(DOC_DELTA_CACHE_TYPE, `${key}#${seq}`);
      } catch (e) {
        this.logger.warn(`Failed to delete L2 delta ${key}#${seq}: ${e}`);
      }
    }
  }

  /**
   * Delete delta records the checkpoint does not list: left behind when a
   * crash hit between a full write and the deletion of the old deltas, when
   * the checkpoint was lost, or by a MindooDB version without deltas (which
   * rewrote the base and dropped `l2DeltaCounts`). Readers ignore them
   * anyway; this only frees the space. Best effort.
   */
  private async dropUnlistedL2Deltas(
    store: LocalCacheStore,
    docPrefix: string,
    baseKeys: string[],
  ): Promise<void> {
    try {
      const deltaKeys = await listCacheIds(store, DOC_DELTA_CACHE_TYPE, docPrefix);
      if (deltaKeys.length === 0) {
        return;
      }
      const bases = new Set(baseKeys.map((key) => key.slice(docPrefix.length)));
      for (const key of deltaKeys) {
        const rest = key.slice(docPrefix.length);
        const hash = rest.lastIndexOf("#");
        const docId = hash > 0 ? rest.slice(0, hash) : rest;
        const seq = hash > 0 ? Number(rest.slice(hash + 1)) : NaN;
        const listed = bases.has(docId) && Number.isInteger(seq) && seq >= 1 &&
          seq <= (this.l2DeltaCounts.get(docId) ?? 0);
        if (!listed) {
          await store.delete(DOC_DELTA_CACHE_TYPE, key);
        }
      }
    } catch (e) {
      this.logger.warn(`Cleaning up unlisted L2 deltas failed: ${e}`);
    }
  }

  /** Delete the L2 record of `docId` and its deltas; callers then {@link forgetL2Record}. */
  private async deleteL2Record(store: LocalCacheStore, docId: string): Promise<void> {
    const key = `${this.getCachePrefix()}/${docId}`;
    const deltas = this.l2DeltaCounts.get(docId) ?? 0;
    await store.delete("doc", key);
    await this.deleteL2Deltas(store, key, deltas);
  }

  /** The persisted deltas of the given documents' records, aligned with `docIds`. */
  private async readL2Deltas(
    store: LocalCacheStore,
    docIds: string[],
  ): Promise<Array<Array<Uint8Array | null>>> {
    const prefix = this.getCachePrefix();
    const keys: string[] = [];
    for (const docId of docIds) {
      const count = this.l2DeltaCounts.get(docId) ?? 0;
      for (let seq = 1; seq <= count; seq++) keys.push(`${prefix}/${docId}#${seq}`);
    }
    if (keys.length === 0) {
      return docIds.map(() => []);
    }
    let values: Array<Uint8Array | null>;
    try {
      values = await store.getMany(DOC_DELTA_CACHE_TYPE, keys);
    } catch (e) {
      // Without its deltas the base is an older, still consistent state.
      this.logger.warn(`Reading L2 deltas failed; using base records only: ${e}`);
      return docIds.map(() => []);
    }
    let offset = 0;
    return docIds.map((docId) => {
      const count = this.l2DeltaCounts.get(docId) ?? 0;
      const slice = values.slice(offset, offset + count);
      offset += count;
      return slice;
    });
  }

  /**
   * Record that the L2 cache holds `docId` at `changeSeq` (with the given
   * `changeSeq:automergeHeads` fingerprint). Marks the metadata checkpoint
   * dirty when the persisted per-doc changeSeq moved, so the next flush
   * carries it (flush-before-evict writes records outside a flush).
   */
  private rememberL2Record(
    docId: string,
    changeSeq: number,
    flushKey: string,
  ): void {
    this.lastFlushedDocState.set(docId, flushKey);
    if (this.l2RecordChangeSeqs.get(docId) !== changeSeq) {
      this.l2RecordChangeSeqs.set(docId, changeSeq);
      this.docStateDirty.add(docId);
      this.cacheMetaDirty = true;
      this.cacheManager?.markDirty();
    }
  }

  /** Forget everything known about the L2 record of `docId`. */
  private forgetL2Record(docId: string): void {
    this.lastFlushedDocState.delete(docId);
    this.l2Chains.delete(docId);
    this.setL2DeltaCount(docId, 0);
    if (this.l2RecordChangeSeqs.delete(docId)) {
      this.docStateDirty.add(docId);
      this.cacheMetaDirty = true;
      this.cacheManager?.markDirty();
    }
  }

  /**
   * The metadata checkpoint as a JSON-ready object. With `docStateRows` the
   * per-document parts (index, L2 bookkeeping) are left out because they are
   * stored as rows of a {@link DocStateTable}, and so is the automerge-hash
   * lookup, which is rebuilt per document from the store on demand (see
   * {@link ensureAutomergeDepsResolved}).
   */
  private buildMetadataCheckpoint(docStateRows: boolean): Record<string, unknown> {
    const checkpoint: Record<string, unknown> = {
      version: 2,
      processedEntryCursor: this.processedEntryCursor,
      nextChangeSeq: this.nextChangeSeq,
      changeFeedEpoch: this.changeFeedEpoch,
    };
    if (docStateRows) {
      checkpoint.docStateRows = true;
    } else {
      checkpoint.index = this.index.toArray();
      // Serialize automergeHashToEntryId: Map<string, Map<string,string>> -> nested object
      const hashMap: Record<string, Record<string, string>> = {};
      for (const [docId, inner] of this.automergeHashToEntryId) {
        hashMap[docId] = Object.fromEntries(inner);
      }
      checkpoint.automergeHashToEntryId = hashMap;
    }

    // Persisted sync scan cursors (sync-v5, phase 1). Additive field: older
    // readers ignore it, older checkpoints simply restore an empty map.
    if (this.syncScanCursors.size > 0) {
      checkpoint.syncScanCursors = Object.fromEntries(this.syncScanCursors);
    }

    // For stores without cursor scan, include processedEntryIds
    if (!this.supportsCursorScan(this.store)) {
      checkpoint.processedEntryIds = this.processedEntryIds;
    }

    // Additive field: older checkpoints restore an empty set (the next
    // syncStoreChanges then re-emits those local writes once, as before).
    if (this.locallyIndexedEntryIds.size > 0) {
      checkpoint.locallyIndexedEntryIds = Array.from(
        this.locallyIndexedEntryIds,
      );
    }

    // Additive field: older checkpoints restore an empty map, which makes
    // the warmer read each record header once (the previous behavior).
    if (!docStateRows && this.l2RecordChangeSeqs.size > 0) {
      checkpoint.l2RecordChangeSeqs = Object.fromEntries(
        this.l2RecordChangeSeqs,
      );
    }
    // The map above is complete only when it was complete on restore.
    if (this.l2RecordsTracked) {
      checkpoint.l2Tracked = true;
    }
    // Additive field: older readers ignore it and read v3 records not at all.
    if (!docStateRows && this.l2DeltaCounts.size > 0) {
      checkpoint.l2DeltaCounts = Object.fromEntries(this.l2DeltaCounts);
    }

    // Persist the KeyBag fingerprint observed at the last reconciliation
    // so the next restore can decide whether to skip the visibility
    // metadata scan. `null` is acceptable - older checkpoints simply
    // force one reconcile on the next startup.
    if (this.lastReconciledKeyBagFingerprint !== null) {
      checkpoint.keyBagFingerprint = this.lastReconciledKeyBagFingerprint;
    }

    // Persist the pending untrusted-author map (additive field). Written even
    // when empty: the field's PRESENCE marks the checkpoint as
    // author-trust-aware, so restore can distinguish it from a legacy
    // checkpoint that needs the one-time heal scan (see
    // reconcileAuthorTrustAtOpen).
    const pendingUntrusted: Record<string, string[]> = {};
    for (const [publicKey, docIds] of this.pendingUntrustedAuthors) {
      if (docIds.size > 0) {
        pendingUntrusted[publicKey] = Array.from(docIds);
      }
    }
    checkpoint.pendingUntrustedAuthors = pendingUntrusted;
    // Marks the checkpoint as written after the sealed-key author-trust fix
    // (see sealedTrustHealReemitPending). Only written once the re-emission
    // ran, so an interrupted session repeats it.
    if (!this.sealedTrustHealReemitPending) {
      checkpoint.sealedTrustHealReemitted = true;
    }
    if (!this.sealedFirstReadReemitPending) {
      checkpoint.sealedFirstReadReemitted = true;
    }
    // Marks the cached verdicts as judged with the group members at the
    // trusted time of each entry (see groupVerdictRejudgePending).
    if (!this.groupVerdictRejudgePending) {
      checkpoint.groupVerdictsAtTrustedTime = true;
    }
    if (!this.refusedDeletionRepairPending) {
      checkpoint.deletionsJudged = true;
    }

    // Persist the unreadable-document tally (additive field). Written even
    // when empty, for the same reason as above: the field's PRESENCE marks
    // the checkpoint as tally-aware, so restore can tell "nothing hidden"
    // apart from "written before this existed, count unknown".
    checkpoint.inaccessibleDocIds = Array.from(this.inaccessibleDocIds);

    // Persist the materialization quarantine log (additive field, no version
    // bump: a missing log restores as empty, which is exactly what the log was
    // before it was persisted at all — and bumping the version would force a
    // full metadata rebuild on every existing installation to gain nothing but
    // an audit trail).
    if (this.quarantineLog.size > 0) {
      checkpoint.quarantineLog = Object.fromEntries(this.quarantineLog);
    }

    return checkpoint;
  }

  private exportMetadataCheckpoint(): Uint8Array {
    return new TextEncoder().encode(
      JSON.stringify(this.buildMetadataCheckpoint(false)),
    );
  }

  /** The doc-state row of `docId`, or `null` when it has no index entry. */
  private buildDocStateRow(docId: string): DocStateRow | null {
    const entry = this.index.get(docId);
    if (!entry) {
      return null;
    }
    return {
      docId,
      changeSeq: entry.changeSeq,
      lastModified: entry.lastModified,
      isDeleted: entry.isDeleted,
      decryptionKeyId: entry.decryptionKeyId,
      accessState: entry.accessState,
      awaitingWitness: entry.awaitingWitness,
      witnessed: entry.witnessed,
      l2ChangeSeq: this.l2RecordChangeSeqs.get(docId) ?? null,
      l2DeltaCount: this.l2DeltaCounts.get(docId) ?? 0,
    };
  }

  /**
   * Persist the metadata through a {@link DocStateTable}: the small rest of
   * the checkpoint plus the rows of documents that changed since the last
   * flush, in one transaction. O(changes) instead of O(documents).
   */
  private async flushDocState(
    store: LocalCacheStore,
    table: DocStateTable,
    prefix: string,
  ): Promise<void> {
    const replaceAll = this.docStateReplaceAll;
    const dirty = this.docStateDirty;
    this.docStateDirty = new Set();
    this.docStateReplaceAll = false;
    const upserts: DocStateRow[] = [];
    const deletes: string[] = [];
    try {
      if (replaceAll) {
        for (const entry of this.index.values()) {
          upserts.push(this.buildDocStateRow(entry.docId)!);
        }
      } else {
        for (const docId of dirty) {
          const row = this.buildDocStateRow(docId);
          if (row) {
            upserts.push(row);
          } else {
            deletes.push(docId);
          }
        }
      }
      // Every so often all rows also go into one packed snapshot: an open
      // reads it instead of a row per document (see readSnapshot).
      let snapshot: DocStateRow[] | undefined;
      if (table.wantsSnapshot?.(prefix, this.index.size)) {
        snapshot = replaceAll ? upserts : [];
        if (!replaceAll) {
          for (const entry of this.index.values()) {
            snapshot.push(this.buildDocStateRow(entry.docId)!);
          }
        }
      }
      const meta = this.buildMetadataCheckpoint(true);
      meta.stamp = generateRandomUuid();
      if (replaceAll) {
        this.docStateCursorLimit = undefined;
      } else {
        const stored = await table.readMeta(prefix);
        const other = stored ? (JSON.parse(stored) as Record<string, any>) : null;
        if (other && (other.stamp ?? null) !== this.docStateStamp) {
          const theirs = (other.processedEntryCursor ?? null) as StoreScanCursor | null;
          const limit = this.docStateCursorLimit;
          if (limit === undefined || (limit && (theirs?.receiptOrder ?? 0) < limit.receiptOrder)) {
            this.docStateCursorLimit = theirs;
          }
        }
        const limit = this.docStateCursorLimit;
        const own = meta.processedEntryCursor as StoreScanCursor | null;
        if (limit !== undefined && own && (limit?.receiptOrder ?? 0) < own.receiptOrder) {
          meta.processedEntryCursor = limit;
        }
      }
      const metaJson = JSON.stringify(meta);
      await table.write(prefix, { metaJson, upserts, deletes, replaceAll, ...(snapshot ? { snapshot } : {}) });
      this.docStateStamp = meta.stamp as string;
    } catch (error) {
      // Written again by the next flush.
      for (const docId of dirty) {
        this.docStateDirty.add(docId);
      }
      this.docStateReplaceAll = this.docStateReplaceAll || replaceAll;
      throw error;
    }
    if (this.docStateLegacyMetaPresent) {
      // A checkpoint left from the "checkpoint" backend would be restored
      // instead of the rows (it counts as newer, see restoreFromCache).
      await store.delete("db-meta", prefix);
      this.docStateLegacyMetaPresent = false;
    }
  }

  /**
   * The doc-state table for this database's metadata, or `null` for the
   * `db-meta` checkpoint. Stores without cursor scan keep the checkpoint:
   * their processed-entry list is part of it.
   */
  private getDocStateTableFor(store: LocalCacheStore): DocStateTable | null {
    // Time-travel snapshots keep the checkpoint too: the tenant lists and
    // purges their caches by record type.
    if (!this.supportsCursorScan(this.store) || this.isTimeTravelMode()) {
      return null;
    }
    return getDocStateTable(store);
  }

  /** Read every doc-state row of this database, in changefeed order. */
  private async readAllDocStateRows(
    table: DocStateTable,
    prefix: string,
  ): Promise<DocStateRow[]> {
    const rows: DocStateRow[] = [];
    let after: { changeSeq: number; docId: string } | null = null;
    for (;;) {
      const page = await table.readRows(prefix, after, DOC_STATE_READ_PAGE);
      pushAll(rows, page);
      if (page.length < DOC_STATE_READ_PAGE) {
        return rows;
      }
      const last = page[page.length - 1];
      after = { changeSeq: last.changeSeq, docId: last.docId };
    }
  }

  /**
   * Attempt to restore state from cache. Returns true on success.
   */
  async restoreFromCache(store: LocalCacheStore): Promise<boolean> {
    const prefix = this.getCachePrefix();

    try {
      // 1. Load metadata checkpoint. With a doc-state table, a `db-meta`
      // checkpoint is newer than the rows (the first row flush deletes it):
      // restore it and write all rows on the next flush.
      const docStateTable = this.getDocStateTableFor(store);
      const metaBytes = await store.get("db-meta", prefix);
      let checkpoint: Record<string, any>;
      let docStateRows: DocStateRow[] | null = null;
      if (metaBytes) {
        checkpoint = JSON.parse(new TextDecoder().decode(metaBytes));
        this.docStateReplaceAll = true;
        this.docStateLegacyMetaPresent = true;
      } else {
        const metaJson = docStateTable
          ? await docStateTable.readMeta(prefix)
          : null;
        if (!metaJson) {
          this.logger.debug("No cache metadata found, will do full rebuild");
          return false;
        }
        checkpoint = JSON.parse(metaJson);
        this.docStateStamp = typeof checkpoint.stamp === "string" ? checkpoint.stamp : null;
        this.docStateCursorLimit = undefined;
        docStateRows =
          (await docStateTable!.readSnapshot?.(prefix)) ??
          (await this.readAllDocStateRows(docStateTable!, prefix));
        this.docStateReplaceAll = false;
        this.docStateLegacyMetaPresent = false;
        if (docStateTable!.wantsSnapshot?.(prefix, docStateRows.length)) {
          // Many rows were written since the packed snapshot (or there is
          // none): every open reads them one by one. Flush soon, which packs
          // them, instead of waiting for the next change.
          this.cacheMetaDirty = true;
          this.cacheManager?.markDirty();
        }
      }
      this.docStateDirty.clear();
      if (checkpoint.version !== 2) {
        this.logger.warn(
          `Unknown cache version ${checkpoint.version}, ignoring cache`,
        );
        return false;
      }

      // 2. Restore metadata
      this.processedEntryCursor = checkpoint.processedEntryCursor ?? null;
      const restoredIndex: DocumentIndexEntry[] = docStateRows
        ? docStateRows.map((row) => ({
            docId: row.docId,
            changeSeq: row.changeSeq,
            lastModified: row.lastModified,
            isDeleted: row.isDeleted,
            decryptionKeyId: row.decryptionKeyId,
            accessState: row.accessState,
            awaitingWitness: row.awaitingWitness,
            witnessed: row.witnessed,
          }))
        : (checkpoint.index ?? []);
      this.nextChangeSeq = checkpoint.nextChangeSeq ?? 1;
      if (checkpoint.processedEntryIds) {
        this.processedEntryIds = checkpoint.processedEntryIds;
      }
      this.locallyAppliedEntryIds.clear();
      this.locallyIndexedEntryIds = new Set(
        Array.isArray(checkpoint.locallyIndexedEntryIds)
          ? checkpoint.locallyIndexedEntryIds.filter(
              (id: unknown): id is string => typeof id === "string",
            )
          : [],
      );
      this.l2RecordChangeSeqs.clear();
      this.l2RecordsTracked = checkpoint.l2Tracked === true;
      if (
        checkpoint.l2RecordChangeSeqs &&
        typeof checkpoint.l2RecordChangeSeqs === "object"
      ) {
        for (const [docId, changeSeq] of Object.entries(
          checkpoint.l2RecordChangeSeqs as Record<string, unknown>,
        )) {
          if (typeof changeSeq === "number") {
            this.l2RecordChangeSeqs.set(docId, changeSeq);
          }
        }
      }
      this.l2DeltaCounts.clear();
      this.l2Chains.clear();
      if (docStateRows) {
        for (const row of docStateRows) {
          if (row.l2ChangeSeq !== null) {
            this.l2RecordChangeSeqs.set(row.docId, row.l2ChangeSeq);
          }
          if (row.l2DeltaCount > 0) {
            this.l2DeltaCounts.set(
              row.docId,
              Math.min(row.l2DeltaCount, L2_DELTA_MAX_COUNT),
            );
          }
        }
      }
      if (checkpoint.l2DeltaCounts && typeof checkpoint.l2DeltaCounts === "object") {
        for (const [docId, count] of Object.entries(
          checkpoint.l2DeltaCounts as Record<string, unknown>,
        )) {
          if (typeof count === "number" && Number.isInteger(count) && count > 0) {
            this.l2DeltaCounts.set(docId, Math.min(count, L2_DELTA_MAX_COUNT));
          }
        }
      }
      this.lastReconciledKeyBagFingerprint =
        typeof checkpoint.keyBagFingerprint === "string"
          ? checkpoint.keyBagFingerprint
          : null;
      // Pending untrusted-author map. A checkpoint written before this field
      // existed may hide entries that were silently skipped because their
      // author was unknown at the time - flag it for the one-time heal scan.
      this.pendingUntrustedAuthors.clear();
      if (
        checkpoint.pendingUntrustedAuthors &&
        typeof checkpoint.pendingUntrustedAuthors === "object"
      ) {
        this.legacyCheckpointNeedsAuthorTrustScan = false;
        for (const [publicKey, docIds] of Object.entries(
          checkpoint.pendingUntrustedAuthors as Record<string, unknown>,
        )) {
          if (!Array.isArray(docIds)) continue;
          const validIds = docIds.filter(
            (id): id is string => typeof id === "string",
          );
          if (validIds.length > 0) {
            this.pendingUntrustedAuthors.set(publicKey, new Set(validIds));
          }
        }
      } else {
        this.legacyCheckpointNeedsAuthorTrustScan = true;
      }
      this.sealedTrustHealReemitPending = checkpoint.sealedTrustHealReemitted !== true;
      this.sealedFirstReadReemitPending = checkpoint.sealedFirstReadReemitted !== true;
      this.groupVerdictRejudgePending = checkpoint.groupVerdictsAtTrustedTime !== true;
      this.refusedDeletionRepairPending = checkpoint.deletionsJudged !== true;
      // Unreadable-document tally. Missing field means the checkpoint predates
      // it: the count would otherwise stay at zero for as long as the KeyBag
      // is unchanged, because that is exactly when the visibility scan is
      // skipped. Force one scan instead.
      this.inaccessibleDocIds.clear();
      if (Array.isArray(checkpoint.inaccessibleDocIds)) {
        this.legacyCheckpointNeedsVisibilityTally = false;
        for (const docId of checkpoint.inaccessibleDocIds) {
          if (typeof docId === "string") {
            this.inaccessibleDocIds.add(docId);
          }
        }
      } else {
        this.legacyCheckpointNeedsVisibilityTally = true;
      }
      // Materialization quarantine log. Absent in checkpoints written before it
      // was persisted, and absent whenever nothing is quarantined — both mean
      // an empty log, and no heal flag is needed: the next materialization of
      // an affected document re-derives its verdict anyway.
      this.quarantineLog.clear();
      if (
        checkpoint.quarantineLog &&
        typeof checkpoint.quarantineLog === "object"
      ) {
        for (const [docId, records] of Object.entries(
          checkpoint.quarantineLog as Record<string, unknown>,
        )) {
          if (!Array.isArray(records)) continue;
          const valid = records
            .filter((rec): rec is QuarantineRecord =>
              Boolean(
                rec &&
                  typeof rec === "object" &&
                  typeof (rec as QuarantineRecord).entryId === "string" &&
                  typeof (rec as QuarantineRecord).reason === "string",
              ),
            )
            // Re-apply the caps on read: this file is on disk and may have been
            // written by a build with different limits.
            .slice(0, MAX_QUARANTINE_RECORDS_PER_DOC);
          if (valid.length === 0) continue;
          if (this.quarantineLog.size >= MAX_QUARANTINE_DOCS) break;
          this.quarantineLog.set(docId, valid);
        }
      }
      this.syncScanCursors.clear();
      if (
        checkpoint.syncScanCursors &&
        typeof checkpoint.syncScanCursors === "object"
      ) {
        for (const [key, value] of Object.entries(
          checkpoint.syncScanCursors as Record<
            string,
            {
              sourceEpoch?: unknown;
              targetEpoch?: unknown;
              cursor?: { receiptOrder?: unknown; id?: unknown };
            }
          >,
        )) {
          if (
            typeof value?.sourceEpoch === "string" &&
            typeof value?.targetEpoch === "string" &&
            typeof value?.cursor?.receiptOrder === "number" &&
            typeof value?.cursor?.id === "string"
          ) {
            this.syncScanCursors.set(key, {
              sourceEpoch: value.sourceEpoch,
              targetEpoch: value.targetEpoch,
              cursor: {
                receiptOrder: value.cursor.receiptOrder,
                id: value.cursor.id,
              },
            });
          }
        }
      }
      // Normalize entries of older checkpoints, then load the index.
      for (let i = 0; i < restoredIndex.length; i++) {
        const entry = restoredIndex[i];
        if (typeof entry.changeSeq !== "number") {
          entry.changeSeq = i + 1;
        }
        if (!entry.decryptionKeyId) {
          entry.decryptionKeyId = "default";
        }
        if (!entry.accessState) {
          entry.accessState = "visible";
        }
        if (typeof entry.awaitingWitness !== "boolean") {
          // Caches written before the witness-aware flag: treat as not awaiting.
          entry.awaitingWitness = false;
        }
        if (typeof entry.witnessed !== "boolean") {
          // Caches written before the witness-aware flag: treat as not witnessed.
          entry.witnessed = false;
        }
      }
      this.index.load(restoredIndex);
      // New changes must sort after every restored entry.
      if (this.nextChangeSeq <= this.index.maxSlotSeq) {
        this.nextChangeSeq = this.index.maxSlotSeq + 1;
      }
      // A checkpoint without an epoch predates epochs: its cursors (held by
      // views, summaries, filing indexes) cannot be trusted, give it a new one.
      this.changeFeedEpoch =
        typeof checkpoint.changeFeedEpoch === "string" && checkpoint.changeFeedEpoch
          ? checkpoint.changeFeedEpoch
          : generateRandomUuid();
      // The previous process may have handed out sequence numbers after this
      // checkpoint was written (and a view may have persisted a cursor past
      // it, e.g. a tab closed between the view flush and this one). Never
      // hand them out again: entries replayed from the store would otherwise
      // get numbers at or below such a cursor and be skipped by it.
      this.nextChangeSeq += CHANGE_SEQ_RESTORE_JUMP;
      this.cacheMetaDirty = true;

      // Restore automergeHashToEntryId
      if (checkpoint.automergeHashToEntryId) {
        this.automergeHashToEntryId.clear();
        for (const [docId, inner] of Object.entries(
          checkpoint.automergeHashToEntryId as Record<
            string,
            Record<string, string>
          >,
        )) {
          this.automergeHashToEntryId.set(
            docId,
            new Map(Object.entries(inner)),
          );
        }
      }
      // Local writes the restored lookup shows as applied (see isIndexedLocalEntry).
      for (const entryId of this.locallyIndexedEntryIds) {
        const parsed = parseDocEntryId(entryId);
        if (parsed && this.automergeHashToEntryId.get(parsed.docId)?.get(parsed.automergeHash) === entryId) {
          this.locallyAppliedEntryIds.add(entryId);
        }
      }

      // 3. Load cached documents
      // Only this database's records (stores with sorted keys list them
      // without reading the ids of every other database).
      const docPrefix = `${prefix}/`;
      const allOwnedKeys = await listCacheIds(store, "doc", docPrefix);

      // The persisted per-doc L2 state must not outlive its record (a
      // record lost outside this instance would otherwise be skipped by the
      // warmer forever).
      if (this.l2RecordChangeSeqs.size > 0) {
        const ownedDocIds = new Set(
          allOwnedKeys.map((key) => key.slice(docPrefix.length)),
        );
        for (const docId of Array.from(this.l2RecordChangeSeqs.keys())) {
          if (!ownedDocIds.has(docId)) {
            this.forgetL2Record(docId);
          }
        }
      }
      if (this.l2DeltaCounts.size > 0) {
        const ownedDocIds = new Set(
          allOwnedKeys.map((key) => key.slice(docPrefix.length)),
        );
        for (const docId of Array.from(this.l2DeltaCounts.keys())) {
          if (!ownedDocIds.has(docId)) {
            this.setL2DeltaCount(docId, 0);
          }
        }
      }
      await this.dropUnlistedL2Deltas(store, docPrefix, allOwnedKeys);

      if (this.restoreToL2) {
        // L2-only restore: leave L1 empty; let lazy reads via
        // tryLoadFromL2 promote individual docs as they are needed. We
        // still log how many records are sitting in L2 so operators can
        // sanity-check cache size.
        this.logger.info(
          `restoreToL2 enabled for ${prefix}: deferring L1 fill; ${allOwnedKeys.length} cached document records will load lazily on demand`,
        );
        return true;
      }

      // Eager restore mode (default): bulk-load doc records via the
      // batched getMany API. This avoids N independent IndexedDB
      // transactions for N docs while preserving exactly the legacy
      // semantics (capped by `cacheRestoreLimit`, populates L1). The
      // batch size is bounded by `cacheRestoreBatchSize` so that the
      // transient encrypted+decrypted byte buffers held in memory at
      // any one time stay predictable - see
      // `DocumentCacheConfig.restoreBatchSize`.
      const targetKeys = allOwnedKeys.slice(0, this.cacheRestoreLimit);
      let restoredDocs = 0;
      let skippedLegacyDocs = 0;

      for (
        let offset = 0;
        offset < targetKeys.length;
        offset += this.cacheRestoreBatchSize
      ) {
        if (restoredDocs >= this.cacheRestoreLimit) {
          break;
        }
        const batch = targetKeys.slice(
          offset,
          offset + this.cacheRestoreBatchSize,
        );
        const batchValues = await store.getMany("doc", batch);
        const batchDeltas = await this.readL2Deltas(
          store,
          batch.map((key) => key.slice(docPrefix.length)),
        );

        for (let i = 0; i < batch.length; i++) {
          if (restoredDocs >= this.cacheRestoreLimit) {
            break;
          }
          const docBytes = batchValues[i];
          if (!docBytes) continue;

          try {
            const deserialized = this.deserializeDoc(docBytes, batchDeltas[i]);
            if (deserialized === null) {
              skippedLegacyDocs++;
              continue;
            }
            // Defence-in-depth: an L2 record holds the decrypted Automerge
            // state. If the current KeyBag can no longer resolve the doc's
            // key (e.g. the user lost access between sessions) we evict
            // both the L2 record and any L1 entry instead of restoring
            // plaintext into memory. The post-restore call to
            // `reconcileKeyVisibility` will then flip the index entry to
            // `"inaccessible"` so future reads behave correctly.
            const canRead = await this.tenant.hasDecryptionKey(
              deserialized.internal.decryptionKeyId,
            );
            if (!canRead) {
              const docId = batch[i].slice(docPrefix.length);
              await this.deleteL2Record(store, docId);
              this.docCache.delete(docId);
              this.forgetL2Record(docId);
              continue;
            }
            // Of another state than the index has: nothing re-applies entries
            // before the restored cursor to L1, so the first read decides
            // (see tryLoadFromL2) which ones the record lacks.
            if (!this.matchesIndex(deserialized)) continue;
            this.adoptL2Chain(deserialized);
            // Legacy checkpoints lack the per-doc L2 state; the header
            // just read provides it for free.
            if (!this.l2RecordChangeSeqs.has(deserialized.internal.id)) {
              this.rememberL2Record(
                deserialized.internal.id,
                deserialized.persistedChangeSeq,
                `${deserialized.persistedChangeSeq}:${deserialized.persistedHeads.join(",")}`,
              );
            }
            await this.storeCachedDocument(deserialized.internal);
            restoredDocs++;
          } catch (e) {
            const docId = batch[i].slice(docPrefix.length);
            this.logger.warn(
              `Failed to restore cached doc ${docId}, will reload from store: ${e}`,
            );
          }
        }
      }
      if (skippedLegacyDocs > 0) {
        this.logger.info(
          `Skipped ${skippedLegacyDocs} legacy (v1) cached documents during restore; they will be re-flushed in v2 format on next access.`,
        );
      }
      this.logger.info(
        `Restored ${restoredDocs} cached documents for ${this.store.getId()}`,
      );

      this.logger.info(
        `Restored ${restoredDocs} documents from cache for ${prefix}`,
      );
      return true;
    } catch (e) {
      this.logger.warn(`Cache restore failed, will do full rebuild: ${e}`);
      return false;
    }
  }

  /**
   * Decode a persisted L2 document cache record.
   *
   * Returns `null` for legacy (v1) records - they predate the
   * `changeSeq + automergeHeads` freshness sentinels and so cannot
   * participate in the L2 read-path freshness check; callers should
   * fall back to the normal materialization path when they encounter
   * one. Throws on truly malformed records (caught by callers).
   */
  /** Split an L2 record into its JSON header and the Automerge binary. */
  private parseDocCacheRecord(value: Uint8Array): {
    header: Record<string, any>;
    amBinary: Uint8Array;
  } {
    const view = new DataView(value.buffer, value.byteOffset, value.byteLength);
    const headerLen = view.getUint32(0, false);
    const headerBytes = value.slice(4, 4 + headerLen);
    return {
      header: JSON.parse(new TextDecoder().decode(headerBytes)),
      amBinary: value.slice(4 + headerLen),
    };
  }

  private deserializeDoc(
    value: Uint8Array,
    deltas: Array<Uint8Array | null> = [],
  ): DeserializedCachedDoc | null {
    const { header: baseHeader, amBinary } = this.parseDocCacheRecord(value);

    if (!READABLE_DOC_CACHE_HEADER_VERSIONS.has(baseHeader.version)) {
      // v1 records (no `version`) and unknown future versions: skip
      // gracefully so they get re-flushed with the current header on
      // the next dirty cycle.
      return null;
    }

    // Deltas of this base, in order; the first missing, foreign or
    // unreadable one ends the chain (a crash may have cut it short).
    let header = baseHeader;
    const gen = typeof baseHeader.gen === "string" ? baseHeader.gen : null;
    const parsed: Array<{ header: Record<string, any>; amBinary: Uint8Array }> = [];
    if (gen) {
      for (const bytes of deltas) {
        if (!bytes) break;
        let delta: { header: Record<string, any>; amBinary: Uint8Array };
        try {
          delta = this.parseDocCacheRecord(bytes);
        } catch {
          break;
        }
        if (
          delta.header.kind !== "delta" ||
          delta.header.gen !== gen ||
          delta.header.seq !== parsed.length + 1 ||
          !READABLE_DOC_CACHE_HEADER_VERSIONS.has(delta.header.version)
        ) {
          break;
        }
        parsed.push(delta);
      }
    }

    // Base and deltas in one Automerge.load (a saved document followed by
    // change chunks): faster than loadIncremental, which on large texts
    // costs about as much again as the load itself. If that fails, load the
    // base and apply the deltas one by one, keeping the last state that
    // loaded.
    let doc: AutomergeTypes.Doc<MindooDocPayload> | null = null;
    let applied = 0;
    if (parsed.length > 0) {
      try {
        const joined = new Uint8Array(
          amBinary.byteLength + parsed.reduce((n, d) => n + d.amBinary.byteLength, 0),
        );
        joined.set(amBinary, 0);
        let offset = amBinary.byteLength;
        for (const d of parsed) {
          joined.set(d.amBinary, offset);
          offset += d.amBinary.byteLength;
        }
        doc = Automerge.load<MindooDocPayload>(joined);
        applied = parsed.length;
      } catch {
        doc = null;
      }
    }
    if (!doc) {
      doc = Automerge.load<MindooDocPayload>(amBinary);
      if (applied === 0) {
        for (const d of parsed) {
          try {
            if (d.amBinary.byteLength > 0) {
              doc = Automerge.loadIncremental(doc, d.amBinary);
            }
            applied++;
          } catch {
            break;
          }
        }
      }
    }
    let deltaBytes = 0;
    for (let i = 0; i < applied; i++) deltaBytes += parsed[i].amBinary.byteLength;
    if (applied > 0) {
      header = parsed[applied - 1].header;
      // The heads the last delta records must be what loaded.
      const heads = Automerge.getHeads(doc);
      if (
        !Array.isArray(header.automergeHeads) ||
        header.automergeHeads.length !== heads.length ||
        !header.automergeHeads.every((h: string) => heads.includes(h))
      ) {
        throw new Error("L2 delta chain does not reach the heads it records");
      }
    }

    const internal: InternalDoc = {
      id: header.id,
      doc,
      createdAt: header.createdAt,
      lastModified: header.lastModified,
      decryptionKeyId: header.decryptionKeyId,
      isDeleted: header.isDeleted,
      awaitingWitness:
        typeof header.awaitingWitness === "boolean"
          ? header.awaitingWitness
          : false,
      witnessed:
        typeof header.witnessed === "boolean" ? header.witnessed : false,
    };

    return {
      internal,
      persistedChangeSeq:
        typeof header.changeSeq === "number" ? header.changeSeq : 0,
      persistedIndexLastModified:
        typeof header.indexLastModified === "number" ? header.indexLastModified : null,
      persistedHeads: Array.isArray(header.automergeHeads)
        ? header.automergeHeads
        : [],
      chain: gen
        ? {
            gen,
            heads: Automerge.getHeads(doc),
            count: applied,
            deltaBytes,
            baseBytes: amBinary.byteLength,
            compactDue: applied > 0,
          }
        : null,
    };
  }

  /**
   * Whether an L2 record is of the state the index has. The changeSeq alone
   * does not tell: several objects of one tenant (each app of a host has its
   * own) write the same cache, each with its own numbering, so equal numbers
   * may stand for different states.
   */
  private matchesIndex(record: DeserializedCachedDoc): boolean {
    const entry = this.index.get(record.internal.id);
    return (
      entry !== undefined &&
      entry.changeSeq === record.persistedChangeSeq &&
      (record.persistedIndexLastModified === null ||
        entry.lastModified === record.persistedIndexLastModified)
    );
  }

  /**
   * Continue the L2 record chain just read: the next flush appends to it
   * (deltas past the ones that applied are overwritten, not read), or, when
   * it had deltas, compacts it into a full record.
   */
  private adoptL2Chain(deserialized: DeserializedCachedDoc): void {
    const docId = deserialized.internal.id;
    if (deserialized.chain) {
      this.l2Chains.set(docId, deserialized.chain);
      this.setL2DeltaCount(docId, deserialized.chain.count);
      if (deserialized.chain.compactDue) {
        // Rewrite in full on the next flush (see L2DeltaChain.compactDue).
        this.markDocDirty(docId);
      }
    } else {
      this.l2Chains.delete(docId);
      this.setL2DeltaCount(docId, 0);
    }
  }

  /**
   * Get or import a CryptoKey for signature verification, with caching.
   * This avoids re-importing the same public key multiple times.
   *
   * Trust is evaluated at `trustedTime` when provided (grant membership in the
   * directory node covering that time, or the tenant admin key). Callers that
   * omit it keep the historical HEAD check via `validatePublicSigningKey`.
   */
  /** Entry signature check that knows this database (join-request trust, docs/invitations.md). */
  private verifyEntrySignatureForDb(entry: StoreEntryMetadata, encryptedData: Uint8Array): Promise<boolean> {
    return this.tenant.verifyEntrySignature(entry, encryptedData, { dbId: this.store.getId() });
  }

  /**
   * The verify key for an entry a guest ticket wrote (docs/accesscontrol.md
   * §6.14), or null when it is not one: a ticket key is no grant key, so it is
   * trusted only for the ticket's deliveries in its database.
   */
  private async guestTicketVerifyKey(entry: StoreEntryMetadata): Promise<CryptoKey | null> {
    try {
      const directory = (await this.tenant.openDirectory()) as {
        isGuestTicketEntry?: (e: StoreEntryMetadata, dbId: string) => Promise<boolean>;
      };
      if (typeof directory.isGuestTicketEntry !== "function") return null;
      if (!(await directory.isGuestTicketEntry(entry, this.store.getId()))) return null;
      const subtle = this.tenant.getCryptoAdapter().getSubtle();
      return await subtle.importKey("spki", this.tenant.pemToArrayBuffer(entry.createdByPublicKey), { name: "Ed25519" }, false, ["verify"]);
    } catch {
      return null;
    }
  }

  private async getOrImportPublicKey(
    publicKey: string,
    trustedTime?: number,
  ): Promise<CryptoKey | null> {
    const directory = await this.tenant.openDirectory();
    let isTrusted = false;
    if (
      trustedTime !== undefined &&
      typeof directory.getDirectoryStateAt === "function"
    ) {
      const node = await directory.getDirectoryStateAt(trustedTime);
      isTrusted =
        !!grantForSigningKey(node, publicKey) ||
        publicKey === this.getAdminPublicKey() ||
        // A delegated admin key (§6.13) is trusted while its window covers
        // the entry's time (a provisional entry is judged now).
        (await this.tenant.isAdminSigningKeyAt(
          publicKey,
          trustedTime >= Number.MAX_SAFE_INTEGER ? semanticNow() : trustedTime,
        ));
      // A device its person certified (docs/userkeys.md §9.6).
      if (!isTrusted && typeof directory.resolveSignerToGrant === "function") {
        isTrusted = !!(await directory.resolveSignerToGrant(publicKey, trustedTime));
      }
    } else {
      isTrusted = await directory.validatePublicSigningKey(publicKey);
    }
    if (!isTrusted && this.store.getId() === JOIN_REQUESTS_DB_ID) {
      isTrusted = await (this.tenant as BaseMindooTenant).isJoinRequestServerKey(publicKey);
    }
    if (!isTrusted) {
      this.logger.warn(`Public key not trusted: ${publicKey}`);
      return null;
    }

    const cached = this.publicKeyCache.get(publicKey);
    if (cached) return cached;

    const subtle = this.tenant.getCryptoAdapter().getSubtle();
    const publicKeyBuffer = this.tenant.pemToArrayBuffer(publicKey);

    const cryptoKey = await subtle.importKey(
      "spki",
      publicKeyBuffer,
      {
        name: "Ed25519",
      },
      false,
      ["verify"],
    );

    this.publicKeyCache.set(publicKey, cryptoKey);
    return cryptoKey;
  }

  /**
   * Remember that entries of `publicKey` were skipped for `docId` because the
   * key is not (yet) trusted by the tenant directory. The record is persisted
   * in the metadata checkpoint and consumed by {@link reconcileAuthorTrust}
   * once the directory later trusts the key (e.g. a grantaccess document
   * arrived on a delayed directory sync), so the skipped entries get
   * re-materialized instead of staying invisible forever.
   */
  private recordPendingUntrustedAuthor(publicKey: string, docId: string): void {
    let docIds = this.pendingUntrustedAuthors.get(publicKey);
    if (!docIds) {
      docIds = new Set();
      this.pendingUntrustedAuthors.set(publicKey, docIds);
    }
    if (docIds.has(docId)) {
      return;
    }
    docIds.add(docId);
    this.logger.info(
      `Recorded pending untrusted author for doc ${docId}: entries skipped until the directory trusts the key`,
    );
    this.cacheMetaDirty = true;
    this.cacheManager?.markDirty();
  }

  /**
   * Compute the author's metadata-binding signature for a new entry (audit
   * finding #5). The signature covers the canonical, versioned, length-prefixed
   * metadata layout (see crypto/EntrySignature.ts) rather than only the
   * ciphertext, so the cleartext metadata cannot be tampered with after signing.
   * Uses the supplied custom signing key when present, otherwise the current
   * user's signing key.
   */
  private async computeEntryMetadataSignature(
    meta: Pick<
      StoreEntryMetadata,
      | "entryType"
      | "id"
      | "docId"
      | "decryptionKeyId"
      | "createdAt"
      | "dependencyIds"
      | "contentHash"
      | "createdByPublicKey"
      | "attachmentRefs"
      | "recipients"
    > & { provenance?: EntryProvenance },
    signing?: { signingKeyPair?: SigningKeyPair; signingKeyPassword?: string },
  ): Promise<Uint8Array> {
    const bytes = buildEntrySigningBytes(entrySignatureFieldsFromEntry(meta));
    if (signing?.signingKeyPair && signing?.signingKeyPassword) {
      return this.tenant.signPayloadWithKey(
        bytes,
        signing.signingKeyPair,
        signing.signingKeyPassword,
      );
    }
    return this.tenant.signPayload(bytes);
  }

  /**
   * Collect the full set of attachment references a document holds right now,
   * for the signed {@link StoreEntryMetadata.attachmentRefs} snapshot.
   *
   * Refs are sorted by `attachmentId` to give a canonical, deterministic order
   * so the bytes signed by the writer match the bytes a verifier reconstructs
   * (see crypto/EntrySignature.ts). Reads the merged `_attachments` array, so
   * additions, removals, and appends are all reflected.
   */
  private collectAttachmentRefs(
    doc: AutomergeTypes.Doc<MindooDocPayload> | MindooDocPayload,
  ): StoreEntryAttachmentRef[] {
    const atts =
      ((doc as MindooDocPayload)._attachments as
        AttachmentReference[] | undefined) ?? [];
    return atts
      .map((a) => ({
        attachmentId: a.attachmentId,
        lastChunkId: a.lastChunkId,
        size: a.size,
      }))
      .sort((x, y) =>
        x.attachmentId < y.attachmentId
          ? -1
          : x.attachmentId > y.attachmentId
            ? 1
            : 0,
      );
  }

  /**
   * Verify a store entry's author signature using a pre-imported CryptoKey,
   * version-aware (audit finding #5): prefers the metadata-binding
   * `metadataSignature` when present, otherwise the legacy ciphertext signature,
   * and re-verifies `SHA-256(encryptedData) === contentHash`. Returns false on
   * any mismatch. The caller is responsible for the directory trust check.
   */
  private async verifyEntrySignatureWithKey(
    cryptoKey: CryptoKey,
    entry: StoreEntry,
  ): Promise<boolean> {
    const subtle = this.tenant.getCryptoAdapter().getSubtle();
    const actualHash = await computeContentHash(entry.encryptedData, subtle);
    if (actualHash !== entry.contentHash) {
      this.logger.warn(`Content hash mismatch for entry ${entry.id}`);
      return false;
    }
    const requireMetadataSignature =
      await this.requiresMetadataSignature(entry);
    return verifyEntrySignatureWithImportedKey(
      entry,
      entry.encryptedData,
      cryptoKey,
      subtle,
      {
        requireMetadataSignature,
      },
    );
  }

  /**
   * Whether the tenant storage-format floor (`requireMetadataSignatureSince`)
   * requires `entry` to carry the v2 metadata-binding signature, based on its
   * trusted time. The `directory` store is exempt (it must always load so the
   * policy that defines the floor can be read); entries that already carry a
   * `metadataSignature` short-circuit. Fail-open on resolution errors is safe —
   * the legacy signature is still cryptographically verified; the floor only
   * refuses the weaker fallback for new entries.
   */
  private async requiresMetadataSignature(entry: StoreEntry): Promise<boolean> {
    if (entry.metadataSignature) {
      return false;
    }
    // Exempt the directory store from the floor: it must always materialize so
    // the policy can be read, and resolving the floor itself loads it.
    if (this.store.getId() === "directory") {
      return false;
    }
    try {
      const directory = await this.tenant.openDirectory();
      if (typeof directory.getRequireMetadataSignatureSince !== "function") {
        return false;
      }
      const cutoff = await directory.getRequireMetadataSignatureSince();
      if (cutoff === undefined) {
        return false;
      }
      return entryTrustedTime(entry, semanticNow()) >= cutoff;
    } catch (error) {
      this.logger.warn(
        `Failed to resolve metadata-signature floor: ${String(error)}`,
      );
      return false;
    }
  }

  /**
   * Update the index entry for a document.
   *
   * When a document changes, it gets a new monotonic sequence and moves to
   * the end of the `(changeSeq, docId)` order (O(1), see ChangefeedIndex).
   *
   * Idempotent: if every tracked field (`lastModified`, `isDeleted`,
   * `decryptionKeyId`, `accessState`) matches the existing entry the
   * call is a no-op and no new `changeSeq` is consumed. This is what
   * keeps repeated visibility reconciliations from inflating the
   * changefeed.
   *
   * `lastModified` has millisecond resolution, so two genuine content
   * changes landing in the same millisecond are indistinguishable by the
   * tracked fields alone. Call sites that KNOW new content entries were
   * just written/applied (changeDoc, delete/undelete, sync ingest) must
   * pass `forceChangeSeqBump: true` so the change is re-emitted on the
   * changefeed instead of being swallowed by the idempotency check.
   *
   * @param docId The document ID
   * @param lastModified The new last modified timestamp
   * @param isDeleted Whether the document is a deletion/inaccessibility tombstone
   * @param decryptionKeyId Encryption key id derived from the doc's store metadata
   * @param accessState `"visible"` for readable docs, `"inaccessible"` for
   *   tombstones produced by the key visibility layer
   * @param forceChangeSeqBump Bypass the no-op identity check because the
   *   caller knows the document content changed (new store entries)
   */
  private updateIndex(
    docId: string,
    lastModified: number,
    isDeleted: boolean,
    decryptionKeyId: string = "default",
    accessState: DocumentAccessState = "visible",
    awaitingWitness: boolean = false,
    witnessed: boolean = false,
    forceChangeSeqBump: boolean = false,
  ): void {
    const startedAt = Date.now();
    // Every path that writes entries for a document lands here, so this is
    // where retained metadata for it goes stale (see scannedEntryMetadata).
    this.forgetScannedEntryMetadata(docId);
    this.docEntryGeneration.set(
      docId,
      (this.docEntryGeneration.get(docId) ?? 0) + 1,
    );
    // Same reasoning for the unreadable-document tally: every reveal and every
    // inaccessibility tombstone passes through here, so keeping it in step
    // needs no bookkeeping at the individual call sites. The one case this
    // misses is a document that was never readable, which produces no index
    // entry at all - those call `noteInaccessibleDocument` directly.
    if (accessState === "visible") {
      this.forgetInaccessibleDocument(docId);
    } else {
      this.noteInaccessibleDocument(docId);
    }
    const assignedSeq = this.nextChangeSeq;
    const newEntry: DocumentIndexEntry = {
      docId,
      changeSeq: assignedSeq,
      lastModified,
      isDeleted,
      decryptionKeyId,
      accessState,
      awaitingWitness,
      witnessed,
    };
    const existingEntry = this.index.get(docId);

    // Check if the entry already exists and hasn't changed position
    if (existingEntry !== undefined) {
      // If only metadata flags stayed identical and caller replays same state, skip.
      // `awaitingWitness` is part of this identity so a witness receipt (which
      // changes only `receivedAt`, not Automerge content) still bumps changeSeq
      // and re-emits the doc on the metadata feed. Content-change call sites
      // bypass this via forceChangeSeqBump: two changes within the same
      // millisecond would otherwise be indistinguishable here and the second
      // one would silently vanish from the changefeed.
      if (
        !forceChangeSeqBump &&
        existingEntry.lastModified === lastModified &&
        existingEntry.isDeleted === isDeleted &&
        existingEntry.decryptionKeyId === decryptionKeyId &&
        existingEntry.accessState === accessState &&
        existingEntry.awaitingWitness === awaitingWitness &&
        existingEntry.witnessed === witnessed
      ) {
        return; // No change needed
      }
    }

    // The new entry has the highest changeSeq, so it goes to the end of the
    // changefeed; the index supersedes the old position in O(1).
    this.index.set(newEntry);
    this.nextChangeSeq = assignedSeq + 1;
    this.docStateDirty.add(docId);

    // Reactive support: record the transition for coalesced change events.
    // Reached only when the index actually changed (identical replays
    // returned early above).
    this.noteChangeForListeners(docId, lastModified, isDeleted);

    this.performanceCallback?.onIndexUpdate?.({
      docId,
      operation: existingEntry === undefined ? "insert" : "update",
      time: Date.now() - startedAt,
    });
  }

  /**
   * Write entries created by this instance to the docs store. The callers
   * index the affected documents right away (see
   * {@link locallyIndexedEntryIds}).
   */
  private async putLocalEntries(entries: StoreEntry[]): Promise<void> {
    await this.store.putEntries(entries);
    for (const entry of entries) {
      this.locallyIndexedEntryIds.add(entry.id);
      // The change may be registered before the entry is written.
      if (this.registeredSinceLocalWrite.has(entry.id)) {
        this.locallyAppliedEntryIds.add(entry.id);
      }
    }
    this.registeredSinceLocalWrite.clear();
  }

  /**
   * Register an automerge hash -> entry ID mapping for a document.
   * This is used to resolve Automerge dependency hashes to entry IDs.
   */
  private registerAutomergeHashMapping(
    docId: string,
    automergeHash: string,
    entryId: string,
  ): void {
    let docIndex = this.automergeHashToEntryId.get(docId);
    if (!docIndex) {
      docIndex = new Map();
      this.automergeHashToEntryId.set(docId, docIndex);
      if (this.automergeHashToEntryId.size > BaseMindooDB.HASH_LOOKUP_DOC_LIMIT && this.hashLookupIsBounded()) {
        // Least recently used first (see getEntryIdForAutomergeHash).
        this.automergeHashToEntryId.delete(this.automergeHashToEntryId.keys().next().value!);
      }
    }
    docIndex.set(automergeHash, entryId);
    if (this.locallyIndexedEntryIds.has(entryId)) {
      this.locallyAppliedEntryIds.add(entryId);
    } else {
      this.registeredSinceLocalWrite.add(entryId);
    }
  }

  /**
   * Whether the automerge-hash lookup may drop documents: only when the
   * cache keeps document state as rows, so the lookup is not persisted in
   * the checkpoint and is loaded per document from the store on demand.
   */
  private hashLookupIsBounded(): boolean {
    const cacheStore = this.cacheManager?.getStore();
    return cacheStore ? this.getDocStateTableFor(cacheStore) !== null : false;
  }

  /** Loads the automerge-hash lookup of `docId` from the store if it is not in memory. */
  private async ensureHashLookupLoaded(docId: string): Promise<void> {
    if (!this.automergeHashToEntryId.has(docId)) {
      await this.hydrateAutomergeHashMappingsFromStore(docId);
    }
  }

  /** Forgets the locally written entries of a document (purge, reset). */
  private forgetLocalEntriesOf(docId: string): void {
    const prefix = `${docId}_`;
    for (const entryId of this.locallyAppliedEntryIds) {
      if (entryId.startsWith(prefix)) this.locallyAppliedEntryIds.delete(entryId);
    }
  }

  private registerAutomergeHashMappingIfAbsent(
    docId: string,
    automergeHash: string,
    entryId: string,
  ): void {
    if (this.getEntryIdForAutomergeHash(docId, automergeHash)) {
      return;
    }
    this.registerAutomergeHashMapping(docId, automergeHash, entryId);
  }

  private registerSnapshotHeadHashMappings(metadata: StoreEntryMetadata): void {
    if (metadata.entryType !== "doc_snapshot") {
      return;
    }
    for (const headHash of metadata.snapshotHeadHashes ?? []) {
      // A dense sync may keep only a snapshot for covered heads. In that case
      // the snapshot entry is the local causal parent for future changes.
      this.registerAutomergeHashMappingIfAbsent(
        metadata.docId,
        headHash,
        metadata.id,
      );
    }
  }

  /**
   * Get the entry ID for an automerge hash within a document.
   * Returns null if not found.
   */
  private getEntryIdForAutomergeHash(
    docId: string,
    automergeHash: string,
  ): string | null {
    const docIndex = this.automergeHashToEntryId.get(docId);
    if (docIndex) {
      if (this.automergeHashToEntryId.size > 64) {
        // Recently used documents stay longest (see registerAutomergeHashMapping).
        this.automergeHashToEntryId.delete(docId);
        this.automergeHashToEntryId.set(docId, docIndex);
      }
      return docIndex.get(automergeHash) || null;
    }
    return null;
  }

  /**
   * Resolve Automerge dependency hashes to entry IDs for a document.
   * Returns the entry IDs for the given automerge hashes.
   */
  private resolveAutomergeDepsToEntryIds(
    docId: string,
    automergeHashes: string[],
  ): string[] {
    const entryIds: string[] = [];
    for (const hash of automergeHashes) {
      const entryId = this.getEntryIdForAutomergeHash(docId, hash);
      if (entryId) {
        entryIds.push(entryId);
      } else if (this.automergeHashToEntryId.has(docId)) {
        this.logger.warn(
          `Could not resolve automerge hash ${hash} to entry ID for doc ${docId}`,
        );
      }
    }
    return entryIds;
  }

  /**
   * Rebuild the in-memory automerge-hash lookup for one document from stored metadata.
   *
   * This is a defensive recovery path for cases where the cached lookup missed
   * previously stored entries even though the content-addressed store already has
   * enough metadata to recover them.
   */
  private async hydrateAutomergeHashMappingsFromStore(
    docId: string,
  ): Promise<void> {
    const allMetadata = await this.scanAllMetadata(this.store, { docId });
    for (const metadata of allMetadata) {
      const parsed = parseDocEntryId(metadata.id);
      if (!parsed) {
        continue;
      }
      this.registerAutomergeHashMapping(
        docId,
        parsed.automergeHash,
        metadata.id,
      );
    }
    for (const metadata of allMetadata) {
      this.registerSnapshotHeadHashMappings(metadata);
    }
  }

  /**
   * Resolve Automerge dependency hashes to entry IDs without silently dropping parents.
   *
   * The fast path uses the in-memory hash lookup. If that lookup is incomplete, we
   * rebuild it from local store metadata once before failing the write.
   */
  private async ensureAutomergeDepsResolved(
    docId: string,
    automergeHashes: string[],
  ): Promise<string[]> {
    if (automergeHashes.length === 0) {
      return [];
    }

    const resolvedEntryIds = this.resolveAutomergeDepsToEntryIds(
      docId,
      automergeHashes,
    );
    if (resolvedEntryIds.length === automergeHashes.length) {
      return resolvedEntryIds;
    }

    if (this.automergeHashToEntryId.has(docId)) {
      this.logger.warn(
        `Falling back to metadata scan for unresolved automerge dependency hashes in doc ${docId}`,
      );
    } else {
      // Expected once per document after an open from doc-state rows, which
      // do not persist this lookup.
      this.logger.debug(`Loading automerge hash lookup of doc ${docId} from the store`);
    }
    await this.hydrateAutomergeHashMappingsFromStore(docId);

    const recoveredEntryIds = this.resolveAutomergeDepsToEntryIds(
      docId,
      automergeHashes,
    );
    if (recoveredEntryIds.length === automergeHashes.length) {
      return recoveredEntryIds;
    }

    const missingHashes = automergeHashes.filter(
      (hash) => this.getEntryIdForAutomergeHash(docId, hash) === null,
    );
    throw new Error(
      `Could not resolve automerge dependency hashes ${missingHashes.join(", ")} to entry IDs for doc ${docId}`,
    );
  }

  /**
   * Get the SubtleCrypto instance from the tenant's crypto adapter.
   */
  private getSubtle(): SubtleCrypto {
    return this.tenant.getCryptoAdapter().getSubtle();
  }

  private isDocumentReplayEntry(entry: StoreEntryMetadata): boolean {
    // Only these entry types participate in Automerge replay and document
    // lifecycle state. Snapshots and attachment entries are derived side data.
    return (
      entry.entryType === "doc_create" ||
      entry.entryType === "doc_change" ||
      entry.entryType === "doc_delete" ||
      entry.entryType === "doc_undelete"
    );
  }

  private findActiveReplayHeadEntryIds(
    replayEntries: StoreEntryMetadata[],
  ): string[] {
    const replayIds = new Set(replayEntries.map((entry) => entry.id));
    const referencedIds = new Set<string>();

    // A replay entry is no longer an active head once another replay entry
    // depends on it. Remaining entries are the branch heads visible in metadata.
    for (const entry of replayEntries) {
      for (const depId of entry.dependencyIds) {
        if (replayIds.has(depId)) {
          referencedIds.add(depId);
        }
      }
    }
    return replayEntries
      .filter((entry) => !referencedIds.has(entry.id))
      .sort((left, right) =>
        left.createdAt !== right.createdAt
          ? left.createdAt - right.createdAt
          : left.id.localeCompare(right.id),
      )
      .map((entry) => entry.id);
  }

  private computeIsDeletedFromMetadata(
    metadata: StoreEntryMetadata[],
    headEntryIds?: string[],
  ): boolean {
    // Deletion is intentionally metadata-derived: the latest reachable
    // doc_delete/doc_undelete lifecycle entry wins without materializing the doc.
    const replayEntries = metadata.filter((entry) =>
      this.isDocumentReplayEntry(entry),
    );
    const replayById = new Map(replayEntries.map((entry) => [entry.id, entry]));
    const heads =
      headEntryIds ?? this.findActiveReplayHeadEntryIds(replayEntries);
    return isDeletedFromHeads(heads, replayById);
  }

  /**
   * Whether the index lists a document as deleted. The index is built from
   * metadata, but with access control the rules may refuse a deletion or an
   * undeletion, and then it has no effect (docs/accesscontrol.md §10). So a
   * document with such an entry is judged here like when it is loaded; all
   * others stay metadata-only.
   *
   * @param metadata All entries of the document.
   */
  private async isDeletedForIndex(docId: string, metadata: StoreEntryMetadata[]): Promise<boolean> {
    const byMetadata = this.computeIsDeletedFromMetadata(metadata);
    if (!metadata.some(isLifecycleSwitch) || !(await this.isAclEnforced())) return byMetadata;
    const judged = await this.materializeWithAccessControl(docId, metadata);
    return judged?.doc ? judged.doc.isDeleted : byMetadata;
  }

  /**
   * One-time repair of an index restored from a checkpoint that took deletions
   * from metadata alone (see {@link isDeletedForIndex}): corrects the documents
   * whose deletion or undeletion the access rules refuse and emits them again,
   * so views, the summary and the full-text index follow. Tried again at the
   * next open when it fails.
   */
  private async repairRefusedDeletionsOnce(): Promise<void> {
    if (!this.refusedDeletionRepairPending) return;
    try {
      if (await this.isAclEnforced()) {
        const switches = await this.scanAllMetadata(this.store, { entryTypes: ["doc_delete", "doc_undelete"] });
        for (const docId of new Set(switches.map((entry) => entry.docId))) {
          const listed = this.index.get(docId);
          if (listed?.accessState !== "visible") continue;
          const metadata = await this.scanAllMetadata(this.store, { docId });
          const isDeleted = await this.isDeletedForIndex(docId, metadata);
          if (isDeleted === listed.isDeleted) continue;
          this.updateIndex(docId, listed.lastModified, isDeleted, listed.decryptionKeyId, "visible", listed.awaitingWitness, listed.witnessed, true);
        }
      }
      this.refusedDeletionRepairPending = false;
      this.cacheMetaDirty = true;
      this.cacheManager?.markDirty();
    } catch (error) {
      this.logger.warn(`Checking the listed deletions against the access rules failed, trying again at the next open: ${error}`);
    }
  }

  /**
   * Initialize the database instance.
   * If a cache store is available, attempts to restore from cache first,
   * then processes only the delta. Falls back to full rebuild on cache miss.
   */
  /**
   * False until {@link initialize} returned. The re-check of unreadable sealed
   * documents waits for it: resolving the User-Key opens `userdirectory`, which
   * from within that database's own open would wait for the open that waits
   * for it (see recheckInaccessibleSealedDocuments).
   */
  private opened = false;

  async initialize(): Promise<void> {
    try {
      await this.initializeInternal();
    } finally {
      this.opened = true;
    }
  }

  private async initializeInternal(): Promise<void> {
    this.logger.info(
      `Initializing database ${this.store.getId()} in tenant ${this.tenant.getId()}`,
    );

    const cacheStore = this.cacheManager?.getStore();
    if (cacheStore) {
      const restored = await this.restoreFromCache(cacheStore);
      if (restored) {
        this.logger.info("Restored from cache, processing delta only");
        await this.syncStoreChanges();

        // Visibility reconciliation runs a full metadata scan over the
        // store, which on a remote store is one or more REST round-trips.
        // Skip it on warm starts when we can prove the KeyBag composition
        // has not changed since the last flush by comparing fingerprints.
        // Fall back to the unconditional reconcile when the tenant does
        // not expose a fingerprint so we never silently miss a key
        // transition.
        const currentFingerprint = await this.computeCurrentKeyBagFingerprint();
        const fingerprintMatches =
          currentFingerprint !== null &&
          currentFingerprint === this.lastReconciledKeyBagFingerprint;
        if (!fingerprintMatches || this.legacyCheckpointNeedsVisibilityTally) {
          this.legacyCheckpointNeedsVisibilityTally = false;
          await this.reconcileKeyVisibility();
        }
        this.markKeyBagFingerprintReconciled(currentFingerprint);

        // If `reconcileRestoredIndexOnInit` triggers a full rebuild,
        // that rebuild reruns `syncStoreChanges` from scratch, which
        // applies per-doc visibility checks itself. We do not need to
        // call `reconcileKeyVisibility` again afterwards.
        if (this.reconcileRestoredIndexOnInit) {
          await this.reconcileRestoredIndexWithStore();
        }

        // Author-trust healing: entries skipped in an earlier session because
        // their author was unknown to the directory become materializable once
        // a grantaccess arrived while this DB was closed. Also runs the
        // one-time legacy heal scan for checkpoints that predate the
        // pending-untrusted-author tracking.
        await this.reconcileAuthorTrustAtOpen();
        if (this.groupVerdictRejudgePending) {
          await this.rejudgeGroupVerdictsOnce();
        }
        await this.repairRefusedDeletionsOnce();

        this.probeFulltextSetupAtOpen();
        this.probeSummarySetupAtOpen();
        return;
      }
    }

    await this.syncStoreChanges();
    // First-time materialization: `syncStoreChanges` already filters out
    // docs whose keys are unavailable, so the only thing left to do is
    // record the current fingerprint for the next warm start.
    this.markKeyBagFingerprintReconciled(
      await this.computeCurrentKeyBagFingerprint(),
    );
    this.probeFulltextSetupAtOpen();
    this.probeSummarySetupAtOpen();
  }

  /**
   * Open-time probe for summary auto-activation on time-travel snapshots.
   *
   * Live databases activate their summary buffer through coalesced change
   * events ({@link handleChangesForSummaryAutoUpdate}) or an explicit
   * {@link getSummaryStore} call. A time-travel snapshot is read-only and
   * never receives change events, so without an open-time probe a snapshot
   * whose setup document (as of the cutoff) configures a summary would
   * never build one — every summary-first query/view would pay the full
   * catch-up on first use. Fired once (fire-and-forget) at the end of
   * {@link initialize}; the single `update()` run materializes the
   * documents at the cutoff and fills the buffer (restoring a persisted
   * state first when a CacheManager is attached, see
   * `persistTimeTravelCache`).
   */
  private probeSummarySetupAtOpen(): void {
    if (!this.isTimeTravelMode()) {
      return;
    }
    if (
      !this.summaryAutoUpdateEnabled ||
      this.summarySetupProbed ||
      this.summaryStore
    ) {
      return;
    }
    if (
      this._isAdminOnlyDb ||
      this.store.getId() === DIRECTORY_DB_ID ||
      this.store.getId() === USER_DIRECTORY_DB_ID
    ) {
      return;
    }
    this.summarySetupProbed = true;
    this.backgroundTasks.run((async () => {
      try {
        const config = await this.getSummarySetup();
        if (config === null || this.summaryStore) {
          return;
        }
        // No explicit config: the store adopts the setup-document config on
        // its first update run (seedConfigFromSetupDoc), mirroring
        // activateSummaryFromSetupDoc for live databases.
        const summary = this.getSummaryStore();
        await summary.update();
      } catch (error) {
        this.logger.warn(`Time-travel summary activation failed: ${error}`);
      }
    })());
  }

  /**
   * Open-time probe for full-text auto-activation. Without it, a
   * database whose synced `fulltextSetup` is already enabled would not
   * build its index until the first change event arrives or the first
   * search runs. Fired once (fire-and-forget) at the end of
   * {@link initialize}; uses the same system-database exclusions and
   * activation path as the change-event probe (see
   * {@link handleChangesForFulltextAutoUpdate}).
   */
  private probeFulltextSetupAtOpen(): void {
    if (
      !this.fulltextAutoUpdateEnabled ||
      this.fulltextSetupProbed ||
      this.fulltextIndex
    ) {
      return;
    }
    if (
      this._isAdminOnlyDb ||
      this.store.getId() === DIRECTORY_DB_ID ||
      this.store.getId() === USER_DIRECTORY_DB_ID
    ) {
      return;
    }
    if (this.isTimeTravelMode()) {
      return;
    }
    this.fulltextSetupProbed = true;
    this.backgroundTasks.run(this.activateFulltextFromSetupDoc());
  }

  /**
   * Compute the current tenant KeyBag fingerprint, or `null` when the
   * tenant does not expose one (older `MindooTenant` implementations).
   */
  private async computeCurrentKeyBagFingerprint(): Promise<string | null> {
    if (typeof this.tenant.getDocKeyFingerprint !== "function") {
      return null;
    }
    return this.tenant.getDocKeyFingerprint();
  }

  /**
   * Record that the in-memory index now reflects the given KeyBag
   * fingerprint. Marks the cache metadata dirty whenever the recorded
   * value changes so the new fingerprint reaches the persisted
   * checkpoint at the next flush.
   */
  private markKeyBagFingerprintReconciled(fingerprint: string | null): void {
    if (this.lastReconciledKeyBagFingerprint === fingerprint) {
      return;
    }
    this.lastReconciledKeyBagFingerprint = fingerprint;
    this.cacheMetaDirty = true;
    this.cacheManager?.markDirty();
  }

  /** The tenant's sealed unwrap keys when the inaccessible sealed documents were last checked. */
  private sealedUnwrapKeyStampChecked: string | null = null;

  /**
   * Looks again at the documents counted as unreadable whose key is a sealed
   * series, once per change of the keys this session can open sealed wraps
   * with (and once per session).
   *
   * Without it such a document stayed hidden for good: a device that syncs
   * `userdirectory` before it holds the User-Key (it is approved later, or the
   * User-Key arrives in the same pull) notes every personal document sealed to
   * its person as unreadable and advances past their entries. The reconcile on
   * open only runs when the KeyBag fingerprint changes, and that fingerprint
   * covers the tenant keys, not the User-Key. Only the tallied documents are
   * read, each with its own metadata, not the whole store.
   */
  private async recheckInaccessibleSealedDocuments(): Promise<void> {
    if (this.isTimeTravelMode() || this.inaccessibleDocIds.size === 0) return;
    if (typeof this.tenant.getSealedUnwrapKeyStamp !== "function") return;
    // During the open the next sync does it (see `opened`).
    if (!this.opened) return;
    // Resolving the unwrap keys reads `directory` and `userdirectory`, which
    // syncs them: from this database's own sync run, that would wait for the
    // run that waits for it. Nested syncs return at once, as during an ingest.
    this.sealedIngestDepth++;
    try {
      await this.recheckInaccessibleSealedDocumentsNow();
    } finally {
      this.sealedIngestDepth--;
    }
  }

  private async recheckInaccessibleSealedDocumentsNow(): Promise<void> {
    const stamp = await this.tenant.getSealedUnwrapKeyStamp();
    if (stamp === this.sealedUnwrapKeyStampChecked) return;
    this.sealedUnwrapKeyStampChecked = stamp;
    // Most tallied documents are other people's (their personal documents in
    // `userdirectory`): their wraps name keys this session does not hold, which
    // the metadata shows without trying an RSA unwrap.
    const fingerprints = (await this.tenant.getSealedUnwrapFingerprints?.()) ?? null;
    let changed = false;
    for (const docId of [...this.inaccessibleDocIds]) {
      const metadata = await this.scanAllMetadata(this.store, { docId });
      const visibility = this.deriveDocumentVisibilityMetadata(metadata);
      if (!visibility || !isSealedKeyId(visibility.decryptionKeyId)) continue;
      const block = newestRecipientBlock(metadata);
      if (
        fingerprints &&
        block?.wraps?.length &&
        !block.wraps.some((wrap) => fingerprints.has(wrap.keyFingerprint))
      ) {
        continue;
      }
      await this.ingestSealed(visibility.decryptionKeyId, metadata);
      // A probe that failed before the key arrived must not answer for it now.
      this.partialSeriesProbes.delete(docId);
      if (!(await this.canReadWithKey(visibility.decryptionKeyId, docId, metadata))) continue;
      this.forgetInaccessibleDocument(docId);
      const existing = this.index.get(docId);
      if (!existing || existing.accessState === "inaccessible") {
        const { awaitingWitness, witnessed } = metadataWitnessState(metadata);
        this.updateIndex(
          docId,
          visibility.lastModified,
          await this.isDeletedForIndex(docId, metadata),
          visibility.decryptionKeyId,
          "visible",
          awaitingWitness,
          witnessed,
        );
        changed = true;
      }
    }
    if (changed) {
      this.cacheMetaDirty = true;
      this.cacheManager?.markDirty();
    }
  }

  /**
   * Remember that `docId` is present in the store but unreadable. Idempotent:
   * the same document is re-observed on every sync batch that carries another
   * entry for it.
   */
  private noteInaccessibleDocument(docId: string): void {
    if (this.inaccessibleDocIds.has(docId)) {
      return;
    }
    this.inaccessibleDocIds.add(docId);
    this.cacheMetaDirty = true;
    this.cacheManager?.markDirty();
  }

  /** Counterpart of {@link noteInaccessibleDocument} for a doc that became readable. */
  private forgetInaccessibleDocument(docId: string): void {
    if (!this.inaccessibleDocIds.delete(docId)) {
      return;
    }
    this.cacheMetaDirty = true;
    this.cacheManager?.markDirty();
  }

  /**
   * How many documents this database holds locally that the current KeyBag
   * cannot open. They appear in no listing and in no view, so this count is
   * the only signal that a database looks emptier than it is - typically on a
   * device whose user key is still waiting for approval.
   *
   * Includes deleted documents, and counts what has arrived on this device -
   * not what the tenant holds.
   */
  public getInaccessibleDocumentCount(): number {
    return this.inaccessibleDocIds.size;
  }

  /**
   * Documents in the local store that this KeyBag cannot open, described
   * from unsigned origin metadata. See {@link MindooDB.listInaccessibleDocuments}.
   */
  public async listInaccessibleDocuments(
    options?: ListDocumentIdsOptions,
  ): Promise<InaccessibleDocumentInfo[]> {
    const idPrefix = this.normalizeIdPrefixFilter(options?.idPrefix);
    const docIds = [...this.inaccessibleDocIds].filter(
      (docId) => !idPrefix || matchesAnyDocIdPrefix(docId, idPrefix),
    );
    if (docIds.length === 0) {
      return [];
    }

    const results: InaccessibleDocumentInfo[] = [];
    for (const docId of docIds) {
      const originEntries = await this.scanAllMetadata(this.store, {
        docId,
        entryTypes: ["doc_create", "doc_snapshot"],
      });
      let origin: StoreEntryMetadata | undefined;
      for (const entry of originEntries) {
        if (!origin || entry.createdAt < origin.createdAt) {
          origin = entry;
        }
      }
      const indexEntry = this.index.get(docId);
      results.push({
        docId,
        createdAt: origin?.createdAt ?? indexEntry?.lastModified ?? 0,
        decryptionKeyId:
          origin?.decryptionKeyId ?? indexEntry?.decryptionKeyId ?? "",
        createdByPublicKey: origin?.createdByPublicKey ?? "",
      });
    }
    results.sort((left, right) => left.docId.localeCompare(right.docId));
    return results;
  }

  /**
   * Derive the per-doc visibility summary needed to reconcile the index
   * against the current KeyBag state.
   *
   * - `decryptionKeyId` is taken from the chronologically first lifecycle
   *   entry, mirroring how {@link syncStoreChanges} materializes a doc.
   *   Replay entries inside a doc cannot retroactively re-key it.
   * - `lastModified` is the latest `createdAt` among the entries that
   *   would be replayed for this doc (or, if none exist, the lifecycle
   *   entries themselves). This matches the user-visible timestamp the
   *   existing read path produces.
   *
   * Returns `null` when there are no lifecycle entries for the doc,
   * meaning there is nothing to reconcile.
   */
  private deriveDocumentVisibilityMetadata(metadata: StoreEntryMetadata[]): {
    decryptionKeyId: string;
    lastModified: number;
  } | null {
    const lifecycleEntries = metadata.filter(
      (entry) =>
        entry.entryType === "doc_create" ||
        entry.entryType === "doc_change" ||
        entry.entryType === "doc_delete" ||
        entry.entryType === "doc_undelete" ||
        entry.entryType === "doc_snapshot",
    );
    if (lifecycleEntries.length === 0 || !hasDocumentOrigin(lifecycleEntries)) {
      return null;
    }
    lifecycleEntries.sort((left, right) =>
      left.createdAt !== right.createdAt
        ? left.createdAt - right.createdAt
        : left.id.localeCompare(right.id),
    );

    const replayEntries = metadata.filter((entry) =>
      this.isDocumentReplayEntry(entry),
    );
    const entriesForLastModified =
      replayEntries.length > 0 ? replayEntries : lifecycleEntries;
    return {
      decryptionKeyId: lifecycleEntries[0].decryptionKeyId,
      lastModified: Math.max(
        ...entriesForLastModified.map((entry) => entry.createdAt),
      ),
    };
  }

  /**
   * Evict every locally cached form of a document.
   *
   * Used by the visibility layer whenever a document transitions to
   * `"inaccessible"` (the user lost the decryption key) or when a stale
   * L2 record for an inaccessible doc is discovered. The point is to
   * make sure no decrypted plaintext or in-memory Automerge state for
   * the doc survives beyond the key revocation.
   *
   *  - L1 (`docCache`) is cleared and the dirty marker dropped so we do
   *    not later persist a stale entry.
   *  - The automerge-hash lookup is cleared so any future re-add starts
   *    with a clean re-materialization.
   *  - The L2 record is deleted via the {@link LocalCacheStore} (if a
   *    cache manager is attached). Failures are logged but never thrown:
   *    a leftover encrypted record is preferable to crashing the read
   *    path that triggered the purge.
   */
  private async purgeMaterializedDocument(docId: string): Promise<void> {
    const l2Deltas = this.l2DeltaCounts.get(docId) ?? 0;
    this.docCache.delete(docId);
    this.dirtyDocIds.delete(docId);
    this.forgetL2Record(docId);
    this.automergeHashToEntryId.delete(docId);
    this.forgetLocalEntriesOf(docId);
    this.forgetScannedEntryMetadata(docId);
    // Plaintext summary values must not outlive the purge either.
    this.summaryStore?.removeDocument(docId);
    // Nor extracted plaintext tokens in the full-text index.
    this.fulltextIndex?.removeDocument(docId);
    // Nor the document's past values in the history index.
    if (this.historyIndex) {
      const history = this.historyIndex;
      this.backgroundTasks.run(
        history.removeDocuments([docId]).catch((error) => this.logger.warn(`History index: removing ${docId} failed: ${error}`)),
      );
    }

    const store = this.cacheManager?.getStore();
    if (store) {
      try {
        const key = `${this.getCachePrefix()}/${docId}`;
        await store.delete("doc", key);
        await this.deleteL2Deltas(store, key, l2Deltas);
      } catch (error) {
        // Best-effort: failure to evict the L2 record only means a stale
        // cached doc may linger on disk; the index entry below still
        // marks the doc inaccessible so read paths refuse to surface it.
        this.logger.warn(
          `Failed to evict L2 cache record for inaccessible doc ${docId}: ${error}`,
        );
      }
    }
  }

  /**
   * Physically purge a document's history from this database (see
   * {@link MindooDB.purgeDocumentHistory}).
   */
  public async purgeDocumentHistory(docId: string): Promise<DocumentHistoryPurgeOutcome> {
    this.assertNotDraft("purgeDocumentHistory");
    this.assertWritable("purgeDocumentHistory");
    const outcome = await purgeDocumentHistoryFromStores(
      { docsStore: this.store, attachmentStore: this.attachmentStore },
      docId,
    );
    await this.forgetPurgedDocument(docId);
    // Open time-travel snapshots and persisted snapshot caches hold their own
    // plaintext copies of the document. Skipped on a repeated purge (callers
    // re-apply all purge requests on every directory sync), which would
    // otherwise wipe every snapshot cache each time.
    if (outcome.docEntriesPurged > 0 || outcome.attachmentChunksPurged > 0) {
      await this.tenant.forgetPurgedDocumentInSnapshots(this.store.getId(), docId);
    }
    return outcome;
  }

  /** Cached {@link personalDatabaseOwnerWithPolicy} answer (see there). */
  private personalOwnerCache: { at: number; owner: { prefix: string; grantDocId: string } | null } | null = null;

  /**
   * The owner of this database when it is a personal one: a built-in prefix
   * (`mmail_`, `mbusy_`, …) or one the tenant's default policy adds with
   * `personalDatabasePrefixes` (docs/accesscontrol.md §6.11). Built-in prefixes
   * need no directory; policy prefixes are read from the directory head and
   * cached for a minute, since this runs on every pull.
   */
  private async personalDatabaseOwnerWithPolicy(): Promise<{ prefix: string; grantDocId: string } | null> {
    const dbId = this.store.getId();
    const builtin = personalDatabaseOwner(dbId);
    if (builtin) return builtin;
    const now = Date.now();
    if (this.personalOwnerCache && now - this.personalOwnerCache.at < 60_000) return this.personalOwnerCache.owner;
    let owner: { prefix: string; grantDocId: string } | null = null;
    if (/^[a-z][a-z0-9]*_./.test(dbId)) {
      try {
        owner = await resolvePersonalDatabaseOwner(dbId, await this.tenant.openDirectory());
      } catch {
        owner = null;
      }
    }
    this.personalOwnerCache = { at: now, owner };
    return owner;
  }

  /**
   * Request the hard delete of deleted documents in a personal database
   * (`mmail_…`, `mbusy_…`, or a prefix the tenant policy adds with
   * `personalDatabasePrefixes`; docs/accesscontrol.md §6.11, "Purge"). Writes a
   * purge request document (`purgereq_…`, `$publicinfos`) that names the
   * documents; push it like any change. The server accepts it only from the
   * owner's devices, a service with a matching `accessPrefixes` grant or the
   * tenant admin, and only for documents that are deleted; it then removes
   * their history and refuses it from then on. Every replica (also this one)
   * removes the documents when it next pulls the request
   * ({@link applyPurgeRequests}).
   *
   * @returns The id of the purge request document.
   */
  public async requestPurgeOfDeletedDocuments(docIds: string[]): Promise<string> {
    this.assertNotDraft("requestPurgeOfDeletedDocuments");
    this.assertWritable("requestPurgeOfDeletedDocuments");
    const dbId = this.store.getId();
    if (!(await this.personalDatabaseOwnerWithPolicy())) {
      throw new Error(`Purge requests are only for personal databases, not ${dbId}`);
    }
    const ids = Array.from(new Set(docIds.filter((id) => typeof id === "string" && id.length > 0)));
    if (ids.length === 0) throw new Error("No document ids to purge");
    const deleted = new Set(await this.getDeletedDocumentIds());
    for (const id of ids) {
      if (isPurgeRequestDocId(id)) throw new Error(`A purge request cannot be purged: ${id}`);
      if (!deleted.has(id)) throw new Error(`Document ${id} is not deleted; delete it before purging`);
    }
    const request = await this.createDocument({
      idPrefix: PURGE_REQUEST_ID_PREFIX.slice(0, -1),
      decryptionKeyId: PUBLIC_INFOS_KEY_ID,
      initialValues: { form: PURGE_REQUEST_FORM, docIds: ids, requestedAt: Date.now() },
    });
    return request.getId();
  }

  /**
   * The document ids the purge requests of this personal database name
   * (§6.11). Empty for any other database. With `onlyAccepted`, only requests
   * the server has accepted (their `doc_create` carries a witness receipt):
   * a request that is still local, or that the server refused, purges
   * nothing, so a refused request never loses data that stays on the server.
   */
  public async getPurgeRequestedDocIds(options?: { onlyAccepted?: boolean }): Promise<Set<string>> {
    const result = new Set<string>();
    if (!(await this.personalDatabaseOwnerWithPolicy())) return result;
    for (const requestId of await this.getAllDocumentIds({ idPrefix: PURGE_REQUEST_ID_PREFIX.slice(0, -1) })) {
      if (options?.onlyAccepted) {
        const metas = await this.store.findNewEntriesForDoc([], requestId);
        const create = metas.find((m) => m.entryType === "doc_create");
        if (!create?.receivedAt) continue;
      }
      try {
        const data = (await this.getDocument(requestId)).getData() as Record<string, unknown>;
        if (data.form !== PURGE_REQUEST_FORM || !Array.isArray(data.docIds)) continue;
        for (const id of data.docIds) {
          const docId = String(id);
          if (docId && !isPurgeRequestDocId(docId)) result.add(docId);
        }
      } catch {
        // Not readable here (no $publicinfos yet): picked up on a later run.
      }
    }
    return result;
  }

  /**
   * Execute the purge requests of this personal database locally (§6.11):
   * remove every named document that still has entries here. Idempotent; runs
   * after every docs pull of a personal database.
   *
   * @returns How many documents were removed in this run.
   */
  public async applyPurgeRequests(): Promise<number> {
    this.assertNotDraft("applyPurgeRequests");
    this.assertWritable("applyPurgeRequests");
    let removed = 0;
    for (const docId of await this.getPurgeRequestedDocIds({ onlyAccepted: true })) {
      const outcome = await this.purgeDocumentHistory(docId);
      if (outcome.docEntriesPurged > 0 || outcome.attachmentChunksPurged > 0) removed++;
    }
    return removed;
  }

  /**
   * Drop everything this instance derived from a document whose store entries
   * were purged: the L1/L2 caches, summary values and full-text tokens (via
   * {@link purgeMaterializedDocument}), and the live index entry, which turns
   * into a deleted tombstone so changefeed consumers and views remove the
   * document. Safe to call on time-travel snapshots and when nothing is known
   * about the document.
   *
   * @internal Called by {@link purgeDocumentHistory} and the tenant.
   */
  /**
   * Drop what this instance holds of a document and read it again from the
   * store (a draft after some of its documents were discarded: the store no
   * longer has their draft entries). A document the store does not have
   * anymore becomes a tombstone, like after a purge.
   * @internal Used by MindooDraft.discard.
   */
  async refreshDocumentFromStore(docId: string): Promise<void> {
    await this.purgeMaterializedDocument(docId);
    const doc = await this.loadDocumentInternal(docId);
    if (doc) {
      this.updateIndex(
        docId,
        doc.lastModified,
        doc.isDeleted,
        doc.decryptionKeyId,
        "visible",
        doc.awaitingWitness ?? false,
        doc.witnessed ?? false,
        true,
      );
      this.cacheMetaDirty = true;
      this.cacheManager?.markDirty();
      return;
    }
    await this.forgetPurgedDocument(docId);
  }

  async forgetPurgedDocument(docId: string): Promise<void> {
    await this.purgeMaterializedDocument(docId);
    const existing = this.index.get(docId);
    // Already a tombstone (soft-deleted earlier, or purged before): views have
    // removed it, and bumping it again on every repeated purge would only
    // churn the changefeed.
    if (existing !== undefined && !existing.isDeleted) {
      this.updateIndex(
        docId,
        Math.max(existing.lastModified, semanticNow()),
        true,
        existing.decryptionKeyId,
        existing.accessState,
        false,
        false,
        true,
      );
    }
    this.cacheMetaDirty = true;
    this.cacheManager?.markDirty();
  }

  /**
   * Reconcile the in-memory index with the current tenant KeyBag.
   *
   * This is the core entry point for "the user's keys changed; refresh
   * what this database thinks is visible". It is safe to call repeatedly,
   * including from concurrent live updates: the underlying `updateIndex`
   * call only consumes a new `changeSeq` when state actually transitions.
   *
   * Behaviour for each doc that exists in the underlying store:
   *
   *  - **Key now available, no entry / inaccessible entry** -> mark
   *    `"visible"` and emit a new index revision so view providers can
   *    re-add the doc. The doc body will be materialized lazily on the
   *    next read.
   *  - **Key now available, already visible** -> no-op.
   *  - **Key now missing, currently visible** -> purge any materialized
   *    state and mark `"inaccessible"` with `isDeleted: true` so
   *    metadata-only feeds emit a single tombstone and views remove
   *    the entry.
   *  - **Key now missing, already inaccessible (or not yet in index)** ->
   *    no index change, but we still call {@link purgeMaterializedDocument}
   *    defensively to scrub any leftover plaintext cache that might exist.
   *
   * Time-travel views are immutable; the function returns early for them.
   * After running, if any transition occurred we mark the cache metadata
   * dirty so the new visibility state survives a process restart.
   */
  public async reconcileKeyVisibility(keyIds?: ReadonlySet<string>): Promise<void> {
    await this.reconcileKeyVisibilityOf(keyIds);
  }

  /**
   * {@link reconcileKeyVisibility}, limited to the documents encrypted with one
   * of `keyIds` when given. Each document of a sealed key series is checked by
   * unwrapping its recipient block (an RSA decryption on a cold session), so a
   * pass over every document of a large database costs seconds; a pass for a
   * few changed key series only touches the documents that use them.
   */
  private async reconcileKeyVisibilityOf(keyIds?: ReadonlySet<string>): Promise<void> {
    if (this.isTimeTravelMode()) {
      return;
    }

    const lifecycleMetadata = await this.scanAllMetadata(this.store);
    const metadataByDoc = new Map<string, StoreEntryMetadata[]>();
    for (const entry of lifecycleMetadata) {
      if (
        entry.entryType !== "doc_create" &&
        entry.entryType !== "doc_change" &&
        entry.entryType !== "doc_delete" &&
        entry.entryType !== "doc_undelete" &&
        entry.entryType !== "doc_snapshot"
      ) {
        continue;
      }
      const entries = metadataByDoc.get(entry.docId) ?? [];
      entries.push(entry);
      metadataByDoc.set(entry.docId, entries);
    }

    let changed = false;
    // Deterministic ordering by docId keeps the resulting changefeed
    // stable between runs, which simplifies test expectations.
    const docIds = Array.from(metadataByDoc.keys()).sort((left, right) =>
      left.localeCompare(right),
    );
    for (const docId of docIds) {
      const visibility = this.deriveDocumentVisibilityMetadata(
        metadataByDoc.get(docId)!,
      );
      if (!visibility) {
        continue;
      }
      if (keyIds && !keyIds.has(visibility.decryptionKeyId)) {
        continue;
      }

      const existing = this.index.get(docId);
      await this.ingestSealed(
        visibility.decryptionKeyId,
        metadataByDoc.get(docId)!,
      );
      const canRead = await this.canReadWithKey(
        visibility.decryptionKeyId,
        docId,
        metadataByDoc.get(docId)!,
      );

      if (canRead) {
        // This scan is the authority on visibility, so it also heals a tally
        // that a visible->visible short-circuit below would leave untouched.
        this.forgetInaccessibleDocument(docId);
        // Reveal-on-add only triggers when the previous state was
        // missing or inaccessible; visible->visible transitions stay
        // idempotent via the existing `updateIndex` short-circuit.
        if (!existing || existing.accessState === "inaccessible") {
          const { awaitingWitness, witnessed } = metadataWitnessState(
            metadataByDoc.get(docId)!,
          );
          this.updateIndex(
            docId,
            visibility.lastModified,
            await this.isDeletedForIndex(docId, metadataByDoc.get(docId)!),
            visibility.decryptionKeyId,
            "visible",
            awaitingWitness,
            witnessed,
          );
          changed = true;
        }
        continue;
      }

      if (existing?.accessState === "visible") {
        // Key was revoked while we still had plaintext state in cache: wipe it
        // and flip the index entry to an inaccessible tombstone with
        // `isDeleted: true` so view feeds emit a clean removal.
        await this.purgeMaterializedDocument(docId);
        this.updateIndex(
          docId,
          visibility.lastModified,
          true,
          visibility.decryptionKeyId,
          "inaccessible",
        );
        changed = true;
      } else {
        // Already inaccessible (or never seen, which is the common case on a
        // device whose keys have not arrived). No index entry is written for
        // it, so the tally is the only record that it is here at all.
        this.noteInaccessibleDocument(docId);
        // Scrub defensively in case a previous session left an L2 record behind.
        await this.purgeMaterializedDocument(docId);
      }
    }

    if (changed) {
      this.cacheMetaDirty = true;
      this.cacheManager?.markDirty();
    }

    // Whatever path triggered the reconcile (init, KeyBag listener,
    // explicit caller), record the fingerprint observed during this
    // pass so a subsequent warm start with identical bag composition
    // can skip the scan. A pass limited to some key series did not
    // look at the other documents, so it proves nothing about them.
    if (!keyIds) {
      this.markKeyBagFingerprintReconciled(
        await this.computeCurrentKeyBagFingerprint(),
      );
    }
  }

  // ---------------------------------------------------------------------------
  // Author-trust reconciliation: heal documents whose entries were skipped
  // because their author was not yet known to the tenant directory.
  // ---------------------------------------------------------------------------

  /** Serializes concurrent author-trust reconciles (per database). */
  private authorTrustReconcileChain: Promise<void> = Promise.resolve();

  /**
   * Re-materialize documents whose entries were previously skipped because the
   * author's signing key was not (yet) trusted by the tenant directory.
   *
   * This is the counterpart to {@link reconcileKeyVisibility} for AUTHOR trust
   * instead of decryption keys: when a `grantaccess` document arrives on a
   * delayed directory sync, entries that were quarantined/skipped earlier
   * (recorded in {@link pendingUntrustedAuthors}) become valid. For each
   * affected document we purge every cached materialization (L1/L2/summary/
   * full-text) and force a changeSeq bump on the index so all
   * `iterateChangesSince` consumers (virtual views, summary buffer, full-text
   * index) re-process the doc; the body itself re-materializes lazily on the
   * next load and now includes the previously skipped entries.
   *
   * Safe to call repeatedly; concurrent calls are serialized and a call with
   * no pending or no newly-trusted keys is a fast no-op. Errors are logged,
   * never thrown (best-effort hook semantics).
   *
   * @param newlyTrustedKeys Signing keys that just became trusted (directory
   *   cache diff). When omitted, every pending key is re-checked against the
   *   directory - used at DB open to catch trust changes that happened while
   *   this database was closed.
   */
  public reconcileAuthorTrust(
    newlyTrustedKeys?: ReadonlySet<string>,
  ): Promise<void> {
    const run = () =>
      this.reconcileAuthorTrustNow(newlyTrustedKeys).catch((error) => {
        this.logger.warn(`reconcileAuthorTrust failed: ${error}`);
      });
    const chained = this.authorTrustReconcileChain.then(run, run);
    this.authorTrustReconcileChain = chained;
    return chained;
  }

  private async reconcileAuthorTrustNow(
    newlyTrustedKeys?: ReadonlySet<string>,
  ): Promise<void> {
    if (this.isTimeTravelMode()) {
      return;
    }
    if (this.pendingUntrustedAuthors.size === 0) {
      return;
    }

    const candidateKeys = Array.from(
      this.pendingUntrustedAuthors.keys(),
    ).filter((key) => !newlyTrustedKeys || newlyTrustedKeys.has(key));
    if (candidateKeys.length === 0) {
      return;
    }

    // Confirm against the directory even when the caller supplied a diff:
    // validatePublicSigningKey is the same trust source the materialization
    // paths use, so both stay consistent.
    const directory = await this.tenant.openDirectory();
    const trustedKeys: string[] = [];
    for (const key of candidateKeys) {
      try {
        if (await directory.validatePublicSigningKey(key)) {
          trustedKeys.push(key);
        }
      } catch (error) {
        // Transient directory failure: keep the pending record so a later
        // reconcile retries (fail open towards retry, never towards loss).
        this.logger.warn(
          `reconcileAuthorTrust: directory validation failed for a pending key: ${error}`,
        );
      }
    }
    if (trustedKeys.length === 0) {
      return;
    }

    const affectedDocIds = new Set<string>();
    for (const key of trustedKeys) {
      for (const docId of this.pendingUntrustedAuthors.get(key) ?? []) {
        affectedDocIds.add(docId);
      }
      this.pendingUntrustedAuthors.delete(key);
    }

    this.logger.info(
      `reconcileAuthorTrust: ${trustedKeys.length} author key(s) became trusted, re-materializing ${affectedDocIds.size} document(s)`,
    );

    // Deterministic ordering keeps the resulting changefeed stable between
    // runs (mirrors reconcileKeyVisibility).
    const docIds = Array.from(affectedDocIds).sort((left, right) =>
      left.localeCompare(right),
    );
    for (const docId of docIds) {
      // Drop every cached form of the stale materialization first so the
      // next load rebuilds from the store with the now-trusted entries.
      await this.purgeMaterializedDocument(docId);

      const metadata = await this.scanAllMetadata(this.store, { docId });
      const lifecycleEntries = metadata.filter(
        (entry) =>
          entry.entryType === "doc_create" ||
          entry.entryType === "doc_change" ||
          entry.entryType === "doc_delete" ||
          entry.entryType === "doc_undelete" ||
          entry.entryType === "doc_snapshot",
      );
      const visibility = this.deriveDocumentVisibilityMetadata(metadata);
      if (!visibility) {
        continue;
      }
      // Author trust and key visibility are independent layers: without the
      // decryption key the doc stays governed by reconcileKeyVisibility.
      // A sealed doc's key (`$sealed:<docId>`) lives only in the session cache
      // until its wraps are read: read them first, or a cold session (another
      // start, a reload) skips the bump below although it can read the doc, and
      // the summary entry purged above never comes back.
      if (isSealedKeyId(visibility.decryptionKeyId)) {
        await this.ingestSealedKeyFromEntries(metadata);
      }
      if (!(await this.tenant.hasDecryptionKey(visibility.decryptionKeyId))) {
        continue;
      }
      const { awaitingWitness, witnessed } =
        metadataWitnessState(lifecycleEntries);
      // Force the changeSeq bump: the tracked index fields may be identical to
      // the stale entry, but the materialized content WILL differ once the
      // previously skipped entries are applied - consumers must re-read.
      this.updateIndex(
        docId,
        visibility.lastModified,
        await this.isDeletedForIndex(docId, metadata),
        visibility.decryptionKeyId,
        "visible",
        awaitingWitness,
        witnessed,
        true,
      );
    }

    this.cacheMetaDirty = true;
    this.cacheManager?.markDirty();
  }

  /**
   * Open-time author-trust healing, called from {@link initialize} after a
   * cache restore. Two jobs:
   *
   *  1. Legacy checkpoints (written before {@link pendingUntrustedAuthors}
   *     existed) may hide entries that were silently skipped - detect them via
   *     the persisted automerge-hash lookup and seed the pending map.
   *  2. Re-check all pending authors against the directory, healing documents
   *     whose authors became trusted while this database was closed (e.g. the
   *     directory was synced in a session that never opened this DB).
   */
  private async reconcileAuthorTrustAtOpen(): Promise<void> {
    if (
      this.isTimeTravelMode() ||
      this._isAdminOnlyDb ||
      this.store.getId() === DIRECTORY_DB_ID ||
      this.store.getId() === USER_DIRECTORY_DB_ID
    ) {
      return;
    }
    if (this.legacyCheckpointNeedsAuthorTrustScan) {
      this.legacyCheckpointNeedsAuthorTrustScan = false;
      try {
        await this.seedPendingAuthorsFromLegacyCheckpoint();
      } catch (error) {
        this.logger.warn(`Legacy author-trust heal scan failed: ${error}`);
      }
      // Whether or not entries were found, the checkpoint is upgraded on the
      // next flush (the pendingUntrustedAuthors field is always written), so
      // this scan runs at most once per database.
      this.cacheMetaDirty = true;
      this.cacheManager?.markDirty();
    }
    if (this.sealedTrustHealReemitPending || this.sealedFirstReadReemitPending) {
      this.reemitSealedDocumentsOnce();
    }
    if (this.pendingUntrustedAuthors.size === 0) {
      return;
    }
    await this.reconcileAuthorTrust();
  }

  /**
   * One-time repair (see {@link sealedTrustHealReemitPending} and
   * {@link sealedFirstReadReemitPending}): bump the changeSeq of every readable
   * sealed document, so the summary buffer, views and the full-text index
   * re-read them. The author-trust heal lost documents sealed with their own
   * key series (`$sealed:<docId>`: internal mail, deposited drafts, guest
   * deposits), the first read after a restart also those of a group's key
   * series. Cheap: only the index is touched; consumers re-read lazily.
   */
  private reemitSealedDocumentsOnce(): void {
    const ownSeriesOnly = !this.sealedFirstReadReemitPending;
    this.sealedTrustHealReemitPending = false;
    this.sealedFirstReadReemitPending = false;
    let reemitted = 0;
    for (const entry of this.index.toArray()) {
      if (
        entry.accessState !== "visible" ||
        entry.isDeleted ||
        !isSealedKeyId(entry.decryptionKeyId) ||
        (ownSeriesOnly && sealedKeyDocId(entry.decryptionKeyId) !== entry.docId)
      ) {
        continue;
      }
      this.updateIndex(
        entry.docId,
        entry.lastModified,
        entry.isDeleted,
        entry.decryptionKeyId,
        entry.accessState,
        entry.awaitingWitness,
        entry.witnessed,
        true,
      );
      reemitted++;
    }
    if (reemitted > 0) {
      this.logger.info(`Re-emitted ${reemitted} sealed document(s) for the summary, views and full-text index`);
    }
    this.cacheMetaDirty = true;
    this.cacheManager?.markDirty();
  }

  /**
   * One-time repair (see {@link groupVerdictRejudgePending}): drop the cached
   * state of every document with an entry from a time when its signer was in
   * other groups than now, and emit the document again, so that reads, the
   * summary, views and the full-text index take the new verdict. After a
   * failure (e.g. the directory cannot be read) the next open tries again.
   */
  private async rejudgeGroupVerdictsOnce(): Promise<void> {
    try {
      if (await this.isAclEnforced()) {
        const directory = await this.tenant.openDirectory();
        const stableSince = new Map<string, number>();
        const affected = new Map<string, StoreEntryMetadata[]>();
        const byDoc = new Map<string, StoreEntryMetadata[]>();
        for (const meta of await this.scanAllMetadata(this.store)) {
          const entries = byDoc.get(meta.docId);
          if (entries) entries.push(meta);
          else byDoc.set(meta.docId, [meta]);
          // Provisional entries are judged at the head, now as before.
          if (!this.isDocumentReplayEntry(meta) || isProvisional(meta)) continue;
          const signer = meta.createdByPublicKey;
          let since = stableSince.get(signer);
          if (since === undefined) {
            since = (await directory.getGroupMembershipStableSince?.(signer)) ?? -Infinity;
            stableSince.set(signer, since);
          }
          if ((meta.receivedAt ?? meta.createdAt) < since) affected.set(meta.docId, byDoc.get(meta.docId)!);
        }
        for (const docId of [...affected.keys()].sort((a, b) => a.localeCompare(b))) {
          await this.rejudgeDocument(docId, affected.get(docId)!);
        }
        if (affected.size > 0) {
          this.logger.info(`Judged ${affected.size} document(s) again with the group members at the time of each entry`);
        }
      }
      this.groupVerdictRejudgePending = false;
      this.cacheMetaDirty = true;
      this.cacheManager?.markDirty();
    } catch (error) {
      this.logger.warn(`Judging documents again after the group membership fix failed, will retry at the next open: ${error}`);
    }
  }

  /** Drop every cached form of a document and emit it again (see {@link rejudgeGroupVerdictsOnce}). */
  private async rejudgeDocument(docId: string, metadata: StoreEntryMetadata[]): Promise<void> {
    await this.purgeMaterializedDocument(docId);
    const visibility = this.deriveDocumentVisibilityMetadata(metadata);
    if (!visibility) return;
    if (isSealedKeyId(visibility.decryptionKeyId)) {
      await this.ingestSealedKeyFromEntries(metadata);
    }
    if (!(await this.tenant.hasDecryptionKey(visibility.decryptionKeyId))) return;
    // Whether a deletion counts is up to the verdict, and a time-travel
    // instance knows only part of the entries: ask the document itself.
    let state: Pick<DocumentIndexEntry, "lastModified" | "isDeleted" | "decryptionKeyId"> = {
      ...visibility,
      isDeleted: this.computeIsDeletedFromMetadata(metadata),
    };
    if (this.isTimeTravelMode() || metadata.some((meta) => meta.entryType === "doc_delete")) {
      const doc = await this.loadDocumentInternal(docId);
      if (doc) state = doc;
      else if (this.isTimeTravelMode()) return;
    }
    const { awaitingWitness, witnessed } = metadataWitnessState(metadata);
    this.updateIndex(
      docId,
      state.lastModified,
      state.isDeleted,
      state.decryptionKeyId,
      "visible",
      awaitingWitness,
      witnessed,
      true,
    );
  }

  /**
   * One-time heal scan for checkpoints written before the pending
   * untrusted-author tracking existed: entries skipped back then left no
   * record, but the persisted automerge-hash lookup
   * ({@link automergeHashToEntryId}) only contains changes that were actually
   * APPLIED to a materialization. A store head entry whose hash is missing
   * from that lookup therefore marks a document whose cached state is missing
   * entries - seed the pending map with the authors of all unapplied entries
   * so the regular reconcile can heal (or keep waiting for) them.
   */
  private async seedPendingAuthorsFromLegacyCheckpoint(): Promise<void> {
    const allMetadata = await this.scanAllMetadata(this.store);
    const replayByDoc = new Map<string, StoreEntryMetadata[]>();
    for (const entry of allMetadata) {
      if (!this.isDocumentReplayEntry(entry)) {
        continue;
      }
      const entries = replayByDoc.get(entry.docId) ?? [];
      entries.push(entry);
      replayByDoc.set(entry.docId, entries);
    }

    let seededDocs = 0;
    for (const [docId, replayEntries] of replayByDoc) {
      const applied = this.automergeHashToEntryId.get(docId);
      // Heads applied => every entry reachable from them was applied too
      // (Automerge buffers dependents of missing changes), so checking the
      // active DAG heads is sufficient and avoids false positives for entries
      // that are only covered by a snapshot.
      const headEntryIds = this.findActiveReplayHeadEntryIds(replayEntries);
      const hasUnappliedHead = headEntryIds.some((entryId) => {
        const parsed = parseDocEntryId(entryId);
        return parsed !== null && !applied?.has(parsed.automergeHash);
      });
      if (!hasUnappliedHead) {
        continue;
      }
      seededDocs++;
      for (const entry of replayEntries) {
        const parsed = parseDocEntryId(entry.id);
        if (!parsed || applied?.has(parsed.automergeHash)) {
          continue;
        }
        this.recordPendingUntrustedAuthor(entry.createdByPublicKey, docId);
      }
    }
    if (seededDocs > 0) {
      this.logger.info(
        `Legacy author-trust heal scan found ${seededDocs} document(s) with unapplied store entries`,
      );
    }
  }

  private async reconcileRestoredIndexWithStore(): Promise<void> {
    const lifecycleMetadata = await this.scanAllMetadata(this.store);
    const lifecycleDocIds = Array.from(
      new Set(
        lifecycleMetadata
          .filter(
            (entry) =>
              entry.entryType === "doc_create" ||
              entry.entryType === "doc_change" ||
              entry.entryType === "doc_delete" ||
              entry.entryType === "doc_undelete" ||
              entry.entryType === "doc_snapshot",
          )
          .map((entry) => entry.docId),
      ),
    ).sort((left, right) => left.localeCompare(right));
    const missingDocIds = lifecycleDocIds.filter(
      (docId) => !this.index.has(docId),
    );

    if (missingDocIds.length === 0) {
      return;
    }

    this.logger.warn(
      `Detected stale cache checkpoint for ${this.store.getId()} - ` +
        `index is missing ${missingDocIds.length} document(s): ${missingDocIds.join(", ")}. ` +
        `Rebuilding metadata from local store.`,
    );

    this.index.clear();
    this.docStateDirty.clear();
    this.docStateReplaceAll = true;
    this.docCache.clear();
    this.lastFlushedDocState.clear();
    this.l2RecordChangeSeqs.clear();
    this.l2Chains.clear();
    this.l2DeltaCounts.clear();
    this.automergeHashToEntryId.clear();
    this.clearScannedEntryMetadata();
    this.processedEntryIds = [];
    this.processedEntryCursor = null;
    this.locallyIndexedEntryIds.clear();
    this.locallyAppliedEntryIds.clear();
    this.nextChangeSeq = 1;
    // A new numbering: cursors of the old one start over (see changeFeedEpoch).
    this.changeFeedEpoch = generateRandomUuid();
    this.cacheMetaDirty = true;
    this.cacheManager?.markDirty();

    await this.syncStoreChanges();

    this.logger.info(
      `Metadata rebuild complete for ${this.store.getId()} - ` +
        `index now has ${this.index.size} document(s).`,
    );
  }

  /**
   * Sync changes from the content-addressed store by finding new entries and processing them.
   * This method can be called multiple times to incrementally sync new entries.
   * On first call (when processedEntryIds is empty), it will process all entries.
   *
   * Sync intentionally does not trigger the L2 background warmer.
   * Callers that want to warm the L2 cache after a sync (e.g. the Haven
   * sync page) must call {@link startBackgroundWarmer} explicitly so
   * casual sync calls stay cheap and the warmer cost is paid only when
   * the workload is about to benefit from it.
   *
   * Overlapping callers are coalesced: at most one run is in flight and
   * at most one follow-up run is queued behind it (see
   * {@link syncStoreChangesInFlight}).
   */
  async syncStoreChanges(): Promise<void> {
    if (this.sealedIngestDepth > 0) {
      // Called back from our own sealed ingest (see sealedIngestDepth).
      return;
    }
    if (this.store.getId() === DIRECTORY_DB_ID && (aclMaterializeDepth.get(this.ownerTenant as object) ?? 0) > 0) {
      // A directory lookup from an access-controlled materialization
      // (see maybeMaterializeWithAccessControl).
      return;
    }
    if (this.syncStoreChangesInFlight) {
      if (!this.syncStoreChangesQueued) {
        // The running scan may have started before the entries this caller
        // is waiting for were written, so it gets a follow-up run rather
        // than the in-flight one. The follow-up starts regardless of how
        // the current run ended, so a failed run does not strand it.
        this.syncStoreChangesQueued = this.syncStoreChangesInFlight
          .then(
            () => undefined,
            () => undefined,
          )
          .then(() => {
            this.syncStoreChangesQueued = null;
            return this.syncStoreChanges();
          });
      }
      return this.syncStoreChangesQueued;
    }

    const run = (async () => {
      // Hold change-notification emission for the whole batch so listeners
      // receive one coalesced event per sync run instead of one per document.
      this.beginChangeNotificationHold();
      try {
        await this.syncStoreChangesInternal();
        // Joined or left a group document in this batch: its documents follow.
        await this.reconcileGroupKeyAccess();
        // Got a key to open sealed documents with (the User-Key after approval).
        await this.recheckInaccessibleSealedDocuments();
      } finally {
        this.endChangeNotificationHold();
      }
    })();
    this.syncStoreChangesInFlight = run.finally(() => {
      this.syncStoreChangesInFlight = null;
    });
    return this.syncStoreChangesInFlight;
  }

  private async syncStoreChangesInternal(): Promise<void> {
    const syncStartedAt = Date.now();
    this.logger.debug(
      `Syncing store changes for database ${this.store.getId()} in tenant ${this.tenant.getId()}`,
    );
    this.logger.debug(
      `Already processed ${this.processedEntryIds.length} entry IDs`,
    );

    // Cold sync already fetched every entry via the unfiltered scan; reusing that
    // per-doc batch avoids N× scanEntriesSince({ docId }) (HTTP storms on remote).
    const coldSync =
      this.processedEntryCursor == null && this.processedEntryIds.length === 0;

    // Find new entries that we haven't processed yet
    const { entries: newEntryMetadata, nextCursor } =
      await this.getNewEntryMetadataForSync();
    this.logger.debug(`Found ${newEntryMetadata.length} new entries`);

    if (newEntryMetadata.length === 0) {
      this.processedEntryCursor = nextCursor;
      this.logger.debug(`No new entries to process`);
      this.performanceCallback?.onSyncOperation?.({
        operation: "findNewEntries",
        time: Date.now() - syncStartedAt,
        details: {
          newEntryCount: 0,
          processedEntryCount: this.processedEntryIds.length,
        },
      });
      return;
    }

    // Group new entries by document ID
    const entriesByDoc = new Map<string, StoreEntryMetadata[]>();
    for (const entryMeta of newEntryMetadata) {
      if (!entriesByDoc.has(entryMeta.docId)) {
        entriesByDoc.set(entryMeta.docId, []);
      }
      entriesByDoc.get(entryMeta.docId)!.push(entryMeta);
    }

    // Process each document with new entries
    // Use incremental cache updates when possible
    // Process documents in parallel with concurrency limit
    this.logger.debug(
      `Processing ${entriesByDoc.size} documents with new entries`,
    );

    // Helper function to process a single document
    const processDocument = async (
      docId: string,
      entryMetadataList: StoreEntryMetadata[],
    ): Promise<void> => {
      const processStartedAt = Date.now();
      try {
        this.logger.debug(
          `===== Processing document ${docId} with ${entryMetadataList.length} new entry(s) in syncStoreChanges =====`,
        );

        // Check if document is cached
        const cachedDoc = this.getCachedDocument(docId);

        let updatedDoc: InternalDoc | null = null;

        if (cachedDoc) {
          if (await this.dropSealedAccessIfUnwrapFailed(cachedDoc)) {
            this.logger.debug(
              `Dropping cached sealed document ${docId} — newest wrap is not for this user`,
            );
            return;
          }
          // Full rebuild: drop the cached state and materialize the document
          // again, through the access-control path when that is enforced.
          const reloadFully = async () => {
            this.docCache.delete(docId);
            updatedDoc = await this.loadDocumentInternal(docId);
            if (updatedDoc) {
              // New entries triggered this reload, so force the re-emit.
              this.updateIndex(
                docId,
                updatedDoc.lastModified,
                updatedDoc.isDeleted,
                updatedDoc.decryptionKeyId,
                "visible",
                updatedDoc.awaitingWitness ?? false,
                updatedDoc.witnessed ?? false,
                true,
              );
            }
          };
          if (await this.isAclEnforced()) {
            // The incremental path below applies new entries without the
            // access-control gate (docs/accesscontrol.md §10). With access
            // control active, a change by someone the rules do not allow must be
            // quarantined like on a fresh load, so rebuild the document through
            // maybeMaterializeWithAccessControl instead.
            this.logger.debug(
              `Document ${docId} found in cache, access control enforced: full reload`,
            );
            await reloadFully();
            return;
          }
          // Document is cached - try incremental update
          this.logger.debug(
            `Document ${docId} found in cache, attempting incremental update`,
          );
          try {
            updatedDoc = await this.applyNewEntriesToCachedDocument(
              cachedDoc,
              entryMetadataList,
            );
            if (updatedDoc) {
              this.logger.debug(
                `Successfully updated cached document ${docId} incrementally`,
              );
              // Only update index if document actually changed. A non-null
              // result means something observable changed (heads or witness
              // state), so force the changeSeq bump — same-millisecond
              // lastModified collisions must not swallow the re-emit.
              this.updateIndex(
                docId,
                updatedDoc.lastModified,
                updatedDoc.isDeleted,
                updatedDoc.decryptionKeyId,
                "visible",
                updatedDoc.awaitingWitness ?? false,
                updatedDoc.witnessed ?? false,
                true,
              );
              this.logger.debug(
                `Updated index for document ${docId} (lastModified: ${updatedDoc.lastModified}, isDeleted: ${updatedDoc.isDeleted}, awaitingWitness: ${updatedDoc.awaitingWitness ?? false})`,
              );
            } else {
              // The document has these entries already. Usually the index does
              // too (its own writes); a state read from the shared cache may be
              // ahead of it, and then the document has to get into the index
              // and the changefeed now. An identical state changes nothing.
              this.logger.debug(
                `Document ${docId} unchanged after applying new entries`,
              );
              this.updateIndex(
                docId,
                cachedDoc.lastModified,
                cachedDoc.isDeleted,
                cachedDoc.decryptionKeyId,
                "visible",
                cachedDoc.awaitingWitness ?? false,
                cachedDoc.witnessed ?? false,
              );
            }
          } catch (error) {
            // If incremental update fails, fall back to full reload
            this.logger.warn(
              `Incremental update failed for document ${docId}, falling back to full reload:`,
              error,
            );
            await reloadFully();
          }
        } else {
          // Metadata-first startup: avoid full materialization for uncached docs.
          // Index based on doc-lifecycle entries (create/change/delete/undelete) plus
          // doc_snapshot which may be the sole entry after a dense sync.
          // Attachment-only batches should not trigger document index updates.
          const docLifecycleEntries = entryMetadataList.filter(
            (e) =>
              e.entryType === "doc_create" ||
              e.entryType === "doc_change" ||
              e.entryType === "doc_delete" ||
              e.entryType === "doc_undelete" ||
              e.entryType === "doc_snapshot",
          );
          if (docLifecycleEntries.length === 0) {
            this.logger.debug(
              `Skipping metadata-first index for doc ${docId} — no document lifecycle entries (${entryMetadataList.length} attachment/other entries only)`,
            );
          } else {
            // Before indexing, verify the user has the decryption key so that
            // documents the user cannot access do not appear in getAllDocumentIds.
            const representativeEntry = docLifecycleEntries[0];
            // A sealed doc's wrap list rides only on its create and recipient
            // mutation entries, so an incremental batch of plain changes has
            // none. With a cold session cache (fresh session, warm start that
            // skipped reconcileKeyVisibility) the key must come from the doc's
            // full history, or the doc is wrongly flipped to "inaccessible"
            // and that state is persisted with the next cache flush.
            let fullDocMetadata: StoreEntryMetadata[] | undefined;
            let sealedIngestEntries: StoreEntryMetadata[] = docLifecycleEntries;
            if (
              !coldSync &&
              isSealedKeyId(representativeEntry.decryptionKeyId) &&
              !newestRecipientBlock(docLifecycleEntries) &&
              !(await this.tenant.hasDecryptionKey(
                representativeEntry.decryptionKeyId,
              ))
            ) {
              fullDocMetadata = await this.scanAllMetadata(this.store, {
                docId,
              });
              sealedIngestEntries = fullDocMetadata;
            }
            await this.ingestSealed(
              representativeEntry.decryptionKeyId,
              sealedIngestEntries,
            );
            const keyAvailable = await this.canReadWithKey(
              representativeEntry.decryptionKeyId,
              docId,
              coldSync ? entryMetadataList : fullDocMetadata,
            );
            if (!keyAvailable) {
              this.logger.debug(
                `Skipping metadata-first index for doc ${docId} — decryption key "${representativeEntry.decryptionKeyId}" not available`,
              );
              // This is where a device that is still waiting for its keys meets
              // most of the tenant: the doc is skipped before it ever reaches
              // the index, so record it for `getInaccessibleDocumentCount`.
              this.noteInaccessibleDocument(docId);
              const existing = this.index.get(docId);
              if (existing?.accessState === "visible") {
                await this.purgeMaterializedDocument(docId);
                this.updateIndex(
                  docId,
                  existing.lastModified,
                  true,
                  representativeEntry.decryptionKeyId,
                  "inaccessible",
                );
                this.cacheMetaDirty = true;
                this.cacheManager?.markDirty();
              }
            } else {
              // Cold sync: entryMetadataList is already the full doc history from
              // the unfiltered scan. Incremental sync of an uncached doc may only
              // have recent entries, so re-scan that doc for prior lifecycle state.
              const allDocMetadata = coldSync
                ? entryMetadataList
                : (fullDocMetadata ??
                  (await this.scanAllMetadata(this.store, { docId })));
              if (!hasDocumentOrigin(allDocMetadata)) {
                // Changes whose create has not arrived (parallel transfer
                // batches) or never will (refused by the server's access
                // rules). Indexing them would list an id `getDocument` cannot
                // load; the create's arrival indexes the document then.
                this.logger.debug(
                  `Skipping metadata-first index for doc ${docId} — no doc_create (or snapshot) yet`,
                );
                return;
              }
              const mutationEntries = allDocMetadata.filter((e) =>
                this.isDocumentReplayEntry(e),
              );
              // Snapshots compact replay history but should not change the user-visible
              // modification time when the original create/change/delete/undelete entries still exist.
              const entriesForLastModified =
                mutationEntries.length > 0
                  ? mutationEntries
                  : docLifecycleEntries;
              const lastModified = Math.max(
                ...entriesForLastModified.map((e) => e.createdAt),
              );
              const isDeleted = await this.isDeletedForIndex(
                docId,
                allDocMetadata,
              );
              const { awaitingWitness, witnessed } =
                metadataWitnessState(allDocMetadata);
              // Force the re-emit only when the batch contains actual replay
              // entries (create/change/delete/undelete): a snapshot-only batch
              // changes nothing observable and may keep the idempotent skip.
              // Replay entries this instance wrote itself are already indexed
              // (the local write bumped changeSeq), so they only re-emit when
              // the recomputed state differs.
              const batchHasReplayEntries = docLifecycleEntries.some(
                (e) =>
                  this.isDocumentReplayEntry(e) &&
                  !this.locallyIndexedEntryIds.has(e.id),
              );
              this.updateIndex(
                docId,
                lastModified,
                isDeleted,
                representativeEntry.decryptionKeyId,
                "visible",
                awaitingWitness,
                witnessed,
                batchHasReplayEntries,
              );
              // `allDocMetadata` is this document's complete history in both
              // branches above. Keeping it lets the materialization that
              // follows (summary, full-text, a UI read) skip its own per-doc
              // scan — one HTTP request each on a network-backed store.
              // Must come after updateIndex, which invalidates the entry.
              this.rememberScannedEntryMetadata(docId, allDocMetadata);
              this.logger.debug(
                `Metadata-first update for uncached doc ${docId} (lastModified: ${lastModified}, isDeleted: ${isDeleted}, awaitingWitness: ${awaitingWitness})`,
              );
            }
          }
        }
      } catch (error) {
        // Missing symmetric key during live sync: the doc exists in the
        // store but we cannot decrypt it. Treat this as a visibility
        // transition rather than a hard failure:
        //  - If the doc had previously been visible, purge any plaintext
        //    we still hold and flip the index entry to `"inaccessible"`
        //    with a deletion tombstone so view feeds remove it cleanly.
        //  - If the doc was never visible (first time we see it without
        //    a key), we simply skip; `reconcileKeyVisibility` will mark
        //    it appropriately the next time it runs.
        // Either way we advance the processed-entries marker so a
        // subsequent sync doesn't endlessly retry the same untranslatable
        // doc.
        if (error instanceof SymmetricKeyNotFoundError) {
          this.logger.debug(
            `Skipping document ${docId} - missing key: ${error.keyId}`,
          );
          this.noteInaccessibleDocument(docId);
          // Avoid a per-doc scanAllMetadata round-trip here: everything
          // we need is already in this batch's entryMetadataList plus the
          // existing index entry (if any). We do NOT need a second pass
          // over the underlying store - the key is missing, so we just
          // record an inaccessibility tombstone.
          const existing = this.index.get(docId);
          if (existing?.accessState === "visible") {
            const lifecycleEntriesInBatch = entryMetadataList.filter(
              (entry) =>
                entry.entryType === "doc_create" ||
                entry.entryType === "doc_change" ||
                entry.entryType === "doc_delete" ||
                entry.entryType === "doc_undelete" ||
                entry.entryType === "doc_snapshot",
            );
            // Prefer a lifecycle entry from the failing batch for the
            // key id (they all share the same `decryptionKeyId` for a
            // doc), then fall back to any entry, then to the existing
            // index entry. One of these must be present whenever we
            // reach this branch.
            const representative =
              lifecycleEntriesInBatch[0] ?? entryMetadataList[0];
            const decryptionKeyId =
              representative?.decryptionKeyId ?? existing.decryptionKeyId;
            const batchLastModified =
              entryMetadataList.length > 0
                ? maxOf(entryMetadataList, (entry) => entry.createdAt)
                : 0;
            const lastModified = Math.max(
              existing.lastModified,
              batchLastModified,
            );
            await this.purgeMaterializedDocument(docId);
            this.updateIndex(
              docId,
              lastModified,
              true,
              decryptionKeyId,
              "inaccessible",
            );
            this.cacheMetaDirty = true;
            this.cacheManager?.markDirty();
          }
          if (!this.supportsCursorScan(this.store)) {
            this.processedEntryIds.push(
              ...entryMetadataList.map((em) => em.id),
            );
          }
          return;
        }

        this.logger.error(
          `===== ERROR processing document ${docId} in syncStoreChanges =====`,
          error,
        );
        // Re-throw the error so we can see what's happening in the test
        throw error;
      } finally {
        this.performanceCallback?.onSyncOperation?.({
          operation: "processDocument",
          time: Date.now() - processStartedAt,
          details: {
            docId,
            entryCount: entryMetadataList.length,
            cacheHit: this.docCache.has(docId),
          },
        });
      }
    };

    // Sort keys per document, computed once: the comparator runs
    // O(n log n) times, and a cold rebuild sorts every document.
    const minReceiptByDoc = new Map<string, number>();
    const minCreatedAtByDoc = new Map<string, number>();
    for (const [docId, list] of entriesByDoc) {
      minReceiptByDoc.set(
        docId,
        minOf(list, (e) => e.receiptOrder ?? Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER),
      );
      minCreatedAtByDoc.set(docId, minOf(list, (e) => e.createdAt));
    }
    const documentEntries = Array.from(entriesByDoc.entries()).sort((a, b) => {
      // Prefer the store's receiptOrder (unique, reflects the actual write
      // order) so a cold rebuild assigns changeSeqs in the same order the
      // live session did — `createdAt` has millisecond resolution and ties
      // for same-ms writes, which would otherwise flip the feed order to
      // the docId tie-break after a restart.
      const aMinReceipt = minReceiptByDoc.get(a[0])!;
      const bMinReceipt = minReceiptByDoc.get(b[0])!;
      if (aMinReceipt !== bMinReceipt) {
        return aMinReceipt - bMinReceipt;
      }
      const aMinCreatedAt = minCreatedAtByDoc.get(a[0])!;
      const bMinCreatedAt = minCreatedAtByDoc.get(b[0])!;
      if (aMinCreatedAt !== bMinCreatedAt) {
        return aMinCreatedAt - bMinCreatedAt;
      }
      return a[0].localeCompare(b[0]);
    });

    // Deterministic sequential processing ensures stable changefeed ordering.
    for (const [docId, entryMetadataList] of documentEntries) {
      await processDocument(docId, entryMetadataList);
    }

    // Append new entry IDs to our processed list. Only needed for stores
    // without cursor scan (the checkpoint persists them only in that case);
    // cursor-capable stores track progress via processedEntryCursor, so we
    // avoid growing an unbounded in-memory id list.
    if (!this.supportsCursorScan(this.store)) {
      pushAll(this.processedEntryIds, newEntryMetadata.map((em) => em.id));
    }
    for (const entryMeta of newEntryMetadata) {
      this.locallyIndexedEntryIds.delete(entryMeta.id);
      this.locallyAppliedEntryIds.delete(entryMeta.id);
    }
    this.registeredSinceLocalWrite.clear();
    this.processedEntryCursor = nextCursor;
    this.cacheMetaDirty = true;
    this.cacheManager?.markDirty();

    this.logger.debug(
      `Synced ${newEntryMetadata.length} new entries, index now has ${this.index.size} documents`,
    );
    this.performanceCallback?.onSyncOperation?.({
      operation: "findNewEntries",
      time: Date.now() - syncStartedAt,
      details: {
        newEntryCount: newEntryMetadata.length,
        documentCount: entriesByDoc.size,
        indexSize: this.index.size,
      },
    });
  }

  private supportsCursorScan(store: ContentAddressedStore): boolean {
    return typeof store.scanEntriesSince === "function";
  }

  /**
   * Retain a document's complete entry metadata for the materialization that
   * usually follows. Callers must pass the full history — see
   * {@link scannedEntryMetadata}.
   *
   * Skipped for time-travel instances: their scans are cutoff-scoped, and an
   * ad-hoc historical open does not repay the extra invariant.
   */
  private rememberScannedEntryMetadata(
    docId: string,
    metadata: StoreEntryMetadata[],
  ): void {
    if (this.timeTravelDate != null || metadata.length === 0) {
      return;
    }
    // A complete history starts at a create entry, or at a snapshot that
    // compacted one away. Anything else means the scan this came from was
    // truncated, and materializing a document from a truncated DAG yields a
    // wrong document rather than a slow one — drop it and let the
    // per-document scan do the work.
    const hasHistoryBase = metadata.some(
      (entry) =>
        entry.entryType === "doc_create" || entry.entryType === "doc_snapshot",
    );
    if (!hasHistoryBase) {
      this.logger.warn(
        `Not retaining entry metadata for ${docId}: no doc_create or doc_snapshot among ${metadata.length} entries`,
      );
      return;
    }
    this.forgetScannedEntryMetadata(docId);
    if (
      this.scannedEntryMetadataSize + metadata.length >
      MAX_SCANNED_ENTRY_METADATA_ENTRIES
    ) {
      return;
    }
    this.scannedEntryMetadata.set(docId, metadata);
    this.scannedEntryMetadataSize += metadata.length;
  }

  /** Read the retained metadata without consuming it (batch planning). */
  private peekScannedEntryMetadata(docId: string): StoreEntryMetadata[] | null {
    return this.scannedEntryMetadata.get(docId) ?? null;
  }

  /** Consume the retained metadata for a document, if any is held. */
  private takeScannedEntryMetadata(docId: string): StoreEntryMetadata[] | null {
    const metadata = this.scannedEntryMetadata.get(docId);
    if (!metadata) {
      return null;
    }
    this.forgetScannedEntryMetadata(docId);
    return metadata;
  }

  private forgetScannedEntryMetadata(docId: string): void {
    const existing = this.scannedEntryMetadata.get(docId);
    if (!existing) {
      return;
    }
    this.scannedEntryMetadata.delete(docId);
    this.scannedEntryMetadataSize -= existing.length;
  }

  private clearScannedEntryMetadata(): void {
    this.scannedEntryMetadata.clear();
    this.scannedEntryMetadataSize = 0;
  }

  /**
   * Fill {@link scannedEntryMetadata} for the whole database with a single
   * paged scan.
   *
   * The sync walk only retains metadata for the documents it processed, so an
   * open that restored its index from the cache checkpoint starts with an
   * empty map — and a pass over the changefeed then scans once per document.
   * One store-wide scan replaces all of those: it costs a request per 1000
   * entries instead of a request per document.
   *
   * All-or-nothing by necessity. The scan is ordered by receipt order, not by
   * document, so a run stopped halfway would leave arbitrary documents with a
   * partial history — and a partial history materializes a wrong document.
   * If the store holds more entries than the cap allows, nothing is retained
   * and the per-document path stays in charge.
   */
  private async warmScannedEntryMetadataFromStore(): Promise<void> {
    if (
      this.scannedEntryMetadataWarmed ||
      this.timeTravelDate != null ||
      !this.supportsCursorScan(this.store)
    ) {
      return;
    }
    this.scannedEntryMetadataWarmed = true;

    const startedAt = Date.now();
    const byDoc = new Map<string, StoreEntryMetadata[]>();
    let scannedEntries = 0;
    let cursor: StoreScanCursor | null = null;
    const filters = this.mergeTimeTravelScanFilters(undefined);
    while (true) {
      const page: StoreScanResult = await this.withRateLimitBackoff(
        "metadata warm-up scan",
        () => this.store.scanEntriesSince!(cursor, 1000, filters),
      );
      for (const entry of page.entries) {
        const existing = byDoc.get(entry.docId);
        if (existing) {
          existing.push(entry);
        } else {
          byDoc.set(entry.docId, [entry]);
        }
      }
      scannedEntries += page.entries.length;
      if (scannedEntries > MAX_SCANNED_ENTRY_METADATA_ENTRIES) {
        this.scannedEntryMetadataOversized = true;
        this.logger.debug(
          `Metadata warm-up skipped: store holds more than ${MAX_SCANNED_ENTRY_METADATA_ENTRIES} entries`,
        );
        return;
      }
      if (!page.hasMore || !page.nextCursor) {
        break;
      }
      cursor = page.nextCursor;
    }

    for (const [docId, metadata] of byDoc) {
      // Cached documents will not be materialized from this metadata.
      if (this.docCache.has(docId)) {
        continue;
      }
      this.rememberScannedEntryMetadata(docId, metadata);
    }
    // Logged at info: the entries-per-document ratio here is the quickest
    // answer to "does this database have the history I expect?".
    this.logger.info(
      `Metadata warm-up scanned ${scannedEntries} entries and retained ` +
        `${this.scannedEntryMetadataSize} for ${this.scannedEntryMetadata.size} ` +
        `document(s) in ${Date.now() - startedAt}ms`,
    );
  }

  /**
   * Run a prefetch request, waiting out a rate limit instead of giving up on
   * it. Every other failure propagates to the caller, which treats a failed
   * prefetch as a miss and falls back to the per-document path.
   */
  private async withRateLimitBackoff<T>(
    description: string,
    run: () => Promise<T>,
  ): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await run();
      } catch (error) {
        const delayMs = rateLimitRetryDelayMs(error, attempt);
        if (delayMs == null) {
          throw error;
        }
        this.logger.debug(
          `${description} rate limited; retrying in ${delayMs}ms (attempt ${attempt + 1})`,
        );
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }

  private async scanAllMetadata(
    store: ContentAddressedStore,
    filters?: StoreScanFilters,
  ): Promise<StoreEntryMetadata[]> {
    const effectiveFilters = this.mergeTimeTravelScanFilters(filters);
    if (!this.supportsCursorScan(store)) {
      let entries: StoreEntryMetadata[];
      if (filters?.docId) {
        entries = await store.findNewEntriesForDoc([], filters.docId);
      } else {
        entries = await store.findNewEntries([]);
      }
      if (effectiveFilters?.entryTypes?.length) {
        const allowedTypes = new Set(effectiveFilters.entryTypes);
        entries = entries.filter((entry) => allowedTypes.has(entry.entryType));
      }
      if (effectiveFilters?.creationDateFrom != null) {
        entries = entries.filter(
          (entry) => entry.createdAt >= effectiveFilters.creationDateFrom!,
        );
      }
      if (effectiveFilters?.creationDateUntil != null) {
        entries = entries.filter(
          (entry) => entry.createdAt < effectiveFilters.creationDateUntil!,
        );
      }
      return this.applyTimeTravelFilter(entries);
    }

    const all: StoreEntryMetadata[] = [];
    let cursor: StoreScanCursor | null = null;

    while (true) {
      const page = await store.scanEntriesSince!(
        cursor,
        1000,
        effectiveFilters,
      );
      pushAll(all, this.filterTimeTravelPage(page.entries));
      cursor = page.nextCursor;
      if (!page.hasMore) {
        break;
      }
    }

    return all;
  }

  private async getNewEntryMetadataForSync(): Promise<{
    entries: StoreEntryMetadata[];
    nextCursor: StoreScanCursor | null;
  }> {
    const startedAt = Date.now();
    if (!this.supportsCursorScan(this.store)) {
      const result = this.applyTimeTravelFilter(
        await this.store.findNewEntries(this.processedEntryIds),
      );
      this.performanceCallback?.onSyncOperation?.({
        operation: "findNewEntries",
        time: Date.now() - startedAt,
        details: {
          mode: "knownIds",
          resultCount: result.length,
          processedEntryCount: this.processedEntryIds.length,
        },
      });
      return {
        entries: result,
        nextCursor: this.processedEntryCursor,
      };
    }

    const allNew: StoreEntryMetadata[] = [];
    let cursor = this.processedEntryCursor;

    while (true) {
      const page = await this.store.scanEntriesSince!(
        cursor,
        1000,
        this.mergeTimeTravelScanFilters(),
      );
      pushAll(allNew, this.filterTimeTravelPage(page.entries));
      cursor = page.nextCursor;
      if (!page.hasMore) {
        break;
      }
    }

    this.performanceCallback?.onSyncOperation?.({
      operation: "findNewEntries",
      time: Date.now() - startedAt,
      details: {
        mode: "cursorScan",
        resultCount: allNew.length,
        cursor,
      },
    });
    return {
      entries: allNew,
      nextCursor: cursor,
    };
  }

  private getStoreBloomSummary(
    store: ContentAddressedStore,
  ): Promise<StoreIdBloomSummary | null> {
    return getStoreBloomSummary(store, this.logger);
  }

  /** Persist a sync scan cursor and schedule a checkpoint flush. */
  private saveSyncScanCursor(
    key: string,
    record: {
      sourceEpoch: string;
      targetEpoch: string;
      cursor: StoreScanCursor;
    },
  ): void {
    const existing = this.syncScanCursors.get(key);
    if (
      existing &&
      existing.sourceEpoch === record.sourceEpoch &&
      existing.targetEpoch === record.targetEpoch &&
      existing.cursor.receiptOrder === record.cursor.receiptOrder &&
      existing.cursor.id === record.cursor.id
    ) {
      return;
    }
    this.syncScanCursors.set(key, record);
    this.cacheMetaDirty = true;
    this.cacheManager?.markDirty();
  }

  private filterMissingIds(
    targetStore: ContentAddressedStore,
    candidateIds: string[],
    bloom: StoreIdBloomSummary | null,
  ): Promise<string[]> {
    return filterMissingIds(targetStore, candidateIds, bloom);
  }

  /**
   * Normalize the polymorphic putEntries result (`void`, receipts array, or
   * structured {@link PutEntriesAck}) into receipts + per-entry rejections.
   */
  private static normalizePutResult(
    putResult: void | StoreEntryMetadata[] | PutEntriesAck,
  ): { receipts: StoreEntryMetadata[]; batchRejected: RejectedPutEntry[] } {
    if (Array.isArray(putResult)) {
      return { receipts: putResult, batchRejected: [] };
    }
    if (putResult && typeof putResult === "object") {
      return {
        receipts: putResult.receipts ?? [],
        batchRejected: putResult.rejected ?? [],
      };
    }
    return { receipts: [], batchRejected: [] };
  }

  /**
   * Expose this database's persisted {@link syncScanCursors} map to the shared
   * store-transfer helper. The map lives in the metadata checkpoint, so saving
   * a cursor also marks the cache dirty.
   */
  private syncCursorStore(): SyncScanCursorStore {
    return {
      get: (key) => this.syncScanCursors.get(key) ?? null,
      save: (key, record) => this.saveSyncScanCursor(key, record),
      delete: (key) => {
        this.syncScanCursors.delete(key);
      },
    };
  }

  private async syncEntriesFromStore(
    sourceStore: ContentAddressedStore,
    targetStore: ContentAddressedStore,
    options?: SyncOptions,
    onPageTransferred?: () => Promise<void>,
  ): Promise<{
    transferred: number;
    transferredBytes?: number;
    scanned: number;
    cancelled: boolean;
    rejected?: RejectedPutEntry[];
  }> {
    const signal = options?.signal;
    setSyncAbortSignalOnStore(sourceStore, signal);
    setSyncAbortSignalOnStore(targetStore, signal);
    try {
      if (options?.mode === "dense") {
        return await this.syncEntriesFromStoreDense(
          sourceStore,
          targetStore,
          options,
        );
      }
      // Client rejection semantics: the scan cursor advances past a rejected
      // entry so a single corrupt or forged entry cannot block this database's
      // push sync forever (docs/network-sync-protocol.md §5.7.6). The
      // server-to-server replicator passes `"hold"` instead, because there a
      // rejection usually means "the peer has not replicated the directory
      // yet" and skipping would drop the entry permanently.
      return await syncEntriesBetweenStores(sourceStore, targetStore, options, {
        logger: this.logger,
        cursors: this.syncCursorStore(),
        rejectionPolicy: "advance",
        onPageTransferred,
      });
    } catch (error) {
      if (signal?.aborted) {
        this.logger.info("Sync cancelled by abort signal");
        return { transferred: 0, scanned: 0, cancelled: true };
      }
      throw error;
    } finally {
      setSyncAbortSignalOnStore(sourceStore, undefined);
      setSyncAbortSignalOnStore(targetStore, undefined);
    }
  }

  /**
   * Dense sync: transfer only the entries required to reconstruct the latest
   * state of each document, using the batch materialization planner to skip
   * historical entries already superseded by snapshots.
   *
   * Algorithm:
   * 1. Discover all documents on the source via `doc_create` metadata.
   * 2. Also fetch `doc_delete` and `doc_undelete` metadata so lifecycle markers are transferred.
   * 3. Ask the source's batch planner for the optimal replay set per document.
   * 4. Merge all entry IDs: doc_create + doc_delete + doc_undelete + snapshot + uncovered changes.
   * 5. Filter out IDs the target already has (bloom + exact check).
   * 6. Transfer only the missing entries.
   *
   * Attachment chunks are intentionally skipped — they are not part of the
   * Automerge document DAG and can be fetched on demand when accessed.
   */
  private async syncEntriesFromStoreDense(
    sourceStore: ContentAddressedStore,
    targetStore: ContentAddressedStore,
    options?: SyncOptions,
  ): Promise<{
    transferred: number;
    transferredBytes?: number;
    scanned: number;
    cancelled: boolean;
    rejected?: RejectedPutEntry[];
  }> {
    const onProgress = options?.onProgress;

    onProgress?.({
      phase: "preparing",
      message: "Dense sync: discovering documents on source...",
      transferredEntries: 0,
      scannedEntries: 0,
    });

    if (options?.signal?.aborted) {
      return { transferred: 0, scanned: 0, cancelled: true };
    }

    // ── Phase 1: discover documents ──────────────────────────────────
    const docCreateEntries = await sourceStore.findEntries(
      "doc_create",
      null,
      null,
    );
    const docDeleteEntries = await sourceStore.findEntries(
      "doc_delete",
      null,
      null,
    );
    const docUndeleteEntries = await sourceStore.findEntries(
      "doc_undelete",
      null,
      null,
    );
    const docIds = [...new Set(docCreateEntries.map((e) => e.docId))];

    this.logger.info(`Dense sync: found ${docIds.length} documents on source`);

    if (docIds.length === 0) {
      return { transferred: 0, scanned: 0, cancelled: false };
    }

    if (options?.signal?.aborted) {
      return { transferred: 0, scanned: 0, cancelled: true };
    }

    // ── Phase 2: batch plan on source ────────────────────────────────
    onProgress?.({
      phase: "planning",
      message: `Dense sync: computing materialization plans for ${docIds.length} documents...`,
      transferredEntries: 0,
      scannedEntries: docIds.length,
    });

    const batchPlan =
      await sourceStore.planDocumentMaterializationBatch(docIds);

    // ── Phase 3: collect needed entry IDs ────────────────────────────
    const neededIds = new Set<string>();

    for (const entry of docCreateEntries) {
      neededIds.add(entry.id);
    }
    for (const entry of docDeleteEntries) {
      neededIds.add(entry.id);
    }
    for (const entry of docUndeleteEntries) {
      neededIds.add(entry.id);
    }
    for (const plan of batchPlan.plans) {
      if (plan.snapshotEntryId) {
        neededIds.add(plan.snapshotEntryId);
      }
      for (const id of plan.entryIdsToApply) {
        neededIds.add(id);
      }
    }

    this.logger.info(
      `Dense sync: planner identified ${neededIds.size} required entries ` +
        `(from ${docIds.length} documents)`,
    );

    if (options?.signal?.aborted) {
      return { transferred: 0, scanned: neededIds.size, cancelled: true };
    }

    // ── Phase 4: filter out entries the target already has ───────────
    const allNeededArray = Array.from(neededIds);
    const targetBloom = await this.getStoreBloomSummary(targetStore);
    const missingIds = await this.filterMissingIds(
      targetStore,
      allNeededArray,
      targetBloom,
    );

    this.logger.info(
      `Dense sync: ${missingIds.length} entries to transfer ` +
        `(${allNeededArray.length - missingIds.length} already present)`,
    );

    if (missingIds.length === 0) {
      return {
        transferred: 0,
        scanned: allNeededArray.length,
        cancelled: false,
      };
    }

    if (options?.signal?.aborted) {
      return {
        transferred: 0,
        scanned: allNeededArray.length,
        cancelled: true,
      };
    }

    // ── Phase 5: transfer missing entries in pages ───────────────────
    const pageSize = options?.pageSize ?? 500;
    let transferred = 0;
    let transferredBytes = 0;
    const rejected: RejectedPutEntry[] = [];

    for (let offset = 0; offset < missingIds.length; offset += pageSize) {
      if (options?.signal?.aborted) {
        return {
          transferred,
          transferredBytes,
          scanned: allNeededArray.length,
          cancelled: true,
          rejected,
        };
      }

      const batch = missingIds.slice(offset, offset + pageSize);
      const entries = await sourceStore.getEntries(batch);
      const putResult = await targetStore.putEntries(entries);
      // Persist any witness receipts back onto the local source (see push path
      // in transferEntriesInBatches; docs/accesscontrol.md §5.3). sync-v5
      // targets return a structured ack that additionally carries per-entry
      // rejections (signature-class failures the remote skipped) — surface
      // them instead of silently counting rejected entries as transferred:
      // a dropped lifecycle entry (e.g. doc_delete) would otherwise leave the
      // target believing the document is still alive.
      const { receipts, batchRejected } =
        BaseMindooDB.normalizePutResult(putResult);
      if (receipts.length > 0 && sourceStore.applyWitnessReceipts) {
        await sourceStore.applyWitnessReceipts(receipts);
      }
      const rejectedIds =
        batchRejected.length > 0
          ? new Set(batchRejected.map((entry) => entry.id))
          : null;
      if (rejectedIds) {
        pushAll(rejected, batchRejected);
        this.logger.warn(
          `Dense sync: target rejected ${batchRejected.length} of ${entries.length} entries in batch at offset ${offset}`,
        );
      }
      for (const entry of entries) {
        if (rejectedIds?.has(entry.id)) {
          continue;
        }
        transferredBytes += entry.encryptedSize ?? entry.encryptedData.length;
      }
      transferred += entries.length - batchRejected.length;

      onProgress?.({
        phase: "transferring",
        message: `Dense sync: transferred ${transferred}/${missingIds.length} entries`,
        transferredEntries: transferred,
        transferredBytes,
        scannedEntries: allNeededArray.length,
        totalSourceEntries: allNeededArray.length,
      });
    }

    this.logger.info(
      `Dense sync complete: transferred ${transferred} entries` +
        (rejected.length > 0 ? `, ${rejected.length} rejected by target` : ""),
    );
    return {
      transferred,
      transferredBytes,
      scanned: allNeededArray.length,
      cancelled: false,
      rejected,
    };
  }

  getStore(): ContentAddressedStore {
    return this.store;
  }

  getAttachmentStore(): ContentAddressedStore {
    return this.attachmentStore;
  }

  async reclaimIncompleteAttachmentUploads(options?: {
    minAgeMs?: number;
  }): Promise<IncompleteAttachmentUploadReclaimResult> {
    const minAgeMs = options?.minAgeMs ?? 5 * 60 * 1000;
    const cutoff = semanticNow() - minAgeMs;
    const ledgers = await this.store.findEntries(
      "pending_attachment_upload",
      null,
      cutoff,
    );
    const result: IncompleteAttachmentUploadReclaimResult = {
      scannedLedgers: ledgers.length,
      reclaimedUploads: 0,
      reclaimedChunks: 0,
      keptCommittedUploads: 0,
      keptRecentUploads: 0,
    };

    for (const ledger of ledgers) {
      const attachmentId = ledger.attachmentId;
      if (!attachmentId) {
        continue;
      }
      if ((ledger.uploadStartedAt ?? ledger.createdAt) > cutoff) {
        result.keptRecentUploads++;
        continue;
      }

      const liveDoc = await this.getDocument(ledger.docId).catch(() => null);
      if (
        liveDoc
          ?.getAttachments()
          .some((attachment) => attachment.attachmentId === attachmentId)
      ) {
        await this.clearPendingAttachmentUploadLedger(attachmentId);
        result.keptCommittedUploads++;
        continue;
      }

      const docEntries = await this.scanAllMetadata(this.store, {
        docId: ledger.docId,
      });
      const mentionedByHistory = docEntries.some((entry) =>
        entry.attachmentIds?.includes(attachmentId),
      );
      if (mentionedByHistory) {
        await this.clearPendingAttachmentUploadLedger(attachmentId);
        result.keptCommittedUploads++;
        continue;
      }

      const deletedChunks =
        (await this.getEffectiveAttachmentStore().deleteEntriesForAttachment?.(
          ledger.docId,
          attachmentId,
        )) ?? 0;
      await this.clearPendingAttachmentUploadLedger(attachmentId);
      result.reclaimedUploads++;
      result.reclaimedChunks += deletedChunks;
    }

    if (result.scannedLedgers > 0) {
      this.logger.info(
        `[idb-orphan-sweep] reclaimed ${result.reclaimedUploads} incomplete uploads (${result.reclaimedChunks} chunks), kept ${result.keptCommittedUploads} committed, kept ${result.keptRecentUploads} recent`,
      );
    }

    return result;
  }

  getTenant(): MindooTenant {
    return this.ownerTenant;
  }

  async createDocument(options?: CreateOptions): Promise<MindooDoc> {
    return this.createDocumentInternal(options ?? {});
  }

  /**
   * @deprecated Use `createDocument({ decryptionKeyId })` instead.
   */
  async createEncryptedDocument(decryptionKeyId?: string): Promise<MindooDoc> {
    return this.createDocumentInternal({ decryptionKeyId });
  }

  /**
   * @deprecated Use `createDocument({ signingKeyPair, signingKeyPassword, decryptionKeyId })` instead.
   */
  async createDocumentWithSigningKey(
    signingKeyPair: SigningKeyPair,
    signingKeyPassword: string,
    decryptionKeyId?: string,
  ): Promise<MindooDoc> {
    return this.createDocumentInternal({
      signingKeyPair,
      signingKeyPassword,
      decryptionKeyId,
    });
  }

  /**
   * Bulk-create documents in a single append-only store write.
   *
   * Semantically equivalent to calling {@link createDocument} once per input,
   * with these bulk-oriented differences:
   * - All produced store entries are written through ONE `putEntries()` call,
   *   so IndexedDB-backed stores commit the whole batch in a single readwrite
   *   transaction instead of one per document.
   * - Custom-id documents MAY combine `id` with `initialValues`: the values are
   *   applied as a separate `doc_change` entry on top of the deterministic
   *   seed change, and both entries land in the same batch. (The single-create
   *   path rejects this combination and requires a follow-up `changeDoc()`.)
   * - Freshly created documents are cached but intentionally NOT added to the
   *   dirty-doc tracking: their entries are already durable in the store, so
   *   an L1 eviction can always re-materialize them. This avoids the per-doc
   *   flush-before-evict L2 write storm during large imports.
   * - Snapshot scheduling is skipped (fresh documents cannot exceed the
   *   snapshot threshold).
   *
   * Existing custom-id documents keep the idempotent single-create semantics:
   * the existing document is returned (tombstones are undeleted first) and any
   * `initialValues` are applied as a follow-up change.
   *
   * Fail-fast: invalid inputs are rejected up front, and a denied ACL
   * precheck rejects the whole call before any fresh document is written.
   */
  async createDocuments(inputs: CreateOptions[]): Promise<MindooDoc[]> {
    this.assertWritable("createDocuments");
    for (const input of inputs) this.assertDraftMayWrite(input.id);
    if (inputs.length === 0) {
      return [];
    }
    this.logger.info(`Bulk-creating ${inputs.length} documents`);

    // Fail-fast input validation BEFORE any write: an invalid input anywhere
    // in the batch must reject the whole call without side effects.
    for (const input of inputs) {
      const options = input ?? {};
      if (
        (options.signingKeyPair !== undefined) !==
        (options.signingKeyPassword !== undefined)
      ) {
        throw new Error(
          "createDocuments: signingKeyPair and signingKeyPassword must be provided together",
        );
      }
      if (options.id !== undefined && !CUSTOM_DOC_ID_REGEX.test(options.id)) {
        throw new Error(
          `createDocuments: invalid document id "${options.id}". ` +
            `Custom document IDs must match ${CUSTOM_DOC_ID_REGEX.source}.`,
        );
      }
      this.validateIdPrefixOption("createDocuments", options);
      this.validateAssumeUniqueIdOption("createDocuments", options);
      if ((options.attachments?.length ?? 0) > 0) {
        throw new Error("createDocuments: attachments are only supported by createDocument()");
      }
      encodeChangeAttribution(options.attribution);
    }

    const results: Array<MindooDoc | null> = new Array(inputs.length).fill(
      null,
    );
    const prepared: Array<{
      index: number;
      internalDoc: InternalDoc;
      entries: StoreEntry[];
    }> = [];

    for (let index = 0; index < inputs.length; index++) {
      const options = inputs[index] ?? {};

      if (options.id !== undefined) {
        // Metadata-only existence probe via the store's docId index (cheap even
        // on IndexedDB); avoids a full materialization for the common
        // fresh-document case.
        const existingMetadata = await this.store.findNewEntriesForDoc(
          [],
          options.id,
        );
        if (existingMetadata.length > 0) {
          // Idempotent path (rare during bulk imports): reuse the single-create
          // semantics (returns the existing doc, undeletes tombstones) and
          // apply initialValues as a follow-up change, mirroring the non-bulk
          // create + changeDoc flow.
          const { initialValues, ...rest } = options;
          const existingDoc = await this.createDocumentInternal(rest);
          const valueEntries = initialValues
            ? Object.entries(initialValues).filter(
                ([k, v]) => !k.startsWith("_") && v !== undefined,
              )
            : [];
          if (valueEntries.length > 0) {
            await this.changeDocInternal(
              existingDoc,
              (mutable) => {
                const data = mutable.getData() as Record<string, unknown>;
                for (const [key, value] of valueEntries) {
                  data[key] = value;
                }
              },
              options.signingKeyPair,
              options.signingKeyPassword,
              options.bypassAccessControlPrecheck,
              undefined,
              undefined,
              options.attribution,
            );
          }
          results[index] = existingDoc;
          continue;
        }
      }

      const preparedDoc = await this.prepareFreshDocumentCreate(options);
      prepared.push({ index, ...preparedDoc });
    }

    const allEntries: StoreEntry[] = [];
    for (const preparedDoc of prepared) {
      pushAll(allEntries, preparedDoc.entries);
    }
    if (allEntries.length > 0) {
      await this.putLocalEntries(allEntries);
    }

    for (const { index, internalDoc } of prepared) {
      await this.storeCachedDocument(internalDoc);
      this.updateIndex(
        internalDoc.id,
        internalDoc.lastModified,
        false,
        internalDoc.decryptionKeyId,
        "visible",
        internalDoc.awaitingWitness ?? false,
        internalDoc.witnessed ?? false,
      );
      this.prepareSummaryEntry(internalDoc);
      results[index] = this.wrapDocument(internalDoc);
    }

    if (prepared.length > 0) {
      // One metadata-checkpoint invalidation for the whole batch. The created
      // docs are intentionally NOT added to dirtyDocIds (see method docs).
      this.cacheMetaDirty = true;
      this.cacheManager?.markDirty();
    }

    this.logger.info(
      `Bulk-created ${prepared.length} documents (${inputs.length - prepared.length} already existed)`,
    );
    return results as MindooDoc[];
  }

  /**
   * Validate `CreateOptions.assumeUniqueId`: only meaningful for a
   * caller-provided `id` (generated ids are unique by construction).
   */
  private validateAssumeUniqueIdOption(
    methodName: string,
    options: CreateOptions,
  ): void {
    if (options.assumeUniqueId && options.id === undefined) {
      throw new Error(
        `${methodName}: assumeUniqueId requires a caller-provided id`,
      );
    }
  }

  /**
   * Validate `CreateOptions.idPrefix`: mutually exclusive with `id` and must
   * match {@link DOC_ID_PREFIX_REGEX}.
   */
  private validateIdPrefixOption(
    methodName: string,
    options: CreateOptions,
  ): void {
    if (options.idPrefix === undefined) {
      return;
    }
    if (options.id !== undefined) {
      throw new Error(`${methodName}: id and idPrefix are mutually exclusive`);
    }
    if (!DOC_ID_PREFIX_REGEX.test(options.idPrefix)) {
      throw new Error(
        `${methodName}: invalid idPrefix "${options.idPrefix}". ` +
          `ID prefixes must match ${DOC_ID_PREFIX_REGEX.source}.`,
      );
    }
  }

  /**
   * Normalize a caller-supplied listing/iteration `idPrefix`, tolerating one or
   * more trailing `_` a developer may append when they don't know the exact
   * syntax (e.g. `"cls_"` → `"cls"`). Valid prefixes never contain `_` (see
   * {@link DOC_ID_PREFIX_REGEX}), so trimming trailing underscores is lossless
   * and makes `matchesDocIdPrefix` re-add the single boundary `_` consistently.
   * Returns `undefined` for an absent or now-empty prefix (i.e. "no filter").
   */
  private normalizeIdPrefixFilter(
    idPrefix?: string | readonly string[],
  ): string[] | undefined {
    return normalizeDocIdPrefixes(idPrefix);
  }


  /**
   * Generate a fresh document id (`<prefix>_<24-char-objectid>`, or the
   * bare ObjectId without a prefix) that does not collide with any document
   * already present in the local index. A collision is practically impossible
   * (128-bit UUID7), so this is only a cheap O(1) safety net reusing the
   * existing index lookup — no extra bookkeeping.
   */
  private generateUnusedDocId(prefix?: string): string {
    for (;;) {
      const candidate = generateDocId(prefix);
      if (!this.index.has(candidate)) {
        return candidate;
      }
    }
  }

  /**
   * Internal method to create a new document.
   *
   * Handles the creation flavors expressible through `CreateOptions`:
   * - generated ID (time-sortable MongoDB-style ObjectId), current user signs,
   *   default tenant key
   * - generated ID with custom signing key (e.g. directory admin operations)
   * - generated ID with a caller-provided `idPrefix` (`<prefix>_<objectId>`)
   * - caller-provided ID, current user signs (idempotent on existing IDs)
   * - caller-provided ID with custom signing key
   *
   * For caller-provided IDs the initial Automerge change is seeded from a
   * deterministic, hard-coded change so that two replicas creating the same
   * custom ID converge when synced (see `getCustomIdInitialChangeBytes`).
   * Prefix-generated IDs are unique by construction, so they take the
   * generated-ID path: one `doc_create` entry with `initialValues` baked in.
   */
  private async createDocumentInternal(
    options: CreateOptions,
  ): Promise<MindooDoc> {
    this.assertDraftMayWrite(options.id);
    this.assertWritable("createDocument");
    const { signingKeyPair, signingKeyPassword } = options;
    if ((signingKeyPair !== undefined) !== (signingKeyPassword !== undefined)) {
      throw new Error(
        "createDocument: signingKeyPair and signingKeyPassword must be provided together",
      );
    }
    const useCustomSigningKey =
      signingKeyPair !== undefined && signingKeyPassword !== undefined;
    const useCustomDocId = options.id !== undefined;
    this.validateIdPrefixOption("createDocument", options);
    this.validateAssumeUniqueIdOption("createDocument", options);
    // A caller-provided id needs the deterministic seed change UNLESS the
    // caller asserts the id is random/unique (`assumeUniqueId`): convergence
    // of concurrent same-id creates is then not a concern and the create can
    // follow the generated-ID path (initialValues baked into doc_create).
    const useDeterministicSeed = useCustomDocId && !options.assumeUniqueId;
    // Validated before anything is written. The deterministic seed change of a
    // convergent custom id is fixed bytes and cannot carry it.
    const changeMessage = encodeChangeAttribution(options.attribution);

    // Sanitize caller-provided initial values: internal/reserved fields (those
    // starting with "_", e.g. "_attachments") are managed by MindooDB and must
    // not be seeded by callers. `undefined` values are treated as "not set"
    // (Automerge cannot represent undefined).
    // `MindooValue` typed values become CRDT values here (this also validates
    // them before anything is written).
    const initialValueEntries = options.initialValues
      ? Object.entries(options.initialValues)
          .filter(([k, v]) => !k.startsWith("_") && v !== undefined)
          .map(([k, v]): [string, unknown] => [k, this.hydrateTypedValues(this.forField([k], v))])
      : [];
    const hasInitialValues = initialValueEntries.length > 0;

    if (useCustomDocId) {
      if (!CUSTOM_DOC_ID_REGEX.test(options.id!)) {
        throw new Error(
          `createDocument: invalid document id "${options.id}". ` +
            `Custom document IDs must match ${CUSTOM_DOC_ID_REGEX.source}.`,
        );
      }
      // Convergent custom-ID documents are seeded with a hard-coded initial
      // change so that independent replicas converge on the same Automerge
      // hash. Baking caller values into that change would diverge the hash per
      // content, so initialValues is unsupported on the deterministic-seed
      // path in v1. Create the document first, then apply values via
      // changeDoc() — or assert `assumeUniqueId` for random ids.
      if (useDeterministicSeed && hasInitialValues) {
        throw new Error(
          "createDocument: initialValues is not supported together with a custom id; " +
            "create the document, then apply values with changeDoc().",
        );
      }
      if (useDeterministicSeed && options.recipients !== undefined) {
        throw new Error(
          "createDocument: recipients is not supported together with a convergent custom id; " +
            "pass assumeUniqueId for random ids.",
        );
      }
      if (useDeterministicSeed && options.groupKeyDocId !== undefined) {
        throw new Error(
          "createDocument: groupKeyDocId is not supported together with a convergent custom id; " +
            "pass assumeUniqueId for random ids.",
        );
      }
      if (useDeterministicSeed && (options.attachments?.length ?? 0) > 0) {
        throw new Error(
          "createDocument: attachments are not supported together with a convergent custom id; " +
            "pass assumeUniqueId, or add them with changeDoc().",
        );
      }
    }

    const signerPublicKey = await this.resolveSignerPublicKey(
      useCustomSigningKey ? signingKeyPair : undefined,
    );
    const createUsernameHash = this.usernameHashFromRecord(
      Object.fromEntries(initialValueEntries),
    );
    // The id is settled before the write gate because it decides which rule
    // applies in `userdirectory`: a personal document is recognized by its id.
    const docId = useCustomDocId
      ? options.id!
      : this.generateUnusedDocId(options.idPrefix);
    await this.assertBuiltinWriteAllowed(
      "doc_create",
      signerPublicKey,
      createUsernameHash,
      docId,
    );

    // Idempotent create: when a caller-provided id already exists locally,
    // return the existing document instead of producing a duplicate doc_create.
    if (useCustomDocId) {
      const existing = await this.loadDocumentInternal(docId);
      if (existing) {
        if (existing.isDeleted) {
          this.logger.debug(
            `Document ${docId} exists as a tombstone; undeleting existing custom-id document`,
          );
          await this.undeleteDocInternal(
            docId,
            signingKeyPair,
            signingKeyPassword,
            undefined,
            options.attribution,
          );
          const undeleted = await this.loadDocumentInternal(docId);
          if (!undeleted || undeleted.isDeleted) {
            throw new Error(`Document ${docId} could not be undeleted`);
          }
          return this.wrapDocument(undeleted);
        }
        this.logger.debug(
          `Document ${docId} already exists locally; returning existing document`,
        );
        return this.wrapDocument(existing);
      }
    }

    const keyId = await this.resolveCreateKeyId(options, docId);
    this.logger.debug(
      `Creating document ${docId} with key ${keyId}${useCustomSigningKey ? " using custom signing key" : ""}${useCustomDocId ? " with caller-provided id" : ""}`,
    );

    // Build the initial Automerge document and its first change bytes.
    //
    // For UUID7 documents (and unique-by-assertion custom ids) we use the
    // historical path (Automerge.init + change). For convergent custom-ID
    // documents we apply a hard-coded initial change so that independent
    // replicas using the same id produce the same Automerge hash and
    // `doc_create` entry id, allowing later changes to merge.
    const now = semanticNow();
    const sealedCreate = await this.prepareSealedCreate(
      options,
      docId,
      keyId,
      now,
      signerPublicKey,
    );
    let newDoc: AutomergeTypes.Doc<MindooDocPayload>;
    let changeBytes: Uint8Array;
    if (useDeterministicSeed) {
      this.logger.debug(
        `Seeding custom-id document ${docId} with hard-coded initial Automerge change`,
      );
      changeBytes = getCustomIdInitialChangeBytes();
      try {
        const fresh = Automerge.init<MindooDocPayload>();
        const [appliedDoc] = Automerge.applyChanges(fresh, [changeBytes]);
        newDoc = appliedDoc;
        if (this.isDebugEnabled())
          this.logger.debug(
            `Applied hard-coded initial change, heads: ${JSON.stringify(Automerge.getHeads(newDoc))}`,
          );
      } catch (error) {
        this.logger.error(
          `Error applying hard-coded initial change for document ${docId}:`,
          error,
        );
        throw error;
      }
    } else {
      this.logger.debug(
        `Creating initial Automerge change for document ${docId}`,
      );
      const initialDoc = Automerge.init<MindooDocPayload>();
      // Attachments of the first entry: chunks are written now, under the
      // document's key, and referenced from the doc_create change below.
      const createAttachments: AttachmentReference[] = [];
      for (const attachment of options.attachments ?? []) {
        createAttachments.push(
          await this.addAttachmentInternal(
            docId,
            attachment.data,
            attachment.fileName,
            attachment.mimeType,
            keyId,
            now,
          ),
        );
      }
      try {
        newDoc = Automerge.change(
          initialDoc,
          changeMessage ? { message: changeMessage } : {},
          (doc: MindooDocPayload) => {
            // Store metadata in the document payload
            // We need to modify the document to ensure a change is created
            doc._attachments = createAttachments.map((ref) => ({ ...ref }));
            if (sealedCreate) {
              applyEncryptForCreate(doc, sealedCreate.encryptFor);
            }
            // Seed caller-provided initial values within the same doc_create
            // change so a doc_create Tier 2 rule can evaluate them in the
            // "after" state (docs/accesscontrol.md §6.3, §9).
            for (const [key, value] of initialValueEntries) {
              this.assignHydrated(doc, key, value);
            }
          },
        );
        if (this.isDebugEnabled())
          this.logger.debug(
            `Successfully created Automerge change, document heads: ${JSON.stringify(Automerge.getHeads(newDoc))}`,
          );
      } catch (error) {
        this.logger.error(
          `Error in Automerge.change for document ${docId}:`,
          error,
        );
        throw error;
      }
      this.logger.debug(`Getting change bytes from document ${docId}`);
      const localChange = Automerge.getLastLocalChange(newDoc);
      if (!localChange) {
        throw new Error("Failed to get change bytes from Automerge document");
      }
      changeBytes = localChange;
    }
    this.logger.debug(`Got change bytes: ${changeBytes.length} bytes`);

    // Client-side write-policy precheck (docs/accesscontrol.md §9). Evaluates
    // the full Tier 1 + Tier 2 ruleset for this doc_create and throws
    // AccessDeniedError when denied, before we spend work encrypting/signing and
    // writing. The server witness remains authoritative; this only gives the
    // caller an immediate, meaningful error.
    {
      const signerKey = useCustomSigningKey
        ? signingKeyPair!.publicKey
        : (await this.tenant.getCurrentUserId()).userSigningPublicKey;
      await this.assertWriteAllowed({
        op: "doc_create",
        signerKey,
        isAuthor: true,
        bypass: options.bypassAccessControlPrecheck,
        getAfterDoc: () =>
          this.convertAutomergeToJS(newDoc) as unknown as Record<
            string,
            unknown
          >,
      });
    }

    // Decode the change to get hash and dependencies
    this.logger.debug(`Decoding change to get hash and dependencies`);
    let decodedChange: any;
    try {
      decodedChange = Automerge.decodeChange(changeBytes);
      this.logger.debug(
        `Successfully decoded change, hash: ${decodedChange.hash}, deps: ${decodedChange.deps?.length || 0}`,
      );
    } catch (error) {
      this.logger.error(`Error decoding change for document ${docId}:`, error);
      throw error;
    }
    const automergeHash = decodedChange.hash;
    const automergeDepHashes: string[] = decodedChange.deps || []; // First change has no dependencies

    // Encrypt the change payload first
    this.logger.debug(`Encrypting change payload for document ${docId}`);
    const encryptedPayload = await this.tenant.encryptPayload(
      changeBytes,
      keyId,
    );
    this.logger.debug(
      `Encrypted payload: ${changeBytes.length} -> ${encryptedPayload.length} bytes`,
    );

    // Compute content hash from encrypted data
    const contentHash = await computeContentHash(
      encryptedPayload,
      this.getSubtle(),
    );
    this.logger.debug(
      `Computed content hash: ${contentHash.substring(0, 16)}...`,
    );

    // Generate entry ID with blockchain-like chaining
    const entryId = await generateDocEntryId(
      docId,
      automergeHash,
      automergeDepHashes,
      this.getSubtle(),
    );
    this.logger.debug(`Generated entry ID: ${entryId}`);

    // Resolve Automerge dependency hashes to entry IDs (empty for first change)
    const dependencyIds = await this.ensureAutomergeDepsResolved(
      docId,
      automergeDepHashes,
    );

    // Sign the encrypted payload - either with custom key or current user's key
    let signature: Uint8Array;
    let createdByPublicKey: string;

    if (useCustomSigningKey) {
      this.logger.debug(
        `Signing encrypted payload for document ${docId} with provided key`,
      );
      signature = await this.tenant.signPayloadWithKey(
        encryptedPayload,
        signingKeyPair!,
        signingKeyPassword!,
      );
      createdByPublicKey = signingKeyPair!.publicKey;
    } else {
      this.logger.debug(`Signing encrypted payload for document ${docId}`);
      const currentUser = await this.tenant.getCurrentUserId();
      signature = await this.tenant.signPayload(encryptedPayload);
      createdByPublicKey = currentUser.userSigningPublicKey;
    }
    this.logger.debug(
      `Signed payload, signature length: ${signature.length} bytes`,
    );
    // Remember the creator so $author prechecks on subsequent change/delete
    // operations don't need a metadata scan. `now` is the local createdAt;
    // a later witness may stamp receivedAt, which resolveCreatorInfo picks up
    // on a cache miss. For the local writer, createdAt is sufficient: the
    // creating device is still granted.
    this.creatorInfoCache.set(docId, {
      signingKey: createdByPublicKey,
      trustedTime: now,
    });

    // Snapshot of attachments referenced by the freshly created doc (normally
    // empty; the public create API does not add attachments inline).
    const createAttachmentRefs = this.collectAttachmentRefs(newDoc);

    // Create entry metadata
    const entryMetadata: StoreEntryMetadata = {
      entryType: "doc_create",
      id: entryId,
      contentHash,
      docId,
      dependencyIds,
      createdAt: now,
      createdByPublicKey,
      decryptionKeyId: keyId,
      signature,
      originalSize: changeBytes.length,
      encryptedSize: encryptedPayload.length,
      attachmentRefs:
        createAttachmentRefs.length > 0 ? createAttachmentRefs : undefined,
      recipients: sealedCreate?.recipients,
      entryVersion: CURRENT_STORE_ENTRY_VERSION,
    };
    // Bind the metadata with the author signature (audit finding #5).
    entryMetadata.metadataSignature = await this.computeEntryMetadataSignature(
      entryMetadata,
      useCustomSigningKey ? { signingKeyPair, signingKeyPassword } : undefined,
    );

    // Create full entry object
    const fullEntry: StoreEntry = {
      ...entryMetadata,
      encryptedData: encryptedPayload,
    };

    // Store entry
    await this.putLocalEntries([fullEntry]);

    // Register automerge hash -> entry ID mapping
    this.registerAutomergeHashMapping(docId, automergeHash, entryId);

    // A freshly created entry is versioned and un-witnessed, so the document is
    // awaiting witness until it is pushed and stamped with a `receivedAt`.
    const awaitingWitness = isProvisional(entryMetadata);
    // Witnessed only once a versioned entry carries a `receivedAt`; a brand-new
    // local create is versioned-but-provisional, so it is not yet witnessed.
    const witnessed = isVersioned(entryMetadata) && !awaitingWitness;

    // Create internal document representation
    const internalDoc: InternalDoc = {
      id: docId,
      doc: newDoc,
      createdAt: now,
      lastModified: now,
      decryptionKeyId: keyId,
      isDeleted: false,
      awaitingWitness,
      witnessed,
      sealedRecipients: sealedCreate?.recipients,
    };

    // Update cache and index
    await this.storeCachedDocument(internalDoc);
    this.updateIndex(
      docId,
      internalDoc.lastModified,
      false,
      internalDoc.decryptionKeyId,
      "visible",
      awaitingWitness,
      witnessed,
    );
    this.prepareSummaryEntry(internalDoc);
    this.markDocDirty(docId);

    this.logger.info(`Document ${docId} created successfully`);
    this.logger.debug(
      `Document ${docId} cached and indexed (lastModified: ${internalDoc.lastModified})`,
    );

    return this.wrapDocument(internalDoc);
  }

  /**
   * Build the store entries and in-memory state for one fresh document of a
   * {@link createDocuments} batch WITHOUT writing anything. The caller is
   * responsible for persisting the returned entries (batched `putEntries`)
   * and for cache/index registration afterwards.
   *
   * Mirrors {@link createDocumentInternal} for the fresh-document case, with
   * one bulk-only extension: a custom-id document MAY carry `initialValues`,
   * which are emitted as an extra `doc_change` entry on top of the
   * deterministic seed change so both land in the same store batch.
   */
  private async prepareFreshDocumentCreate(options: CreateOptions): Promise<{
    internalDoc: InternalDoc;
    entries: StoreEntry[];
  }> {
    const { signingKeyPair, signingKeyPassword } = options;
    if ((signingKeyPair !== undefined) !== (signingKeyPassword !== undefined)) {
      throw new Error(
        "createDocuments: signingKeyPair and signingKeyPassword must be provided together",
      );
    }
    const useCustomSigningKey =
      signingKeyPair !== undefined && signingKeyPassword !== undefined;
    const useCustomDocId = options.id !== undefined;
    this.validateIdPrefixOption("createDocuments", options);
    this.validateAssumeUniqueIdOption("createDocuments", options);
    // See createDocumentInternal: `assumeUniqueId` opts a caller-provided id
    // out of the deterministic seed, so initialValues fold into doc_create
    // and the document costs a single store entry.
    const useDeterministicSeed = useCustomDocId && !options.assumeUniqueId;
    const changeMessage = encodeChangeAttribution(options.attribution);
    if (useDeterministicSeed && options.recipients !== undefined) {
      throw new Error(
        "createDocuments: recipients is not supported together with a convergent custom id; pass assumeUniqueId",
      );
    }
    if (useDeterministicSeed && options.groupKeyDocId !== undefined) {
      throw new Error(
        "createDocuments: groupKeyDocId is not supported together with a convergent custom id; pass assumeUniqueId",
      );
    }

    // Sanitize caller-provided initial values: internal/reserved fields are
    // managed by MindooDB and must not be seeded by callers. `undefined`
    // values are treated as "not set" (Automerge cannot represent undefined).
    // `MindooValue` typed values become CRDT values here (this also validates
    // them before anything is written).
    const initialValueEntries = options.initialValues
      ? Object.entries(options.initialValues)
          .filter(([k, v]) => !k.startsWith("_") && v !== undefined)
          .map(([k, v]): [string, unknown] => [k, this.hydrateTypedValues(this.forField([k], v))])
      : [];

    const signerPublicKey = await this.resolveSignerPublicKey(
      useCustomSigningKey ? signingKeyPair : undefined,
    );
    const createUsernameHash = this.usernameHashFromRecord(
      Object.fromEntries(initialValueEntries),
    );
    const docId = useCustomDocId
      ? options.id!
      : this.generateUnusedDocId(options.idPrefix);
    await this.assertBuiltinWriteAllowed(
      "doc_create",
      signerPublicKey,
      createUsernameHash,
      docId,
    );

    const now = semanticNow();
    const keyId = await this.resolveCreateKeyId(options, docId);
    const sealedCreate = await this.prepareSealedCreate(
      options,
      docId,
      keyId,
      now,
      signerPublicKey,
    );

    // Build the initial Automerge document and its first change bytes,
    // following the same seeding rules as the single-create path.
    let seedDoc: AutomergeTypes.Doc<MindooDocPayload>;
    let createChangeBytes: Uint8Array;
    if (useDeterministicSeed) {
      createChangeBytes = getCustomIdInitialChangeBytes();
      const fresh = Automerge.init<MindooDocPayload>();
      const [appliedDoc] = Automerge.applyChanges(fresh, [createChangeBytes]);
      seedDoc = appliedDoc;
    } else {
      const initialDoc = Automerge.init<MindooDocPayload>();
      seedDoc = Automerge.change(
        initialDoc,
        changeMessage ? { message: changeMessage } : {},
        (doc: MindooDocPayload) => {
          doc._attachments = [];
          if (sealedCreate) {
            applyEncryptForCreate(doc, sealedCreate.encryptFor);
          }
          // Seed caller-provided initial values within the same doc_create change
          // so a doc_create Tier 2 rule can evaluate them in the "after" state.
          for (const [key, value] of initialValueEntries) {
            this.assignHydrated(doc, key, value);
          }
        },
      );
      const localChange = Automerge.getLastLocalChange(seedDoc);
      if (!localChange) {
        throw new Error("Failed to get change bytes from Automerge document");
      }
      createChangeBytes = localChange;
    }

    // Convergent custom-id + initialValues (bulk-only): the deterministic seed
    // change must stay byte-identical across replicas, so the values go into a
    // separate follow-up change that ships in the same batch. Unique-by-
    // assertion ids skip this — their values are already in doc_create.
    let finalDoc = seedDoc;
    let valueChangeBytes: Uint8Array | null = null;
    if (useDeterministicSeed && initialValueEntries.length > 0) {
      finalDoc = Automerge.change(
        seedDoc,
        { time: now, message: changeMessage },
        (doc: MindooDocPayload) => {
          for (const [key, value] of initialValueEntries) {
            this.assignHydrated(doc, key, value);
          }
        },
      );
      const localChange = Automerge.getLastLocalChange(finalDoc);
      if (!localChange) {
        throw new Error("Failed to get change bytes from Automerge document");
      }
      valueChangeBytes = localChange;
    }

    // Client-side write-policy precheck (docs/accesscontrol.md §9) against the
    // document's final after-state (seed + initial values), so a doc_create
    // Tier 2 rule sees the same state it would see on the single-create path.
    {
      const signerKey = useCustomSigningKey
        ? signingKeyPair!.publicKey
        : (await this.tenant.getCurrentUserId()).userSigningPublicKey;
      const afterDoc = finalDoc;
      await this.assertWriteAllowed({
        op: "doc_create",
        signerKey,
        isAuthor: true,
        bypass: options.bypassAccessControlPrecheck,
        getAfterDoc: () =>
          this.convertAutomergeToJS(afterDoc) as unknown as Record<
            string,
            unknown
          >,
      });
    }

    // Build the doc_create entry.
    const decodedCreate = Automerge.decodeChange(createChangeBytes);
    const createHash = decodedCreate.hash;
    const createDepHashes: string[] = decodedCreate.deps || [];
    const encryptedPayload = await this.tenant.encryptPayload(
      createChangeBytes,
      keyId,
    );
    const contentHash = await computeContentHash(
      encryptedPayload,
      this.getSubtle(),
    );
    const entryId = await generateDocEntryId(
      docId,
      createHash,
      createDepHashes,
      this.getSubtle(),
    );
    const dependencyIds = await this.ensureAutomergeDepsResolved(
      docId,
      createDepHashes,
    );

    let signature: Uint8Array;
    let createdByPublicKey: string;
    if (useCustomSigningKey) {
      signature = await this.tenant.signPayloadWithKey(
        encryptedPayload,
        signingKeyPair!,
        signingKeyPassword!,
      );
      createdByPublicKey = signingKeyPair!.publicKey;
    } else {
      const currentUser = await this.tenant.getCurrentUserId();
      signature = await this.tenant.signPayload(encryptedPayload);
      createdByPublicKey = currentUser.userSigningPublicKey;
    }
    // Remember the creator so $author prechecks on subsequent change/delete
    // operations don't need a metadata scan. `now` is the local createdAt;
    // a later witness may stamp receivedAt, which resolveCreatorInfo picks up
    // on a cache miss. For the local writer, createdAt is sufficient: the
    // creating device is still granted.
    this.creatorInfoCache.set(docId, {
      signingKey: createdByPublicKey,
      trustedTime: now,
    });

    const createAttachmentRefs = this.collectAttachmentRefs(finalDoc);
    const entryMetadata: StoreEntryMetadata = {
      entryType: "doc_create",
      id: entryId,
      contentHash,
      docId,
      dependencyIds,
      createdAt: now,
      createdByPublicKey,
      decryptionKeyId: keyId,
      signature,
      originalSize: createChangeBytes.length,
      encryptedSize: encryptedPayload.length,
      attachmentRefs:
        createAttachmentRefs.length > 0 ? createAttachmentRefs : undefined,
      recipients: sealedCreate?.recipients,
      entryVersion: CURRENT_STORE_ENTRY_VERSION,
    };
    // Bind the metadata with the author signature (audit finding #5).
    entryMetadata.metadataSignature = await this.computeEntryMetadataSignature(
      entryMetadata,
      useCustomSigningKey ? { signingKeyPair, signingKeyPassword } : undefined,
    );

    const entries: StoreEntry[] = [
      {
        ...entryMetadata,
        encryptedData: encryptedPayload,
      },
    ];
    // Register the mapping BEFORE building the follow-up change entry so its
    // dependency resolution finds the doc_create parent.
    this.registerAutomergeHashMapping(docId, createHash, entryId);

    if (valueChangeBytes) {
      const tempInternalDoc: InternalDoc = {
        id: docId,
        doc: finalDoc,
        createdAt: now,
        lastModified: now,
        decryptionKeyId: keyId,
        isDeleted: false,
      };
      const changeEntry = await this.buildDocChangeStoreEntry({
        internalDoc: tempInternalDoc,
        changeBytes: valueChangeBytes,
        now,
        useCustomKey: useCustomSigningKey,
        signingKeyPair,
        signingKeyPassword,
        attachmentRefs: createAttachmentRefs,
      });
      entries.push(changeEntry);
      const decodedValueChange = Automerge.decodeChange(valueChangeBytes);
      this.registerAutomergeHashMapping(
        docId,
        decodedValueChange.hash,
        changeEntry.id,
      );
    }

    // Freshly created entries are versioned and un-witnessed, so the document
    // is awaiting witness until pushed and stamped with a receipt.
    const awaitingWitness = entries.some(isProvisional);
    const witnessed = entries.some(isVersioned) && !awaitingWitness;

    const internalDoc: InternalDoc = {
      id: docId,
      doc: finalDoc,
      createdAt: now,
      lastModified: now,
      decryptionKeyId: keyId,
      isDeleted: false,
      awaitingWitness,
      witnessed,
      sealedRecipients: sealedCreate?.recipients,
    };

    return { internalDoc, entries };
  }

  async getDocument(docId: string): Promise<MindooDoc> {
    const internalDoc = await this.loadDocumentInternal(docId);

    if (!internalDoc) {
      throw new DocumentNotFoundError(docId);
    }

    if (internalDoc.isDeleted) {
      throw new DocumentDeletedError(docId);
    }

    return this.wrapDocument(internalDoc);
  }

  async getDocumentAtTimestamp(
    docId: string,
    timestamp: number,
  ): Promise<MindooDoc | null> {
    const startedAt = Date.now();
    this.logger.debug(`Getting document ${docId} at timestamp ${timestamp}`);

    // Get all entry metadata for this document
    const allEntryMetadata = await this.scanAllMetadata(this.store, { docId });
    if (allEntryMetadata.length > 0) {
      await this.ingestSealedKeyFromEntries(allEntryMetadata);
    }

    // Filter to document replay metadata plus snapshots up to the timestamp.
    // Attachment chunks are not part of the Automerge replay DAG and must not
    // participate in historical materialization.
    //
    // The slice is then pruned to grounded entries (complete causal chains
    // within the slice). Clock skew or partial sync can put an entry inside
    // `createdAt <= timestamp` while its dependency falls outside; Automerge
    // would silently stash such a change, but the metadata-derived isDeleted
    // below would still count it — pruning keeps content and lifecycle state
    // consistent: the state at `timestamp` is the deterministic merge of all
    // complete causal chains up to that instant.
    const relevantEntries = pruneToGroundedEntries(
      allEntryMetadata
        .filter(
          (em) =>
            em.createdAt <= timestamp &&
            (em.entryType === "doc_create" ||
              em.entryType === "doc_change" ||
              em.entryType === "doc_delete" ||
              em.entryType === "doc_undelete" ||
              em.entryType === "doc_snapshot"),
        )
        .sort((a, b) => a.createdAt - b.createdAt),
    );

    if (relevantEntries.length === 0) {
      this.performanceCallback?.onHistoryOperation?.({
        operation: "getDocumentAtTimestamp",
        docId,
        time: Date.now() - startedAt,
        scannedEntries: 0,
        bounded: false,
      });
      return null; // Document didn't exist at that time
    }

    const metadataById = new Map(
      relevantEntries.map((meta) => [meta.id, meta]),
    );
    const materializationPlan = computeDocumentMaterializationPlan(
      docId,
      relevantEntries,
    );
    let startFromSnapshot = materializationPlan.snapshotEntryId !== null;
    const snapshotMeta = materializationPlan.snapshotEntryId
      ? metadataById.get(materializationPlan.snapshotEntryId) || null
      : null;
    if (startFromSnapshot && !snapshotMeta) {
      this.logger.warn(
        `Planner referenced snapshot ${materializationPlan.snapshotEntryId} not found in metadata for ${docId}; falling back to replay without snapshot`,
      );
      startFromSnapshot = false;
    }

    let doc: AutomergeTypes.Doc<MindooDocPayload> | undefined = undefined;
    if (startFromSnapshot && snapshotMeta) {
      const snapshotEntries = await this.store.getEntries([snapshotMeta.id]);
      if (snapshotEntries.length > 0) {
        const snapshotData = snapshotEntries[0];

        let isValid = false;
        if (await this.shouldSkipLoadedEntryForBuiltin(snapshotData)) {
          this.logger.warn(
            `Admin-only DB: skipping snapshot ${snapshotData.id} not signed by admin key`,
          );
        } else {
          isValid = await this.verifyEntrySignatureForDb(
            snapshotData,
            snapshotData.encryptedData,
          );
        }

        if (!isValid) {
          this.logger.warn(
            `Invalid signature for snapshot ${snapshotData.id}, falling back to replay without snapshot`,
          );
          startFromSnapshot = false;
        } else {
          const decryptedSnapshot = await this.tenant.decryptPayload(
            snapshotData.encryptedData,
            snapshotData.decryptionKeyId,
          );
          doc = Automerge.load<MindooDocPayload>(decryptedSnapshot);

          // Snapshot-head verification (docs/accesscontrol.md §10): decoded heads
          // must equal the declared snapshotHeadHashes or the snapshot is
          // discarded and the doc is replayed from individually-verified entries.
          if (
            !snapshotHeadsMatch(
              Automerge.getHeads(doc),
              snapshotData.snapshotHeadHashes,
            )
          ) {
            this.logger.warn(
              `Snapshot ${snapshotData.id} heads do not match declared snapshotHeadHashes, falling back to replay without snapshot`,
            );
            doc = undefined;
            startFromSnapshot = false;
          } else {
            const parsed = parseDocEntryId(snapshotData.id);
            if (parsed) {
              this.registerAutomergeHashMapping(
                docId,
                parsed.automergeHash,
                snapshotData.id,
              );
            }
            this.registerSnapshotHeadHashMappings(snapshotData);
          }
        }
      }
    }

    if (!doc) {
      doc = Automerge.init<MindooDocPayload>();
    }

    const entriesToApply = materializationPlan.entryIdsToApply
      .map((id) => metadataById.get(id))
      .filter((entry): entry is StoreEntryMetadata => entry !== undefined);
    const loadedEntries =
      entriesToApply.length > 0
        ? await this.store.getEntries(entriesToApply.map((entry) => entry.id))
        : [];
    const entryById = new Map(loadedEntries.map((entry) => [entry.id, entry]));

    for (const entryMeta of entriesToApply) {
      const entryData = entryById.get(entryMeta.id);
      if (!entryData) {
        this.logger.warn(`Entry ${entryMeta.id} not found in store, skipping`);
        continue;
      }

      if (await this.shouldSkipLoadedEntryForBuiltin(entryData)) {
        this.logger.warn(
          `Admin-only DB: skipping entry ${entryData.id} not signed by admin key`,
        );
        continue;
      }

      const isValid = await this.verifyEntrySignatureForDb(
        entryData,
        entryData.encryptedData,
      );
      if (!isValid) {
        this.logger.warn(
          `Invalid signature for entry ${entryData.id}, skipping`,
        );
        continue;
      }

      const decryptedPayload = await this.tenant.decryptPayload(
        entryData.encryptedData,
        entryData.decryptionKeyId,
      );
      doc = Automerge.loadIncremental(doc, decryptedPayload);

      const parsed = parseDocEntryId(entryData.id);
      if (parsed) {
        this.registerAutomergeHashMapping(
          docId,
          parsed.automergeHash,
          entryData.id,
        );
      }
    }

    const replayEntries = relevantEntries.filter((entry) =>
      this.isDocumentReplayEntry(entry),
    );
    const firstReplayEntry = replayEntries.length > 0 ? replayEntries[0] : null;
    const lastReplayEntry =
      replayEntries.length > 0 ? replayEntries[replayEntries.length - 1] : null;
    const createdAt =
      firstReplayEntry?.createdAt ?? snapshotMeta?.createdAt ?? timestamp;
    const decryptionKeyId =
      firstReplayEntry?.decryptionKeyId ??
      snapshotMeta?.decryptionKeyId ??
      "default";
    const isDeleted = this.computeIsDeletedFromMetadata(relevantEntries);
    const lastModified =
      lastReplayEntry?.createdAt ?? snapshotMeta?.createdAt ?? timestamp;

    const internalDoc: InternalDoc = {
      id: docId,
      doc,
      createdAt,
      lastModified,
      decryptionKeyId,
      isDeleted,
    };

    this.performanceCallback?.onHistoryOperation?.({
      operation: "getDocumentAtTimestamp",
      docId,
      time: Date.now() - startedAt,
      scannedEntries: relevantEntries.length,
      returnedEntries: 1,
      bounded: false,
    });

    return this.wrapDocument(internalDoc);
  }

  /**
   * Hands a sealed document's newest wrap list to the tenant, with nested
   * {@link syncStoreChanges} calls on this database short-circuited meanwhile
   * (see {@link sealedIngestDepth}).
   */
  private async ingestSealed(
    keyId: string,
    entries: Array<{ recipients?: EntryRecipients; createdAt: number; entryType?: string }>,
  ): Promise<void> {
    if (!this.tenant.ingestSealedFromEntries) return;
    const hadKey = isSealedKeyId(keyId) ? await this.tenant.hasDecryptionKey(keyId) : false;
    const heldBefore = this.tenant.getSealedGenerations?.(keyId).length ?? 0;
    this.sealedIngestDepth++;
    try {
      await this.tenant.ingestSealedFromEntries(keyId, entries);
      // A document encrypted with a group document's key series (`groupKeyDocId`)
      // carries no recipient block of its own: the wraps are on the group document.
      const newestBlock = isSealedKeyId(keyId) ? newestRecipientBlock(entries) : undefined;
      if (isSealedKeyId(keyId) && !newestBlock) {
        await this.ingestGroupKey(keyId);
      }
      // A delivery sealed to a deposit key: open it with the key's private half
      // when this replica can read the deposit key document (userkeys/depositKeys.ts).
      if (newestBlock && !(await this.tenant.hasDecryptionKey(keyId))) {
        if (await this.loadDepositKeysFor(newestBlock)) {
          await this.tenant.ingestSealedFromEntries(keyId, entries);
        }
      }
      const entryDocId = (entries[0] as { docId?: string } | undefined)?.docId;
      if (entryDocId && isDepositKeyDocId(entryDocId)) {
        this.depositKeyDocsSeen.add(entryDocId);
      }
      // A series that does not reach back to epoch 1 may be completed from the
      // key document's older recipient blocks; `entries` is often just a batch.
      if (isSealedKeyId(keyId) && this.tenant.needsDeepSealedIngest?.(keyId)) {
        const keyDocId = sealedKeyDocId(keyId);
        if (keyDocId) {
          await this.tenant.ingestSealedFromEntries(
            keyId,
            await this.scanAllMetadata(this.store, { docId: keyDocId }),
            { complete: true },
          );
        }
      }
    } finally {
      this.sealedIngestDepth--;
    }
    if (
      isSealedKeyId(keyId) &&
      (hadKey !== (await this.tenant.hasDecryptionKey(keyId)) ||
        (hadKey &&
          heldBefore !== (this.tenant.getSealedGenerations?.(keyId).length ?? 0)))
    ) {
      this.partialSeriesProbes.clear();
      // Joined or left the key series: documents of a group document that were
      // hidden (or readable) until now have to follow (see reconcileGroupKeyAccess).
      this.groupKeyAccessChanged.add(keyId);
    }
  }

  /**
   * Key series this replica gained or lost during the current pass. Documents of
   * a group document are not re-checked one by one when its wraps change; the
   * next {@link reconcileGroupKeyAccess} re-runs the key visibility reconcile.
   */
  private groupKeyAccessChanged = new Set<string>();

  /** Deposit key documents seen in this pass (loaded at its end, see reconcileDepositKeys). */
  private depositKeyDocsSeen = new Set<string>();
  /** Deposit keys this database registered with the tenant: fingerprint -> group key id. */
  private depositKeysRegistered = new Map<string, string>();
  /** Fingerprints without a readable deposit key document, by time of the miss (ms). */
  private depositKeyMisses = new Map<string, number>();
  private static readonly DEPOSIT_KEY_MISS_TTL_MS = 2000;
  private loadingDepositKeys = false;

  /**
   * For a sealed block this replica could not open: registers the deposit keys
   * named by its wraps whose documents this replica can read. True when one
   * was registered (the block should be tried again).
   */
  private async loadDepositKeysFor(block: EntryRecipients): Promise<boolean> {
    if (this.loadingDepositKeys) return false;
    this.loadingDepositKeys = true;
    try {
      let registered = false;
      for (const wrap of allRecipientWraps(block)) {
        if (wrap.kind !== "device") continue;
        const fingerprint = wrap.keyFingerprint;
        if (this.tenant.hasDepositUnwrapKey(fingerprint)) continue;
        const missed = this.depositKeyMisses.get(fingerprint);
        if (missed !== undefined && Date.now() - missed < BaseMindooDB.DEPOSIT_KEY_MISS_TTL_MS) continue;
        if (await this.registerDepositKeyDoc(depositKeyDocId(fingerprint))) {
          registered = true;
        } else {
          this.depositKeyMisses.set(fingerprint, Date.now());
        }
      }
      return registered;
    } finally {
      this.loadingDepositKeys = false;
    }
  }

  /** Reads a deposit key document and registers its private half; false when not readable. */
  private async registerDepositKeyDoc(docId: string): Promise<string | null> {
    const metas = await this.scanAllMetadata(this.store, { docId });
    const create = metas.find((meta) => meta.entryType === "doc_create");
    if (!create) return null;
    const groupKeyId = create.decryptionKeyId;
    if (!isSealedKeyId(groupKeyId)) return null;
    await this.ingestGroupKey(groupKeyId);
    if (!(await this.tenant.hasDecryptionKey(groupKeyId))) return null;
    let data: Record<string, unknown>;
    try {
      const internalDoc = await this.loadDocumentInternal(docId);
      if (!internalDoc || internalDoc.isDeleted) return null;
      data = this.wrapDocument(internalDoc).getData() as Record<string, unknown>;
    } catch {
      return null;
    }
    // The key must belong to the group whose series encrypts its document.
    const info = depositKeyInfoOf(docId, data);
    if (!info || sealedKeyId(info.groupDocId) !== groupKeyId) return null;
    const imported = await importDepositPrivateKey(this.tenant.getCryptoAdapter(), docId, data).catch(() => null);
    if (!imported) return null;
    this.tenant.registerDepositUnwrapKey(imported.info.fingerprint, imported.privateKey);
    this.depositKeysRegistered.set(imported.info.fingerprint, groupKeyId);
    this.depositKeyMisses.delete(imported.info.fingerprint);
    return imported.info.fingerprint;
  }

  /**
   * End of a pass: registers deposit keys that became readable and gives up
   * those of groups this replica left, then reveals or hides the deliveries
   * sealed to them.
   */
  private async reconcileDepositKeys(): Promise<void> {
    const changed = new Set<string>();
    if (this.depositKeyDocsSeen.size > 0) {
      const seen = [...this.depositKeyDocsSeen];
      this.depositKeyDocsSeen.clear();
      for (const docId of seen) {
        const known = [...this.depositKeysRegistered.keys()].some((fp) => depositKeyDocId(fp) === docId);
        if (known) continue;
        const fingerprint = await this.registerDepositKeyDoc(docId);
        if (fingerprint) changed.add(fingerprint);
      }
    }
    for (const [fingerprint, groupKeyId] of [...this.depositKeysRegistered]) {
      if (await this.tenant.hasDecryptionKey(groupKeyId)) continue;
      this.depositKeysRegistered.delete(fingerprint);
      this.tenant.unregisterDepositUnwrapKey(fingerprint);
      changed.add(fingerprint);
    }
    if (changed.size === 0) return;
    // The deliveries sealed to these keys: their key series follow the deposit key.
    const keyIds = new Set<string>();
    for (const meta of await this.scanAllMetadata(this.store)) {
      if (meta.entryType !== "doc_create" || !isSealedKeyId(meta.decryptionKeyId)) continue;
      const wraps = allRecipientWraps(meta.recipients);
      if (wraps.some((wrap) => changed.has(wrap.keyFingerprint))) keyIds.add(meta.decryptionKeyId);
    }
    if (keyIds.size === 0) return;
    for (const keyId of keyIds) {
      // Given up: drop the cached series so the wraps decide again.
      const lost = [...changed].some((fp) => !this.depositKeysRegistered.has(fp));
      if (lost) this.tenant.forgetSealedSeries(keyId);
    }
    this.groupKeyMisses.clear();
    await this.reconcileKeyVisibilityOf(keyIds);
  }

  /** Per document: whether its origin decrypted with the partial series held then. */
  private partialSeriesProbes = new Map<string, boolean>();

  /**
   * Whether this replica can read a document of key `keyId`. Usually the key id
   * alone decides; a reader added to a group without its history
   * (`history: "none"`) knows the key id but holds only the newer generations,
   * so the document's origin entry is test-decrypted (once per document).
   */
  private async canReadWithKey(
    keyId: string,
    docId: string,
    metas: StoreEntryMetadata[] | undefined,
  ): Promise<boolean> {
    if (!(await this.tenant.hasDecryptionKey(keyId))) return false;
    if (!isSealedKeyId(keyId) || !this.tenant.isPartialSealedSeries?.(keyId)) return true;
    const known = this.partialSeriesProbes.get(docId);
    if (known !== undefined) return known;
    const all = metas ?? (await this.scanAllMetadata(this.store, { docId }));
    // Loading starts from the newest snapshot when there is one (written under
    // the new key when readers were added without history), else from the create.
    const origin =
      all
        .filter((meta) => meta.entryType === "doc_snapshot")
        .sort((a, b) => b.createdAt - a.createdAt)[0] ??
      all.find((meta) => meta.entryType === "doc_create");
    if (!origin) return true;
    let ok = false;
    try {
      const [entry] = await this.store.getEntries([origin.id]);
      if (entry) {
        await this.tenant.decryptPayload(entry.encryptedData, entry.decryptionKeyId);
        ok = true;
      }
    } catch {
      ok = false;
    }
    this.partialSeriesProbes.set(docId, ok);
    return ok;
  }
  /** Group key series last probed without success, by key id (ms), see ingestGroupKey. */
  private groupKeyMisses = new Map<string, number>();
  private static readonly GROUP_KEY_MISS_TTL_MS = 2000;

  /**
   * Makes the key series `$sealed:<groupDocId>` available from the group
   * document's own entries when the session does not have it yet. A miss is
   * remembered briefly, so a few hundred documents of a group this replica is not
   * a member of cost one scan of the group document, not one each.
   */
  private async ingestGroupKey(keyId: string): Promise<void> {
    const groupDocId = sealedKeyDocId(keyId);
    if (!groupDocId || (await this.tenant.hasDecryptionKey(keyId))) return;
    const lastMiss = this.groupKeyMisses.get(keyId);
    if (lastMiss !== undefined && Date.now() - lastMiss < BaseMindooDB.GROUP_KEY_MISS_TTL_MS) return;
    const groupEntries = await this.scanAllMetadata(this.store, { docId: groupDocId });
    if (groupEntries.length > 0) {
      await this.tenant.ingestSealedFromEntries!(keyId, groupEntries);
    }
    if (await this.tenant.hasDecryptionKey(keyId)) {
      this.groupKeyMisses.delete(keyId);
    } else {
      this.groupKeyMisses.set(keyId, Date.now());
    }
  }

  /**
   * After a pass that changed access to a key series (added to or removed from a
   * group document), reveal or hide the documents that use it.
   *
   * Only the documents of the changed key series are reconciled. A fresh session
   * starts with an empty sealed-key cache, so every sealed document in the
   * open-time delta "gains" its key here; a reconcile of every document then
   * unwrapped the recipient block of each sealed document in the database (one
   * RSA decryption each), which made opening a database with thousands of
   * per-document sealed documents (a mail store) take many seconds, again after
   * almost every sync batch.
   */
  private async reconcileGroupKeyAccess(): Promise<void> {
    if (!this.isTimeTravelMode()) await this.reconcileDepositKeys();
    if (this.groupKeyAccessChanged.size === 0 || this.isTimeTravelMode()) return;
    const keyIds = new Set(this.groupKeyAccessChanged);
    this.groupKeyAccessChanged.clear();
    this.groupKeyMisses.clear();
    await this.reconcileKeyVisibilityOf(keyIds);
    this.groupKeyAccessChanged.clear();
  }

  /**
   * Unwrap a `$sealed:` DEK from entry recipient wraps into the tenant session
   * cache. `loadDocumentInternal` already does this; history, timestamp, and
   * DAG reads must as well — otherwise Haven's revision list and DAG explorer
   * throw SymmetricKeyNotFoundError on a cold tenant even when this device is
   * in the wrap list.
   */
  private async ingestSealedKeyFromEntries(
    entries: Array<{
      decryptionKeyId: string;
      recipients?: EntryRecipients;
      createdAt: number;
      entryType?: string;
    }>,
  ): Promise<void> {
    if (entries.length === 0) return;
    const keyId =
      entries.find((entry) => entry.entryType === "doc_create")
        ?.decryptionKeyId ?? entries[0].decryptionKeyId;
    await this.ingestSealed(keyId, entries);
  }

  /**
   * Re-ingest the newest sealed wrap list. When this replica can no longer
   * unwrap it (recipient removal), drop the leftover session DEK and any
   * materialized plaintext so later honest-client writes cannot reuse it.
   *
   * @returns true when access was revoked
   */
  private async dropSealedAccessIfUnwrapFailed(
    internalDoc: InternalDoc,
  ): Promise<boolean> {
    if (!isSealedKeyId(internalDoc.decryptionKeyId)) {
      return false;
    }
    const metas = await this.scanAllMetadata(this.store, {
      docId: internalDoc.id,
    });
    await this.ingestSealedKeyFromEntries(metas);
    if (await this.tenant.hasDecryptionKey(internalDoc.decryptionKeyId)) {
      return false;
    }
    await this.purgeMaterializedDocument(internalDoc.id);
    const existing = this.index.get(internalDoc.id);
    if (existing?.accessState === "visible") {
      this.updateIndex(
        internalDoc.id,
        existing.lastModified,
        true,
        internalDoc.decryptionKeyId,
        "inaccessible",
      );
      this.cacheMetaDirty = true;
      this.cacheManager?.markDirty();
    }
    return true;
  }

  /**
   * Patch paths (`applyTextPatch`, rich-text, Automerge) used to persist with
   * a leftover session DEK after the newest wrap excluded this user.
   * `changeDoc` already refused those writes; this is the shared chokepoint.
   */
  private async assertCurrentSealedAccess(
    internalDoc: InternalDoc,
  ): Promise<void> {
    if (await this.dropSealedAccessIfUnwrapFailed(internalDoc)) {
      throw new DocumentNotFoundError(internalDoc.id);
    }
  }

  async *iterateDocumentHistory(
    docId: string,
  ): AsyncGenerator<DocumentHistoryResult, void, unknown> {
    this.logger.debug(`Iterating document history for ${docId}`);

    // Get all entry metadata for this document
    const allEntryMetadata = await this.scanAllMetadata(this.store, { docId });
    if (allEntryMetadata.length > 0) {
      await this.ingestSealedKeyFromEntries(allEntryMetadata);
    }

    // Filter to document replay entries (exclude snapshots) and order them
    // causally: a plain chronological sort can place an effect before its
    // cause when several entries share the same millisecond (or when replica
    // clock skew inverts timestamps along a dependency chain), which would
    // make the history yield states out of causal order. Concurrent entries
    // are still ordered by (createdAt, id) deterministically.
    const relevantEntries = orderDagEntriesCausally(
      allEntryMetadata.filter((em) => this.isDocumentReplayEntry(em)),
    );

    if (relevantEntries.length === 0) {
      return; // Document has no history
    }

    // Load all entries
    const entries = await this.store.getEntries(
      relevantEntries.map((em) => em.id),
    );
    await this.ingestSealedKeyFromEntries(
      entries.length > 0 ? entries : relevantEntries,
    );

    // Build a map for quick lookup
    const entryMap = new Map(entries.map((e) => [e.id, e]));

    // Apply changes in order
    let currentDoc: AutomergeTypes.Doc<MindooDocPayload> | null = null;
    let createdAt: number | null = null;
    let decryptionKeyId: string = "default";

    for (
      let entryIndex = 0;
      entryIndex < relevantEntries.length;
      entryIndex++
    ) {
      const entryMetadata = relevantEntries[entryIndex];
      const entryData = entryMap.get(entryMetadata.id);
      if (!entryData) {
        this.logger.warn(
          `Entry ${entryMetadata.id} not found in store, skipping`,
        );
        continue;
      }

      // Admin-only mode: only accept entries signed by the admin key
      if (await this.shouldSkipLoadedEntryForBuiltin(entryData)) {
        this.logger.warn(
          `Admin-only DB: skipping entry ${entryData.id} not signed by admin key`,
        );
        continue;
      }

      // Verify signature
      const isValid = await this.verifyEntrySignatureForDb(
        entryData,
        entryData.encryptedData,
      );
      if (!isValid) {
        this.logger.warn(
          `Invalid signature for entry ${entryData.id}, skipping`,
        );
        continue;
      }

      // Decrypt payload
      const decryptedPayload = await this.tenant.decryptPayload(
        entryData.encryptedData,
        entryData.decryptionKeyId,
      );

      // Initialize document if this is the first entry (doc_create)
      const isFirstEntry = currentDoc === null;
      if (isFirstEntry) {
        if (entryMetadata.entryType !== "doc_create") {
          this.logger.warn(`First entry is not doc_create, skipping`);
          continue;
        }
        currentDoc = Automerge.init<MindooDocPayload>();
        createdAt = entryMetadata.createdAt;
        decryptionKeyId = entryMetadata.decryptionKeyId;
      }

      // Check document heads before applying change (for non-first entries)
      const headsBefore = isFirstEntry
        ? null
        : currentDoc
          ? Automerge.getHeads(currentDoc)
          : null;

      // Apply change using loadIncremental
      if (currentDoc === null) {
        throw new Error("currentDoc should not be null at this point");
      }
      currentDoc = Automerge.loadIncremental(currentDoc, decryptedPayload);

      // Check if document actually changed by comparing heads
      // For first entry (doc_create), always yield since it's the initial creation
      // For lifecycle terminal entries, always yield
      // For other entries, only yield if heads changed
      let shouldYield = false;
      if (
        isFirstEntry ||
        entryMetadata.entryType === "doc_delete" ||
        entryMetadata.entryType === "doc_undelete"
      ) {
        shouldYield = true;
      } else {
        const headsAfter = Automerge.getHeads(currentDoc);
        const headsChanged =
          headsBefore !== null &&
          JSON.stringify(headsBefore) !== JSON.stringify(headsAfter);
        shouldYield = headsChanged;
      }

      // Register automerge hash mapping
      const parsed = parseDocEntryId(entryData.id);
      if (parsed) {
        this.registerAutomergeHashMapping(
          docId,
          parsed.automergeHash,
          entryData.id,
        );
      }

      // Only yield if document actually changed (or if this is create/delete entry)
      if (shouldYield) {
        // Clone the document to ensure independence
        const clonedDoc = Automerge.clone(currentDoc);

        // Create internal doc representation
        const internalDoc: InternalDoc = {
          id: docId,
          doc: clonedDoc,
          createdAt: createdAt!,
          lastModified: entryMetadata.createdAt,
          decryptionKeyId,
          // Use the exact prefix of entries applied so far. Rebuilding the
          // prefix via a (createdAt, id) comparison can disagree with the
          // actual iteration order when several entries share the same
          // millisecond (e.g. a fast create→change→delete), which made
          // intermediate history states wrongly report isDeleted.
          isDeleted: this.computeIsDeletedFromMetadata(
            relevantEntries.slice(0, entryIndex + 1),
          ),
        };

        // Wrap and yield (including lifecycle terminal entries)
        const wrappedDoc = this.wrapDocument(internalDoc);

        const attribution = this.attributionFromChangePayload(
          entryMetadata.entryType,
          decryptedPayload,
        );
        yield {
          changeEntryId: entryMetadata.id,
          doc: wrappedDoc,
          changeCreatedAt: entryMetadata.createdAt,
          changeCreatedByPublicKey: entryMetadata.createdByPublicKey,
          changeDependencyIds: [...entryMetadata.dependencyIds],
          ...(attribution ? { attribution } : {}),
        };
      }
    }
  }

  async *iterateChangeRevisionsSince(
    cursor: RevisionCursor | null,
  ): AsyncGenerator<ChangeRevisionResult, void, unknown> {
    yield* this.iterateRevisionsInternal(null, cursor);
  }

  async *iterateDocRevisionsSince(
    docId: string,
    cursor: RevisionCursor | null,
  ): AsyncGenerator<ChangeRevisionResult, void, unknown> {
    yield* this.iterateRevisionsInternal(docId, cursor);
  }

  /**
   * Shared implementation of the revision-grain changefeed
   * ({@link iterateChangeRevisionsSince} / {@link iterateDocRevisionsSince}).
   *
   * Two distinct orderings drive the feed (docs/accesscontrol.md §8):
   *
   * - **Discovery (receiptOrder).** New entries are discovered via the store's
   *   gap-free `scanEntriesSince(cursor)` scan in `(receiptOrder, id)` order, so
   *   an incremental advance reads only entries appended since the cursor and
   *   never re-scans cold documents. The resumable {@link RevisionCursor} is this
   *   scan position, parked just before the earliest un-witnessed entry so the
   *   provisional head overlay is re-evaluated on every resume.
   * - **Materialization (trusted time).** Each affected document's changes are
   *   folded in trusted-time order, so every yielded revision carries the
   *   document's *trusted-time-bounded merge* — the merge of all of the doc's
   *   changes with `trustedTime <= this revision's trustedTime`. This is correct
   *   at the head and at every intermediate node, and concurrent same-base
   *   changes merge from the larger-trusted-time instant onward.
   *
   * Trusted-time rule: witnessed entries use their witness `receivedAt`;
   * un-witnessed local entries use the current wall clock, so they always sit at
   * the provisional head and never appear in past-time reads until witnessed.
   *
   * An in-memory per-doc LRU ({@link revisionFeedDocCache}) lets the common
   * in-order advance seed from cached state and decrypt only the new suffix; a
   * cache miss reconstructs the seed from the best snapshot whose coverage is
   * within the fold prefix via {@link computeDocumentMaterializationPlan}.
   */
  private async *iterateRevisionsInternal(
    docIdFilter: string | null,
    cursor: RevisionCursor | null,
  ): AsyncGenerator<ChangeRevisionResult, void, unknown> {
    // ── Phase 1: discover new entries in receiptOrder ─────────────────────
    const { newEntries, resumeCursor } = await this.discoverRevisionEntries(
      docIdFilter,
      cursor,
    );
    if (newEntries.length === 0) {
      return;
    }

    // Trusted time for un-witnessed entries is the current wall clock, computed
    // once per run so all un-witnessed entries share a stable head instant.
    const now = semanticNow();

    // Affected documents (those with at least one newly-discovered entry), and
    // the set of new entry ids per doc (the trusted-time positions from which the
    // doc's merged state may have changed and must be re-folded / re-emitted).
    const newIdsByDoc = new Map<string, Set<string>>();
    for (const em of newEntries) {
      let set = newIdsByDoc.get(em.docId);
      if (!set) {
        set = new Set<string>();
        newIdsByDoc.set(em.docId, set);
      }
      set.add(em.id);
    }

    // ── Phase 2: per affected doc, fold in trusted-time order, emit suffix ──
    for (const docId of Array.from(newIdsByDoc.keys()).sort()) {
      yield* this.foldDocRevisions(
        docId,
        newIdsByDoc.get(docId)!,
        now,
        resumeCursor,
      );
    }
  }

  /**
   * Discovery phase of {@link iterateRevisionsInternal}: walk the store in
   * `(receiptOrder, id)` order from `cursor`, collecting the newly-appended
   * replay entries and computing the resume cursor.
   *
   * The resume cursor is the witnessed stable-prefix watermark: it advances over
   * leading witnessed entries but stops just before the first un-witnessed entry,
   * so un-witnessed entries (whose trusted time is provisional `now`) are
   * re-discovered and re-evaluated as a head overlay on the next resume.
   */
  private async discoverRevisionEntries(
    docIdFilter: string | null,
    cursor: RevisionCursor | null,
  ): Promise<{
    newEntries: StoreEntryMetadata[];
    resumeCursor: RevisionCursor | null;
  }> {
    const replayTypes: StoreEntryType[] = [
      "doc_create",
      "doc_change",
      "doc_delete",
      "doc_undelete",
    ];
    const newEntries: StoreEntryMetadata[] = [];
    // Never regress below the input cursor; only advance while still in the
    // leading witnessed prefix.
    let stableCursor: RevisionCursor | null = cursor;
    let sawProvisional = false;

    const consider = async (em: StoreEntryMetadata): Promise<void> => {
      if (!this.isDocumentReplayEntry(em)) {
        return;
      }
      // Admin-only mode: only accept entries signed by the admin key (mirrors
      // materialization / iterateDocumentHistory). Non-admin entries are
      // permanently ignored and do not gate the stable cursor.
      if (await this.shouldSkipLoadedEntryForBuiltin(em)) {
        return;
      }
      newEntries.push(em);
      // The resume cursor may only advance through the leading prefix of
      // STABLE entries (whose trusted time never moves): witnessed entries and
      // legacy un-witnessed entries (stable at createdAt). It must park before
      // the first PROVISIONAL entry (versioned + un-witnessed, trusted time =
      // now), because that entry's position will change once it is witnessed
      // and re-delivered with a fresh receiptOrder. See {@link isProvisional}.
      const provisional = isProvisional(em);
      if (!sawProvisional) {
        if (!provisional && em.receiptOrder !== undefined) {
          stableCursor = { receiptOrder: em.receiptOrder, id: em.id };
        } else if (provisional) {
          sawProvisional = true;
        }
      }
    };

    if (this.supportsCursorScan(this.store)) {
      const baseFilters: StoreScanFilters = { entryTypes: replayTypes };
      if (docIdFilter) {
        baseFilters.docId = docIdFilter;
      }
      const scanFilters = this.mergeTimeTravelScanFilters(baseFilters);
      let scanCursor: StoreScanCursor | null = cursor
        ? { receiptOrder: cursor.receiptOrder, id: cursor.id }
        : null;
      while (true) {
        const page = await this.store.scanEntriesSince!(
          scanCursor,
          1000,
          scanFilters,
        );
        for (const em of this.filterTimeTravelPage(page.entries)) {
          await consider(em);
        }
        scanCursor = page.nextCursor;
        if (!page.hasMore) {
          break;
        }
      }
    } else {
      // Fallback for stores without cursor scan: scan all metadata, order by
      // (receiptOrder, id), and take entries strictly after the cursor.
      const filters: StoreScanFilters | undefined = docIdFilter
        ? { docId: docIdFilter }
        : undefined;
      const all = (await this.scanAllMetadata(this.store, filters))
        .filter((em) => this.isDocumentReplayEntry(em))
        .sort((a, b) => this.compareReceiptOrder(a, b));
      for (const em of all) {
        if (cursor && !this.isAfterReceiptCursor(em, cursor)) {
          continue;
        }
        await consider(em);
      }
    }

    return { newEntries, resumeCursor: stableCursor };
  }

  /** Compare two entries by `(receiptOrder, id)` ascending. */
  private compareReceiptOrder(
    a: StoreEntryMetadata,
    b: StoreEntryMetadata,
  ): number {
    const ra = a.receiptOrder ?? 0;
    const rb = b.receiptOrder ?? 0;
    return ra !== rb ? ra - rb : a.id.localeCompare(b.id);
  }

  /** True when `em` is strictly after `cursor` in `(receiptOrder, id)` order. */
  private isAfterReceiptCursor(
    em: StoreEntryMetadata,
    cursor: RevisionCursor,
  ): boolean {
    const ro = em.receiptOrder ?? 0;
    if (ro !== cursor.receiptOrder) {
      return ro > cursor.receiptOrder;
    }
    return em.id.localeCompare(cursor.id) > 0;
  }

  /**
   * Materialization phase for a single affected document: fold its changes in
   * trusted-time order and yield one revision per change from the earliest
   * newly-discovered (or superseded) position onward, each carrying the
   * trusted-time-bounded merged document state.
   */
  private async *foldDocRevisions(
    docId: string,
    newIds: Set<string>,
    now: number,
    resumeCursor: RevisionCursor | null,
  ): AsyncGenerator<ChangeRevisionResult, void, unknown> {
    // All metadata for this doc (metadata only, cheap). Includes snapshots, used
    // for cache-miss seed reconstruction.
    const docAllMeta = await this.scanAllMetadata(this.store, { docId });
    const replayCandidates = docAllMeta.filter((em) =>
      this.isDocumentReplayEntry(em),
    );
    const replayMeta: typeof replayCandidates = [];
    for (const em of replayCandidates) {
      if (!(await this.shouldSkipLoadedEntryForBuiltin(em))) {
        replayMeta.push(em);
      }
    }
    if (replayMeta.length === 0) {
      return;
    }

    // Order the doc's changes by trusted time (version-aware rule, see
    // {@link entryTrustedTime}): witnessed -> receivedAt; versioned un-witnessed
    // floats to the provisional head (now); legacy un-witnessed stays at its
    // stable createdAt.
    const ttSorted = replayMeta
      .map((meta) => ({
        meta,
        tt: entryTrustedTime(meta, now),
        witnessed: meta.receivedAt !== undefined,
      }))
      .sort((a, b) =>
        a.tt !== b.tt ? a.tt - b.tt : a.meta.id.localeCompare(b.meta.id),
      );

    // First trusted-time position touched by a newly-discovered entry. From here
    // the doc's merged state (and every later revision) may have changed, so we
    // re-fold and re-emit the suffix; earlier revisions are unchanged.
    const firstChangedIdx = ttSorted.findIndex((r) => newIds.has(r.meta.id));
    if (firstChangedIdx < 0) {
      return;
    }

    // Unchanged document whose suffix is still provisional: re-emit the
    // previous fold with the current trusted times (see provisionalRevisionCache).
    const suffix = ttSorted.slice(firstChangedIdx);
    const hasProvisional = suffix.some((r) => !r.witnessed);
    const foldKey = [
      ttSorted.slice(0, firstChangedIdx).map((r) => r.meta.id).join(","),
      suffix.map((r) => `${r.meta.id}:${r.meta.receivedAt ?? "-"}`).join(","),
    ].join("|");
    const cachedFold = this.provisionalRevisionCache.get(docId);
    if (cachedFold && cachedFold.key === foldKey) {
      for (let i = 0; i < cachedFold.revisions.length; i++) {
        yield { ...cachedFold.revisions[i], trustedTime: suffix[i].tt, cursor: resumeCursor };
      }
      return;
    }
    if (cachedFold) {
      this.provisionalRevisionCache.delete(docId);
      this.provisionalRevisionCacheSize -= cachedFold.revisions.length;
    }
    const foldedRevisions: Array<Omit<ChangeRevisionResult, "trustedTime" | "cursor">> = [];
    let foldComplete = true;

    // Origin time and key id come from the document's create entry, independent
    // of fold order (under the trusted-time rule un-witnessed entries can sort
    // before the create, so we must not rely on seeing the create first).
    const createMeta = replayMeta.find((m) => m.entryType === "doc_create");

    // A document this replica holds no key for (e.g. an admin document in
    // `directory` encrypted with `default` or sealed to someone else, read by a
    // `$publicinfos`-only member or the sync server) is not part of its feed,
    // just as it is not part of its index; decrypting it would throw and stop
    // the whole feed (and with it the directory state and access checks).
    const feedKeyId = createMeta?.decryptionKeyId ?? replayMeta[0]?.decryptionKeyId;
    if (feedKeyId && !(await this.tenant.hasDecryptionKey(feedKeyId))) {
      // Sealed: the wrap list may not be ingested yet. Not for admin-only
      // databases: ingesting there can read `directory`, whose state this
      // feed may be building (the directory sync already ingested them).
      if (isSealedKeyId(feedKeyId) && !this._isAdminOnlyDb) {
        await this.ingestSealed(feedKeyId, replayMeta);
      }
      if (!(await this.tenant.hasDecryptionKey(feedKeyId))) {
        return;
      }
    }

    // Seed the running doc to the merge of the unchanged prefix.
    const prefix = ttSorted.slice(0, firstChangedIdx).map((r) => r.meta);
    const seed = await this.seedRevisionFold(docId, prefix, docAllMeta);
    let doc: AutomergeTypes.Doc<MindooDocPayload> =
      seed.doc ?? Automerge.init<MindooDocPayload>();
    const createdAt = createMeta?.createdAt ?? seed.createdAt ?? 0;
    const decryptionKeyId =
      createMeta?.decryptionKeyId ?? seed.decryptionKeyId ?? "default";

    // Cumulative metadata up to and including each revision (deletion state).
    const seenMeta: StoreEntryMetadata[] = [...prefix];

    // Load + verify + decrypt the suffix in trusted-time-order windows: one
    // getEntries round trip per window instead of one per revision (a real win
    // for network/on-disk stores), and verify/decrypt the whole window in
    // parallel (independent per-entry crypto). Folding (applyChanges) below
    // still runs strictly sequentially in trusted-time order. The window also
    // bounds peak memory and response size (the suffix is the whole history on a
    // snapshot-less cold-start re-fold).
    let preparedById = new Map<
      string,
      { entry: StoreEntry; payload: Uint8Array }
    >();
    let windowEnd = firstChangedIdx;
    for (let i = firstChangedIdx; i < ttSorted.length; i++) {
      const rev = ttSorted[i];
      const meta = rev.meta;

      if (i >= windowEnd) {
        const windowMetas = ttSorted.slice(i, i + this.revisionFoldLoadWindow);
        windowEnd = i + windowMetas.length;
        const batch = await this.store.getEntries(
          windowMetas.map((r) => r.meta.id),
        );
        const prepared = await Promise.all(
          batch.map(async (entry) => {
            const isValid = await this.verifyEntrySignatureForDb(
              entry,
              entry.encryptedData,
            );
            if (!isValid) {
              this.logger.warn(
                `Invalid signature for revision entry ${entry.id}, skipping`,
              );
              return null;
            }
            const payload = await this.tenant.decryptPayload(
              entry.encryptedData,
              entry.decryptionKeyId,
            );
            return { entry, payload };
          }),
        );
        preparedById = new Map();
        for (const p of prepared) {
          if (p) {
            preparedById.set(p.entry.id, p);
          }
        }
      }

      const ready = preparedById.get(meta.id);
      if (!ready) {
        // Absent from the loaded window means missing in the store or it failed
        // signature verification (already logged during the parallel prepare).
        this.logger.warn(
          `Revision entry ${meta.id} unavailable (missing or invalid), skipping`,
        );
        foldComplete = false;
        continue;
      }
      const entryData = ready.entry;
      const decryptedPayload = ready.payload;

      // applyChanges buffers changes with unmet causal deps until they arrive,
      // so a change folded before its doc_create (possible under the trusted-time
      // rule for same-instant un-witnessed entries) still converges.
      const [appliedDoc] = Automerge.applyChanges(doc, [decryptedPayload]);
      doc = appliedDoc;

      const parsed = parseDocEntryId(entryData.id);
      if (parsed) {
        this.registerAutomergeHashMapping(
          docId,
          parsed.automergeHash,
          entryData.id,
        );
      }

      seenMeta.push(meta);

      const internalDoc: InternalDoc = {
        id: docId,
        doc: Automerge.clone(doc),
        createdAt,
        lastModified: meta.createdAt,
        decryptionKeyId,
        // Deletion as of this revision = latest reachable lifecycle entry among
        // this document's replay entries seen up to and including this one.
        isDeleted: this.computeIsDeletedFromMetadata([...seenMeta]),
      };

      const revision = {
        docId,
        entryId: meta.id,
        doc: this.wrapDocument(internalDoc),
        entryType: meta.entryType,
        witnessed: rev.witnessed,
        createdByPublicKey: meta.createdByPublicKey,
      };
      foldedRevisions.push(revision);
      yield { ...revision, trustedTime: rev.tt, cursor: resumeCursor };
    }

    // Reached only when the consumer took every revision of this document.
    if (
      hasProvisional &&
      foldComplete &&
      foldedRevisions.length <= this.provisionalRevisionCacheDocLimit &&
      this.provisionalRevisionCacheSize + foldedRevisions.length <= this.provisionalRevisionCacheLimit
    ) {
      this.provisionalRevisionCache.set(docId, { key: foldKey, revisions: foldedRevisions });
      this.provisionalRevisionCacheSize += foldedRevisions.length;
    }

    // Cache the doc's full merged state for the next incremental advance.
    this.putRevisionFeedCache(docId, {
      doc,
      coveredIds: new Set(ttSorted.map((r) => r.meta.id)),
      createdAt,
      decryptionKeyId,
    });
  }

  /**
   * Reconstruct the merged state of a document covering exactly the replay
   * entries in `prefix` (the unchanged head of a trusted-time fold).
   *
   * Fast path: if the LRU holds a merged doc whose coverage is a subset of the
   * prefix, clone it and apply only the missing entries. Otherwise reconstruct
   * from the best snapshot whose coverage is fully within the prefix (so the
   * snapshot can never pull in changes beyond the fold point) plus the uncovered
   * prefix tail, via {@link computeDocumentMaterializationPlan}.
   */
  private async seedRevisionFold(
    docId: string,
    prefix: StoreEntryMetadata[],
    docAllMeta: StoreEntryMetadata[],
  ): Promise<{
    doc: AutomergeTypes.Doc<MindooDocPayload> | null;
    createdAt: number | null;
    decryptionKeyId: string | null;
  }> {
    if (prefix.length === 0) {
      return { doc: null, createdAt: null, decryptionKeyId: null };
    }

    const createEntry = prefix.find((m) => m.entryType === "doc_create");
    const createdAt = createEntry ? createEntry.createdAt : null;
    const decryptionKeyId = createEntry ? createEntry.decryptionKeyId : null;
    const prefixIds = new Set(prefix.map((m) => m.id));

    // LRU fast path: cached coverage is a subset of the prefix -> reuse + apply
    // only the missing entries (no snapshot/genesis reconstruction).
    const cached = this.getRevisionFeedCache(docId);
    if (cached && this.isIdSubset(cached.coveredIds, prefixIds)) {
      const missing = prefix.filter((m) => !cached.coveredIds.has(m.id));
      const doc = await this.applyChangeEntries(
        docId,
        Automerge.clone(cached.doc),
        missing,
      );
      return {
        doc,
        createdAt: createdAt ?? cached.createdAt,
        decryptionKeyId: decryptionKeyId ?? cached.decryptionKeyId,
      };
    }

    // Cache miss: reconstruct from the best in-prefix snapshot + uncovered tail.
    const prefixSnapshots = docAllMeta.filter(
      (m) =>
        m.entryType === "doc_snapshot" &&
        this.snapshotRootsWithin(m, prefixIds),
    );
    const planInput = [...prefix, ...prefixSnapshots];
    const plan = computeDocumentMaterializationPlan(docId, planInput);
    const metadataById = new Map(planInput.map((m) => [m.id, m]));

    let doc: AutomergeTypes.Doc<MindooDocPayload> | null = null;
    if (plan.snapshotEntryId) {
      const snapMeta = metadataById.get(plan.snapshotEntryId);
      if (snapMeta) {
        doc = await this.loadSnapshotForFold(docId, snapMeta);
      }
    }
    if (!doc) {
      doc = Automerge.init<MindooDocPayload>();
    }

    const tail = plan.entryIdsToApply
      .map((id) => metadataById.get(id))
      .filter((m): m is StoreEntryMetadata => m !== undefined);
    doc = await this.applyChangeEntries(docId, doc, tail);

    return { doc, createdAt, decryptionKeyId };
  }

  /** True when every id in `sub` is contained in `sup`. */
  private isIdSubset(sub: Set<string>, sup: Set<string>): boolean {
    if (sub.size > sup.size) {
      return false;
    }
    for (const id of sub) {
      if (!sup.has(id)) {
        return false;
      }
    }
    return true;
  }

  /**
   * True when all of a snapshot's coverage roots are within `idSet`, i.e. the
   * snapshot represents a state reachable from entries inside the set (safe to
   * use as a seed without pulling in later changes).
   */
  private snapshotRootsWithin(
    snapshotMeta: StoreEntryMetadata,
    idSet: Set<string>,
  ): boolean {
    const roots =
      snapshotMeta.snapshotHeadEntryIds &&
      snapshotMeta.snapshotHeadEntryIds.length > 0
        ? snapshotMeta.snapshotHeadEntryIds
        : snapshotMeta.dependencyIds;
    if (!roots || roots.length === 0) {
      return false;
    }
    return roots.every((r) => idSet.has(r));
  }

  /** Load, verify, and decrypt a snapshot into an Automerge doc, or `null`. */
  private async loadSnapshotForFold(
    docId: string,
    snapshotMeta: StoreEntryMetadata,
  ): Promise<AutomergeTypes.Doc<MindooDocPayload> | null> {
    const entries = await this.store.getEntries([snapshotMeta.id]);
    if (entries.length === 0) {
      return null;
    }
    const snapshotData = entries[0];
    if (await this.shouldSkipLoadedEntryForBuiltin(snapshotData)) {
      this.logger.warn(
        `Admin-only DB: skipping snapshot ${snapshotData.id} not signed by admin key`,
      );
      return null;
    }
    const isValid = await this.verifyEntrySignatureForDb(
      snapshotData,
      snapshotData.encryptedData,
    );
    if (!isValid) {
      this.logger.warn(
        `Invalid signature for snapshot ${snapshotData.id}, falling back to replay`,
      );
      return null;
    }
    const decryptedSnapshot = await this.tenant.decryptPayload(
      snapshotData.encryptedData,
      snapshotData.decryptionKeyId,
    );
    const doc = Automerge.load<MindooDocPayload>(decryptedSnapshot);
    // Mandatory snapshot-head verification (docs/accesscontrol.md §10): the
    // decoded snapshot's Automerge heads must exactly equal the covered heads
    // declared in the signed metadata, so a snapshot cannot smuggle content the
    // author was not allowed to write. On mismatch, fall back to replay.
    if (
      !snapshotHeadsMatch(
        Automerge.getHeads(doc),
        snapshotData.snapshotHeadHashes,
      )
    ) {
      this.logger.warn(
        `Snapshot ${snapshotData.id} heads do not match declared snapshotHeadHashes, falling back to replay`,
      );
      return null;
    }
    const parsed = parseDocEntryId(snapshotData.id);
    if (parsed) {
      this.registerAutomergeHashMapping(
        docId,
        parsed.automergeHash,
        snapshotData.id,
      );
    }
    this.registerSnapshotHeadHashMappings(snapshotData);
    return doc;
  }

  /**
   * Load, verify, decrypt, and apply a set of replay change entries onto `doc`.
   * `Automerge.applyChanges` buffers changes whose causal dependencies are not
   * yet present, so the entries need not be supplied in dependency order.
   */
  private async applyChangeEntries(
    docId: string,
    doc: AutomergeTypes.Doc<MindooDocPayload>,
    metas: StoreEntryMetadata[],
  ): Promise<AutomergeTypes.Doc<MindooDocPayload>> {
    if (metas.length === 0) {
      return doc;
    }
    const loaded = await this.store.getEntries(metas.map((m) => m.id));
    const byId = new Map(loaded.map((e) => [e.id, e]));
    const changes: Uint8Array[] = [];
    for (const meta of metas) {
      const entryData = byId.get(meta.id);
      if (!entryData) {
        this.logger.warn(
          `Revision entry ${meta.id} not found in store, skipping`,
        );
        continue;
      }
      const isValid = await this.verifyEntrySignatureForDb(
        entryData,
        entryData.encryptedData,
      );
      if (!isValid) {
        this.logger.warn(
          `Invalid signature for revision entry ${entryData.id}, skipping`,
        );
        continue;
      }
      const decrypted = await this.tenant.decryptPayload(
        entryData.encryptedData,
        entryData.decryptionKeyId,
      );
      changes.push(decrypted);
      const parsed = parseDocEntryId(entryData.id);
      if (parsed) {
        this.registerAutomergeHashMapping(
          docId,
          parsed.automergeHash,
          entryData.id,
        );
      }
    }
    if (changes.length === 0) {
      return doc;
    }
    return applyChangesInSlices(doc, changes);
  }

  /** Touch the revision-feed LRU, moving `docId` to most-recently-used. */
  private getRevisionFeedCache(
    docId: string,
  ): RevisionFeedDocState | undefined {
    const state = this.revisionFeedDocCache.get(docId);
    if (state) {
      this.revisionFeedDocCache.delete(docId);
      this.revisionFeedDocCache.set(docId, state);
    }
    return state;
  }

  /** Insert/update the revision-feed LRU, evicting the least-recently-used. */
  private putRevisionFeedCache(
    docId: string,
    state: RevisionFeedDocState,
  ): void {
    this.revisionFeedDocCache.delete(docId);
    this.revisionFeedDocCache.set(docId, state);
    while (this.revisionFeedDocCache.size > this.revisionFeedCacheLimit) {
      const oldest = this.revisionFeedDocCache.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.revisionFeedDocCache.delete(oldest);
    }
  }

  /**
   * The agent attribution carried by a document change payload (the Automerge
   * change message), if any. Snapshots and undecodable payloads yield none.
   */
  private attributionFromChangePayload(
    entryType: StoreEntryType,
    payload: Uint8Array,
  ): ChangeAttribution | undefined {
    if (
      entryType !== "doc_create" &&
      entryType !== "doc_change" &&
      entryType !== "doc_delete" &&
      entryType !== "doc_undelete"
    ) {
      return undefined;
    }
    try {
      return decodeChangeAttribution(Automerge.decodeChange(payload).message);
    } catch {
      return undefined;
    }
  }

  /**
   * Verify, decrypt and read the attribution of one stored entry. Entries with
   * an invalid signature or a payload this replica cannot decrypt yield none.
   */
  private async readStoreEntryAttribution(
    entry: StoreEntry,
  ): Promise<ChangeAttribution | undefined> {
    try {
      if (!(await this.verifyEntrySignatureForDb(entry, entry.encryptedData))) {
        return undefined;
      }
      const payload = await this.tenant.decryptPayload(
        entry.encryptedData,
        entry.decryptionKeyId,
      );
      return this.attributionFromChangePayload(entry.entryType, payload);
    } catch {
      return undefined;
    }
  }

  async getDocumentHistoryPage(
    docId: string,
    options?: DocumentHistoryPageOptions,
  ): Promise<DocumentHistoryPageResult> {
    const startedAt = Date.now();
    const limit = Math.max(1, Math.floor(options?.limit ?? 100));
    const offset = Math.max(0, Math.floor(options?.cursor?.offset ?? 0));

    // This API stays metadata-only so large history views can page cheaply
    // without reconstructing every historical Automerge document state.
    // Entries are ordered causally (dependency-first, (createdAt, id) for
    // concurrent ties) so the page timeline never shows an effect before its
    // cause — same ordering as iterateDocumentHistory.
    const allEntryMetadata = await this.scanAllMetadata(this.store, { docId });
    const relevantEntries = orderDagEntriesCausally(
      allEntryMetadata.filter(
        (em) =>
          em.entryType === "doc_create" ||
          em.entryType === "doc_change" ||
          em.entryType === "doc_delete" ||
          em.entryType === "doc_undelete",
      ),
    );

    // Cursor paging is offset-based because the result is a bounded timeline view
    // over the doc's sorted change metadata, not a resumable store scan cursor.
    const slice = relevantEntries.slice(offset, offset + limit);
    const entries: DocumentHistoryPageEntry[] = slice.map(
      (entry, sliceIndex) => ({
        entryId: entry.id,
        entryType: entry.entryType,
        changeCreatedAt: entry.createdAt,
        changeCreatedByPublicKey: entry.createdByPublicKey,
        dependencyIds: [...entry.dependencyIds],
        // Deletion state as of this timeline position = derived from the exact
        // causal prefix of entries up to and including this one. Rebuilding the
        // prefix via a (createdAt, id) comparison could disagree with the causal
        // order for same-millisecond entries.
        isDeleted: this.computeIsDeletedFromMetadata(
          relevantEntries.slice(0, offset + sliceIndex + 1),
        ),
      }),
    );
    if (options?.includeAttribution && slice.length > 0) {
      // Opt-in: costs one load + signature check + decrypt per returned entry,
      // still bounded by the page size.
      await this.ingestSealedKeyFromEntries(slice);
      const loaded = await this.store.getEntries(slice.map((entry) => entry.id));
      const loadedById = new Map(loaded.map((entry) => [entry.id, entry]));
      for (const pageEntry of entries) {
        const stored = loadedById.get(pageEntry.entryId);
        const attribution = stored
          ? await this.readStoreEntryAttribution(stored)
          : undefined;
        if (attribution) pageEntry.attribution = attribution;
      }
    }
    const nextOffset = offset + entries.length;
    const hasMore = nextOffset < relevantEntries.length;
    const result: DocumentHistoryPageResult = {
      entries,
      nextCursor: hasMore ? { offset: nextOffset } : null,
      hasMore,
    };

    this.performanceCallback?.onHistoryOperation?.({
      operation: "getDocumentHistoryPage",
      docId,
      time: Date.now() - startedAt,
      scannedEntries: relevantEntries.length,
      returnedEntries: entries.length,
      bounded: true,
    });

    return result;
  }

  async analyzeDocumentDagAtTimestamp(
    docId: string,
    timestamp: DocumentDagAnalysisTimestamp,
  ): Promise<DocumentDagAnalysisResult> {
    const startedAt = Date.now();
    const resolvedTimestamp = this.resolveDagTimestamp(timestamp);
    const allEntryMetadata = await this.scanAllMetadata(this.store, { docId });
    if (allEntryMetadata.length > 0) {
      await this.ingestSealedKeyFromEntries(allEntryMetadata);
    }
    const relevantEntries = allEntryMetadata.filter(
      (entry) => entry.createdAt <= resolvedTimestamp && isDagEntry(entry),
    );
    const result = computeDocumentDagAnalysis(
      docId,
      relevantEntries,
      resolvedTimestamp,
    );
    const actorIdByEntryId =
      await this.decodeAutomergeActorIds(relevantEntries);
    result.entries = result.entries.map((entry) => ({
      ...entry,
      automergeActorId: actorIdByEntryId.get(entry.entryId) ?? null,
    }));
    this.performanceCallback?.onHistoryOperation?.({
      operation: "analyzeDocumentDagAtTimestamp",
      docId,
      time: Date.now() - startedAt,
      scannedEntries: relevantEntries.length,
      returnedEntries: result.entries.length,
      bounded: true,
    });
    return result;
  }

  /**
   * Decodes Automerge actor ids for replay entries so analysis consumers can color
   * or group nodes by the logical Automerge actor instead of transport metadata.
   */
  private async decodeAutomergeActorIds(
    relevantEntries: StoreEntryMetadata[],
  ): Promise<Map<string, string | null>> {
    const result = new Map<string, string | null>();
    const replayEntries = relevantEntries.filter(
      (entry) => entry.entryType !== "doc_snapshot",
    );
    if (replayEntries.length === 0) {
      return result;
    }
    const loadedEntries = await this.store.getEntries(
      replayEntries.map((entry) => entry.id),
    );
    const entryById = new Map(loadedEntries.map((entry) => [entry.id, entry]));
    for (const metadata of replayEntries) {
      const entry = entryById.get(metadata.id);
      if (!entry) {
        result.set(metadata.id, null);
        continue;
      }
      if (await this.shouldSkipLoadedEntryForBuiltin(entry)) {
        result.set(metadata.id, null);
        continue;
      }
      const isValid = await this.verifyEntrySignatureForDb(
        entry,
        entry.encryptedData,
      );
      if (!isValid) {
        result.set(metadata.id, null);
        continue;
      }
      const decryptedPayload = await this.tenant.decryptPayload(
        entry.encryptedData,
        entry.decryptionKeyId,
      );
      const decodedAutomergeChange = Automerge.decodeChange(
        decryptedPayload,
      ) as Record<string, unknown>;
      result.set(
        metadata.id,
        typeof decodedAutomergeChange.actor === "string"
          ? decodedAutomergeChange.actor
          : null,
      );
    }
    return result;
  }

  async materializeDocumentBranchAtEntry(
    docId: string,
    headEntryId: string,
  ): Promise<DocumentDagBranchMaterializationResult | null> {
    const materialized = await this.materializeBranchInternalAtEntry(docId, headEntryId);
    if (!materialized) {
      return null;
    }
    const { plan, internalDoc } = materialized;
    return {
      docId,
      headEntryId: plan.headEntryId,
      headCreatedAt: plan.headCreatedAt,
      headCreatedByPublicKey: plan.headCreatedByPublicKey,
      snapshotEntryId: plan.snapshotEntryId,
      entryIdsApplied: [...plan.entryIdsToApply],
      branchEntryIds: [...plan.branchEntryIds],
      doc: this.wrapDocument(internalDoc),
    };
  }

  /**
   * {@link materializeDocumentBranchAtEntry} without the public wrapper: the
   * raw Automerge state (counters, immutable strings and dates intact), for
   * callers that copy it into another document.
   */
  private async materializeBranchInternalAtEntry(
    docId: string,
    headEntryId: string,
  ): Promise<{
    plan: NonNullable<ReturnType<typeof computeBranchMaterializationPlan>>;
    internalDoc: InternalDoc;
  } | null> {
    const startedAt = Date.now();
    const allEntryMetadata = await this.scanAllMetadata(this.store, { docId });
    const plan = computeBranchMaterializationPlan(
      docId,
      allEntryMetadata,
      headEntryId,
    );
    if (!plan) {
      this.performanceCallback?.onHistoryOperation?.({
        operation: "materializeDocumentBranchAtEntry",
        docId,
        time: Date.now() - startedAt,
        scannedEntries: allEntryMetadata.length,
        returnedEntries: 0,
        bounded: true,
      });
      return null;
    }
    const metadataById = new Map(
      allEntryMetadata.map((entry) => [entry.id, entry]),
    );
    const branchEntries = plan.branchEntryIds
      .map((entryId) => metadataById.get(entryId))
      .filter((entry): entry is StoreEntryMetadata => entry !== undefined);
    const internalDoc = await this.materializeDocumentFromPlan(
      docId,
      allEntryMetadata,
      branchEntries,
      plan.snapshotEntryId,
      plan.entryIdsToApply,
      plan.headCreatedAt,
    );
    this.performanceCallback?.onHistoryOperation?.({
      operation: "materializeDocumentBranchAtEntry",
      docId,
      time: Date.now() - startedAt,
      scannedEntries: allEntryMetadata.length,
      returnedEntries: internalDoc ? 1 : 0,
      bounded: true,
    });
    if (!internalDoc) {
      return null;
    }
    return { plan, internalDoc };
  }

  /**
   * Restore a document to an earlier state (see
   * {@link MindooDB.restoreDocumentToEntry}).
   */
  async restoreDocumentToEntry(
    docId: string,
    entryId: string,
    options: ChangeOptions = {},
  ): Promise<DocumentRestoreResult> {
    this.assertWritable("restoreDocumentToEntry");
    const materialized = await this.materializeBranchInternalAtEntry(docId, entryId);
    if (!materialized) {
      throw new Error(
        `restoreDocumentToEntry: no state of document ${docId} at entry ${entryId}`,
      );
    }
    const { plan, internalDoc: source } = materialized;
    if (source.isDeleted) {
      throw new Error(
        `restoreDocumentToEntry: document ${docId} is deleted at entry ${entryId}; delete the document instead`,
      );
    }
    const sourceData = source.doc as unknown as Record<string, unknown>;
    const sourceAttachments =
      (sourceData._attachments as AttachmentReference[] | undefined) ?? [];

    // Every chunk chain the restored state points at must still be stored
    // (a history purge can have removed it).
    for (const ref of sourceAttachments) {
      if (ref.size === 0 && !ref.lastChunkId) continue; // empty, no chunks
      const head = await this.attachmentStore.getEntryMetadata(ref.lastChunkId);
      if (!head || head.docId !== docId) {
        throw new Error(
          `restoreDocumentToEntry: attachment ${ref.attachmentId} of document ${docId} is no longer stored`,
        );
      }
    }

    let undeleted = false;
    let target = await this.getInternalDocumentForRestore(docId);
    if (target.isDeleted) {
      await this.undeleteDocument(docId, {
        signingKeyPair: options.signingKeyPair,
        signingKeyPassword: options.signingKeyPassword,
        bypassAccessControlPrecheck: options.bypassAccessControlPrecheck,
      });
      undeleted = true;
      target = await this.getInternalDocumentForRestore(docId);
    }

    // Compare raw Automerge values on both sides, so an unchanged counter or
    // immutable string is not rewritten, and text compares with its marks and
    // block markers rather than just its characters.
    const sourceDoc = source.doc;
    const targetDoc = target.doc;
    const targetData = targetDoc as unknown as Record<string, unknown>;
    const changedFields = Object.keys(sourceData).filter(
      (key) =>
        !key.startsWith("_") &&
        (!(key in targetData) ||
          this.restoreValueKey(targetDoc, [key], targetData[key]) !==
            this.restoreValueKey(sourceDoc, [key], sourceData[key])),
    );
    const removedFields = Object.keys(targetData).filter(
      (key) => !key.startsWith("_") && !(key in sourceData),
    );
    const targetAttachments =
      (targetData._attachments as AttachmentReference[] | undefined) ?? [];
    const restoredAttachments = sourceAttachments.filter((ref) => {
      const now = targetAttachments.find((a) => a.attachmentId === ref.attachmentId);
      return !now || stableValueKey(now) !== stableValueKey(ref);
    });
    const sourceAttachmentIds = new Set(sourceAttachments.map((ref) => ref.attachmentId));
    const removedAttachmentIds = targetAttachments
      .map((ref) => ref.attachmentId)
      .filter((id) => !sourceAttachmentIds.has(id));

    if (
      changedFields.length > 0 ||
      removedFields.length > 0 ||
      restoredAttachments.length > 0 ||
      removedAttachmentIds.length > 0
    ) {
      await this.changeDocInternal(
        this.wrapDocument(target),
        async (draft) => {
          // Fields starting with "_" are managed by MindooDB; attachments are
          // restored separately. Field values are written in the mutation
          // below, at Automerge level.
          for (const attachmentId of removedAttachmentIds) {
            await draft.removeAttachment(attachmentId);
          }
        },
        options.signingKeyPair,
        options.signingKeyPassword,
        options.bypassAccessControlPrecheck,
        restoredAttachments,
        (automergeDoc) => {
          const data = automergeDoc as unknown as Record<string, unknown>;
          for (const key of changedFields) {
            this.restoreValueAt(automergeDoc, sourceDoc, data, key, [key]);
          }
          for (const key of removedFields) {
            delete data[key];
          }
        },
      );
    }

    return {
      docId,
      restoredFromEntryId: plan.headEntryId,
      undeleted,
      changedFields,
      removedFields,
      restoredAttachmentIds: restoredAttachments.map((ref) => ref.attachmentId),
      removedAttachmentIds,
    };
  }

  /** True for a nested map: not a list, and none of the Automerge/JS scalar objects. */
  private isPlainRestoreRecord(value: unknown): value is Record<string, unknown> {
    return (
      value !== null &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      !(value instanceof Date) &&
      !(value instanceof Uint8Array) &&
      !this.isAutomergeCounter(value) &&
      !this.isAutomergeImmutableString(value)
    );
  }

  /**
   * Comparable key of a value inside an Automerge document. Text is keyed by
   * its spans, so a change of formatting or block structure counts as a
   * change even when the characters are the same.
   */
  private restoreValueKey(
    doc: AutomergeTypes.Doc<MindooDocPayload>,
    path: AutomergeTypes.Prop[],
    value: unknown,
  ): string {
    if (typeof value === "string") {
      return JSON.stringify({ $text: (Automerge as any).spans(doc, path) });
    }
    if (Array.isArray(value)) {
      return `[${value.map((entry, index) => this.restoreValueKey(doc, [...path, index], entry)).join(",")}]`;
    }
    if (this.isPlainRestoreRecord(value)) {
      return `{${Object.keys(value)
        .sort()
        .map((key) => `${JSON.stringify(key)}:${this.restoreValueKey(doc, [...path, key], value[key])}`)
        .join(",")}}`;
    }
    return stableValueKey(value);
  }

  /**
   * Inside an `Automerge.change`: make `parent[key]` (at `path`) equal to the
   * value at the same path in `sourceDoc`. Maps are merged key by key, text is
   * brought over with `updateSpans` (characters, marks and block markers,
   * as a diff, so it stays collaborative text), lists and scalars are
   * replaced. Counters, dates, immutable strings and bytes keep their type.
   */
  private restoreValueAt(
    targetDoc: MindooDocPayload,
    sourceDoc: AutomergeTypes.Doc<MindooDocPayload>,
    parent: Record<string, unknown> | unknown[],
    key: string | number,
    path: AutomergeTypes.Prop[],
  ): void {
    const sourceValue = this.readValueAtPath(
      sourceDoc as MindooDocPayload,
      path as Array<string | number>,
    );
    const container = parent as Record<string | number, unknown>;
    if (typeof sourceValue === "string") {
      if (typeof container[key] !== "string") {
        container[key] = "";
      }
      this.restoreTextAt(targetDoc, sourceDoc, path);
      return;
    }
    if (this.isPlainRestoreRecord(sourceValue)) {
      if (!this.isPlainRestoreRecord(container[key])) {
        container[key] = {};
      }
      const targetRecord = container[key] as Record<string, unknown>;
      for (const childKey of Object.keys(sourceValue)) {
        const childPath = [...path, childKey];
        if (
          !(childKey in targetRecord) ||
          this.restoreValueKey(targetDoc as AutomergeTypes.Doc<MindooDocPayload>, childPath, targetRecord[childKey]) !==
            this.restoreValueKey(sourceDoc, childPath, sourceValue[childKey])
        ) {
          this.restoreValueAt(targetDoc, sourceDoc, targetRecord, childKey, childPath);
        }
      }
      for (const childKey of Object.keys(targetRecord)) {
        if (!(childKey in sourceValue)) {
          delete targetRecord[childKey];
        }
      }
      return;
    }
    this.assignHydrated(container, key, this.hydrateTypedValues(sourceValue, 0, { largeStringsAtomic: false }));
    if (Array.isArray(sourceValue)) {
      // The copied list holds plain strings; bring their marks along.
      this.forEachTextPath(sourceValue, path, (textPath) =>
        this.restoreTextAt(targetDoc, sourceDoc, textPath),
      );
    }
  }

  private forEachTextPath(
    value: unknown,
    path: AutomergeTypes.Prop[],
    visit: (path: AutomergeTypes.Prop[]) => void,
  ): void {
    if (typeof value === "string") {
      visit(path);
    } else if (Array.isArray(value)) {
      value.forEach((entry, index) => this.forEachTextPath(entry, [...path, index], visit));
    } else if (this.isPlainRestoreRecord(value)) {
      for (const key of Object.keys(value)) {
        this.forEachTextPath(value[key], [...path, key], visit);
      }
    }
  }

  /** Copy a text field's spans (characters, marks, blocks) from `sourceDoc`. */
  private restoreTextAt(
    targetDoc: MindooDocPayload,
    sourceDoc: AutomergeTypes.Doc<MindooDocPayload>,
    path: AutomergeTypes.Prop[],
  ): void {
    const spans = (Automerge as any).spans(sourceDoc, path);
    try {
      (Automerge as any).updateSpans(targetDoc, path, spans);
    } catch (error) {
      if (!this.isRichTextUpdateSpansBoundsError(error)) {
        throw error;
      }
      // Same recovery as applyRichTextPatch: start the field from scratch.
      this.setJsonValueAtPath(targetDoc, path as Array<string | number>, "");
      (Automerge as any).updateSpans(targetDoc, path, spans);
    }
  }

  /** The current document, deleted or not, for {@link restoreDocumentToEntry}. */
  private async getInternalDocumentForRestore(docId: string): Promise<InternalDoc> {
    const internalDoc =
      this.getCachedDocument(docId) ?? (await this.loadDocumentInternal(docId));
    if (!internalDoc) {
      throw new DocumentNotFoundError(docId);
    }
    return internalDoc;
  }

  async materializeDocumentAtHeads(
    docId: string,
    headEntryIds: string[],
  ): Promise<DocumentDagBranchMaterializationResult | null> {
    const startedAt = Date.now();
    const allEntryMetadata = await this.scanAllMetadata(this.store, { docId });
    const plan = computeHeadsMaterializationPlan(
      docId,
      allEntryMetadata,
      headEntryIds,
    );
    if (!plan) {
      this.performanceCallback?.onHistoryOperation?.({
        operation: "materializeDocumentAtHeads",
        docId,
        time: Date.now() - startedAt,
        scannedEntries: allEntryMetadata.length,
        returnedEntries: 0,
        bounded: true,
      });
      return null;
    }
    const metadataById = new Map(
      allEntryMetadata.map((entry) => [entry.id, entry]),
    );
    const branchEntries = plan.branchEntryIds
      .map((entryId) => metadataById.get(entryId))
      .filter((entry): entry is StoreEntryMetadata => entry !== undefined);
    const internalDoc = await this.materializeDocumentFromPlan(
      docId,
      allEntryMetadata,
      branchEntries,
      plan.snapshotEntryId,
      plan.entryIdsToApply,
      plan.headCreatedAt,
    );
    this.performanceCallback?.onHistoryOperation?.({
      operation: "materializeDocumentAtHeads",
      docId,
      time: Date.now() - startedAt,
      scannedEntries: allEntryMetadata.length,
      returnedEntries: internalDoc ? 1 : 0,
      bounded: true,
    });
    if (!internalDoc) {
      return null;
    }
    return {
      docId,
      headEntryId: plan.headEntryIds[plan.headEntryIds.length - 1]!,
      headEntryIds: [...plan.headEntryIds],
      headCreatedAt: plan.headCreatedAt,
      headCreatedByPublicKey: plan.headCreatedByPublicKey,
      snapshotEntryId: plan.snapshotEntryId,
      entryIdsApplied: [...plan.entryIdsToApply],
      branchEntryIds: [...plan.branchEntryIds],
      doc: this.wrapDocument(internalDoc),
    };
  }

  async materializeDocumentBranchAtTimestamp(
    docId: string,
    timestamp: DocumentDagAnalysisTimestamp,
    headEntryId: string,
  ): Promise<DocumentDagBranchMaterializationResult | null> {
    const startedAt = Date.now();
    const resolvedTimestamp = this.resolveDagTimestamp(timestamp);
    const allEntryMetadata = await this.scanAllMetadata(this.store, { docId });
    const relevantEntries = allEntryMetadata.filter(
      (entry) => entry.createdAt <= resolvedTimestamp && isDagEntry(entry),
    );
    const plan = computeBranchMaterializationPlan(
      docId,
      relevantEntries,
      headEntryId,
    );
    if (!plan) {
      this.performanceCallback?.onHistoryOperation?.({
        operation: "materializeDocumentBranchAtTimestamp",
        docId,
        time: Date.now() - startedAt,
        scannedEntries: relevantEntries.length,
        returnedEntries: 0,
        bounded: true,
      });
      return null;
    }
    const metadataById = new Map(
      relevantEntries.map((entry) => [entry.id, entry]),
    );
    const branchEntries = plan.branchEntryIds
      .map((entryId) => metadataById.get(entryId))
      .filter((entry): entry is StoreEntryMetadata => entry !== undefined);
    const internalDoc = await this.materializeDocumentFromPlan(
      docId,
      relevantEntries,
      branchEntries,
      plan.snapshotEntryId,
      plan.entryIdsToApply,
      resolvedTimestamp,
    );
    this.performanceCallback?.onHistoryOperation?.({
      operation: "materializeDocumentBranchAtTimestamp",
      docId,
      time: Date.now() - startedAt,
      scannedEntries: relevantEntries.length,
      returnedEntries: internalDoc ? 1 : 0,
      bounded: true,
    });
    if (!internalDoc) {
      return null;
    }
    return {
      docId,
      headEntryId: plan.headEntryId,
      headCreatedAt: plan.headCreatedAt,
      headCreatedByPublicKey: plan.headCreatedByPublicKey,
      snapshotEntryId: plan.snapshotEntryId,
      entryIdsApplied: [...plan.entryIdsToApply],
      branchEntryIds: [...plan.branchEntryIds],
      doc: this.wrapDocument(internalDoc),
    };
  }

  async describeDocumentDagEntry(
    docId: string,
    entryId: string,
  ): Promise<DocumentDagEntryDetails | null> {
    const startedAt = Date.now();
    const metadata = await this.store.getEntryMetadata(entryId);
    if (!metadata || metadata.docId !== docId || !isDagEntry(metadata)) {
      this.performanceCallback?.onHistoryOperation?.({
        operation: "describeDocumentDagEntry",
        docId,
        time: Date.now() - startedAt,
        scannedEntries: metadata ? 1 : 0,
        returnedEntries: 0,
        bounded: true,
      });
      return null;
    }
    let decodedChange: DocumentDagDecodedChangeSummary | null = null;
    if (metadata.entryType !== "doc_snapshot") {
      const allEntryMetadata = await this.scanAllMetadata(this.store, {
        docId,
      });
      if (allEntryMetadata.length > 0) {
        await this.ingestSealedKeyFromEntries(allEntryMetadata);
      }
      const entries = await this.store.getEntries([entryId]);
      const entry = entries[0];
      if (entry) {
        let isValid = false;
        if (await this.shouldSkipLoadedEntryForBuiltin(entry)) {
          this.logger.warn(
            `Admin-only DB: skipping DAG details for ${entry.id} not signed by admin key`,
          );
        } else {
          isValid = await this.verifyEntrySignatureForDb(
            entry,
            entry.encryptedData,
          );
        }
        if (isValid) {
          const decryptedPayload = await this.tenant.decryptPayload(
            entry.encryptedData,
            entry.decryptionKeyId,
          );
          const decodedAutomergeChange = Automerge.decodeChange(
            decryptedPayload,
          ) as Record<string, unknown>;
          decodedChange = this.summarizeDecodedChange(decodedAutomergeChange);
          decodedChange.touchedPaths = await this.deriveReadableTouchedPaths(
            docId,
            metadata,
            allEntryMetadata,
            decodedChange.touchedKeys,
          );
        }
      }
    }
    const parsed = parseDocEntryId(metadata.id);
    const result: DocumentDagEntryDetails = {
      docId,
      entryId: metadata.id,
      entryType: metadata.entryType,
      createdAt: metadata.createdAt,
      createdByPublicKey: metadata.createdByPublicKey,
      dependencyIds: [...metadata.dependencyIds],
      snapshotHeadEntryIds: [...(metadata.snapshotHeadEntryIds ?? [])],
      snapshotHeadHashes: [...(metadata.snapshotHeadHashes ?? [])],
      automergeHash: parsed?.automergeHash ?? null,
      decodedChange,
    };
    this.performanceCallback?.onHistoryOperation?.({
      operation: "describeDocumentDagEntry",
      docId,
      time: Date.now() - startedAt,
      scannedEntries: 1,
      returnedEntries: 1,
      bounded: true,
    });
    return result;
  }

  /**
   * Streams conflict-analysis events for one or more documents.
   *
   * This is the UI/server friendly entry point for conflict analysis. It first
   * does a metadata-only preflight for each document, then only decrypts and
   * replays document changes when the DAG contains concurrency candidates. The
   * yielded DTOs intentionally expose MindooDB concepts only; callers never get
   * direct access to Automerge documents, patches, operation IDs, or objects.
   *
   * @param docIds Document IDs to analyze. Documents are processed sequentially
   *   so browser callers can render progress and stop early without a large
   *   burst of synchronous work.
   * @param options Controls quick/full mode, value detail level, cancellation,
   *   per-document conflict limits, and cooperative event-loop yielding.
   * @returns An async generator yielding progress, conflict, resolution, done,
   *   and error events.
   */
  async *analyzeDocumentConflicts(
    docIds: string[],
    options: DocumentConflictAnalysisOptions = {},
  ): AsyncGenerator<DocumentConflictAnalysisEvent, void, unknown> {
    const scanCheckpoint = await this.getConflictScanCheckpoint();
    const candidateDocIds = await this.resolveConflictAnalysisCandidateDocIds(
      docIds,
      options,
    );
    const totalDocs = candidateDocIds.length;
    let scannedDocs = 0;
    const mode = options.mode ?? "quick";
    let lastYieldAt = Date.now();

    for (const docId of candidateDocIds) {
      this.throwIfConflictAnalysisAborted(options.signal);
      const docStartedAt = Date.now();
      yield { type: "docStart", docId };

      try {
        const allEntryMetadata = await this.scanAllMetadata(this.store, {
          docId,
        });
        yield {
          type: "progress",
          scannedDocs,
          totalDocs,
          docId,
          scannedEntries: allEntryMetadata.length,
          message: `Scanned conflict metadata for document ${docId}`,
        };

        const plan = computeDocumentConflictAnalysisPlan(
          docId,
          allEntryMetadata,
        );
        let conflictsFound = 0;
        let hadConflicts = false;

        if (plan.hasConcurrencyCandidates) {
          const maxConflictsPerDoc =
            options.maxConflictsPerDoc ?? (mode === "quick" ? 1 : undefined);
          const detection = await this.detectDocumentConflictsFromPlan(
            docId,
            plan,
            {
              ...options,
              mode,
              maxConflictsPerDoc,
            },
          );

          for (const conflict of detection.conflicts) {
            this.throwIfConflictAnalysisAborted(options.signal);
            hadConflicts = true;
            conflictsFound += conflict.paths.length;
            yield {
              type: "conflictDetected",
              conflict,
              quick: mode === "quick",
            };
            lastYieldAt = await this.maybeYieldForConflictAnalysis(
              options.yieldEveryMs,
              lastYieldAt,
            );
          }

          if (mode === "full") {
            for (const resolution of detection.resolutions) {
              this.throwIfConflictAnalysisAborted(options.signal);
              yield resolution;
              lastYieldAt = await this.maybeYieldForConflictAnalysis(
                options.yieldEveryMs,
                lastYieldAt,
              );
            }
          }
        }

        scannedDocs++;
        yield {
          type: "docDone",
          docId,
          hadConflicts,
          conflictsFound,
          entriesScanned: allEntryMetadata.length,
        };
        this.performanceCallback?.onHistoryOperation?.({
          operation: "analyzeDocumentConflicts",
          docId,
          time: Date.now() - docStartedAt,
          scannedEntries: allEntryMetadata.length,
          returnedEntries: conflictsFound,
          bounded: true,
        });
      } catch (error) {
        if (options.signal?.aborted) {
          throw error;
        }
        yield { type: "error", docId, error };
        scannedDocs++;
      }

      yield {
        type: "progress",
        scannedDocs,
        totalDocs,
        docId,
        message: `Completed conflict analysis for document ${docId}`,
      };
      lastYieldAt = await this.maybeYieldForConflictAnalysis(
        options.yieldEveryMs,
        lastYieldAt,
      );
    }

    yield {
      type: "scanCheckpoint",
      checkpoint: scanCheckpoint,
    };
  }

  /**
   * Builds a complete conflict report for a single document.
   *
   * This is a convenience wrapper around `analyzeDocumentConflicts()`. It forces
   * full analysis mode, consumes the event stream internally, and returns a
   * stable report object suitable for server-side jobs or UI detail panels.
   *
   * @param docId Document ID to analyze.
   * @param options Report options. The wrapper ignores quick-mode limits because
   *   reports are intended to describe the full known conflict history.
   * @returns Aggregated conflict and resolution information for the document.
   */
  async getDocumentConflictReport(
    docId: string,
    options: DocumentConflictReportOptions = {},
  ): Promise<DocumentConflictReport> {
    const startedAt = Date.now();
    const report: DocumentConflictReport = {
      docId,
      hadConflicts: false,
      conflictsFound: 0,
      conflicts: [],
      resolutions: [],
      entriesScanned: 0,
      errors: [],
      scanCheckpoint: null,
    };

    for await (const event of this.analyzeDocumentConflicts([docId], {
      ...options,
      mode: "full",
    })) {
      if (event.type === "conflictDetected") {
        report.hadConflicts = true;
        report.conflicts.push(event.conflict);
        report.conflictsFound += event.conflict.paths.length;
      } else if (event.type === "conflictResolved") {
        report.resolutions.push(event);
      } else if (event.type === "docDone") {
        report.entriesScanned = event.entriesScanned;
      } else if (event.type === "error") {
        report.errors.push(event);
      } else if (event.type === "scanCheckpoint") {
        report.scanCheckpoint = event.checkpoint;
      }
    }

    this.performanceCallback?.onHistoryOperation?.({
      operation: "getDocumentConflictReport",
      docId,
      time: Date.now() - startedAt,
      scannedEntries: report.entriesScanned,
      returnedEntries: report.conflictsFound,
      bounded: true,
    });
    return report;
  }

  /**
   * Resolves the value each conflicted path had at its merge base.
   *
   * For every query, the database identifies the heads that contributed to
   * the conflict (the merging entry's parents for `entry-after` /
   * `merge-deps` conflicts, or the active heads for `active-heads`
   * conflicts), computes the most recent common ancestor of those heads,
   * materializes the document at that ancestor, and reads the path.
   *
   * Queries that share a merge base are coalesced: the document is
   * materialized at most once per unique base entry.
   *
   * @param docId Document identifier the queries refer to.
   * @param queries One entry per (location, path) lookup the caller wants.
   * @returns A `DocumentConflictBaseValue` aligned 1:1 with `queries`.
   */
  async getDocumentConflictBaseValues(
    docId: string,
    queries: DocumentConflictBaseValueQuery[],
  ): Promise<DocumentConflictBaseValue[]> {
    const startedAt = Date.now();
    if (queries.length === 0) {
      this.performanceCallback?.onHistoryOperation?.({
        operation: "getDocumentConflictBaseValues",
        docId,
        time: Date.now() - startedAt,
        scannedEntries: 0,
        returnedEntries: 0,
        bounded: true,
      });
      return [];
    }

    const allEntryMetadata = await this.scanAllMetadata(this.store, { docId });
    const metadataById = new Map(
      allEntryMetadata.map((entry) => [entry.id, entry] as const),
    );

    type GroupedQuery = {
      readonly originalIndex: number;
      readonly query: DocumentConflictBaseValueQuery;
    };
    type Group = {
      readonly parents: string[];
      readonly queries: GroupedQuery[];
    };

    const groups = new Map<string, Group>();
    for (let index = 0; index < queries.length; index += 1) {
      const query = queries[index];
      const parents = this.resolveConflictBaseParents(
        query.location,
        metadataById,
      );
      const key = parents.length === 0 ? "" : parents.slice().sort().join("|");
      let group = groups.get(key);
      if (!group) {
        group = { parents, queries: [] };
        groups.set(key, group);
      }
      group.queries.push({ originalIndex: index, query });
    }

    const results: DocumentConflictBaseValue[] = new Array(queries.length);

    for (const group of groups.values()) {
      if (group.parents.length === 0) {
        for (const grouped of group.queries) {
          results[grouped.originalIndex] = {
            pathString: grouped.query.pathString,
            baseEntryId: null,
            status: "missing-entry",
            preview: null,
          };
        }
        continue;
      }
      const baseEntryId = this.computeConflictMergeBaseEntryId(
        metadataById,
        group.parents,
      );
      if (baseEntryId === null) {
        for (const grouped of group.queries) {
          results[grouped.originalIndex] = {
            pathString: grouped.query.pathString,
            baseEntryId: null,
            status: "no-base",
            preview: null,
          };
        }
        continue;
      }
      const internalDoc = await this.materializeBranchInternalDoc(
        docId,
        allEntryMetadata,
        baseEntryId,
      );
      if (!internalDoc || internalDoc.isDeleted) {
        for (const grouped of group.queries) {
          results[grouped.originalIndex] = {
            pathString: grouped.query.pathString,
            baseEntryId,
            status: "no-prior-value",
            preview: null,
          };
        }
        continue;
      }
      for (const grouped of group.queries) {
        const value = this.readValueAtDocumentPath(
          internalDoc.doc,
          grouped.query.path,
        );
        if (value === undefined) {
          results[grouped.originalIndex] = {
            pathString: grouped.query.pathString,
            baseEntryId,
            status: "no-prior-value",
            preview: null,
          };
        } else {
          results[grouped.originalIndex] = {
            pathString: grouped.query.pathString,
            baseEntryId,
            status: "available",
            preview: this.previewChangeValue(value),
            value: this.toJsonSafeConflictValue(value),
          };
        }
      }
    }

    this.performanceCallback?.onHistoryOperation?.({
      operation: "getDocumentConflictBaseValues",
      docId,
      time: Date.now() - startedAt,
      scannedEntries: allEntryMetadata.length,
      returnedEntries: results.length,
      bounded: true,
    });
    return results;
  }

  /**
   * Returns the head entry IDs whose merge base should be resolved for one
   * conflict location. Filters out IDs that aren't present in the local
   * metadata so callers don't try to materialize against missing entries.
   */
  private resolveConflictBaseParents(
    location: DocumentConflictLocation,
    metadataById: Map<string, StoreEntryMetadata>,
  ): string[] {
    if (location.kind === "active-heads") {
      return location.headEntryIds.filter((id) => metadataById.has(id));
    }
    if (!location.entryId) {
      return [];
    }
    const entry = metadataById.get(location.entryId);
    if (!entry) {
      return [];
    }
    return entry.dependencyIds.filter((id) => metadataById.has(id));
  }

  /**
   * Computes the most recent common ancestor of `parents` in the document's
   * dependency DAG.
   *
   * Returns the deepest common ancestor (an ancestor that is not itself a
   * proper ancestor of another common ancestor). If multiple deepest
   * candidates exist, the one with the highest `createdAt` wins so the UI
   * shows a base value as close to the conflict as possible.
   */
  private computeConflictMergeBaseEntryId(
    metadataById: Map<string, StoreEntryMetadata>,
    parents: string[],
  ): string | null {
    if (parents.length === 0) {
      return null;
    }
    if (parents.length === 1) {
      return parents[0];
    }

    const ancestorCache = new Map<string, Set<string>>();
    const collectAncestors = (startId: string): Set<string> => {
      const cached = ancestorCache.get(startId);
      if (cached) {
        return cached;
      }
      const visited = new Set<string>();
      const queue: string[] = [startId];
      while (queue.length > 0) {
        const id = queue.shift()!;
        if (visited.has(id)) {
          continue;
        }
        visited.add(id);
        const meta = metadataById.get(id);
        if (!meta) {
          continue;
        }
        for (const dep of meta.dependencyIds) {
          if (!visited.has(dep)) {
            queue.push(dep);
          }
        }
      }
      ancestorCache.set(startId, visited);
      return visited;
    };

    let common: Set<string> | null = null;
    for (const parent of parents) {
      const ancestors = collectAncestors(parent);
      if (common === null) {
        common = new Set(ancestors);
      } else {
        const next = new Set<string>();
        for (const id of common) {
          if (ancestors.has(id)) {
            next.add(id);
          }
        }
        common = next;
      }
      if (common.size === 0) {
        return null;
      }
    }
    if (!common || common.size === 0) {
      return null;
    }

    const isProperAncestorOfAnother = new Set<string>();
    for (const id of common) {
      const ancestors = collectAncestors(id);
      for (const ancestorId of ancestors) {
        if (ancestorId !== id && common.has(ancestorId)) {
          isProperAncestorOfAnother.add(ancestorId);
        }
      }
    }

    const deepest: string[] = [];
    for (const id of common) {
      if (!isProperAncestorOfAnother.has(id)) {
        deepest.push(id);
      }
    }
    if (deepest.length === 0) {
      return null;
    }
    deepest.sort((a, b) => {
      const tA = metadataById.get(a)?.createdAt ?? 0;
      const tB = metadataById.get(b)?.createdAt ?? 0;
      if (tA !== tB) {
        return tB - tA;
      }
      return a.localeCompare(b);
    });
    return deepest[0];
  }

  /**
   * Captures the current local receipt/index position for future incremental
   * conflict scans.
   */
  async getConflictScanCheckpoint(): Promise<ConflictScanCheckpoint> {
    const latestCursor = this.getLatestChangeCursor();
    return {
      changeSeqAsOf: latestCursor?.changeSeq ?? 0,
      storeReceiptOrderAsOf: await this.getStoreMaxReceiptOrder(),
      takenAt: semanticNow(),
    };
  }

  /**
   * Narrows scan work to documents whose indexed latest state changed after the
   * caller's checkpoint. When the caller asks for pre-existing unresolved
   * conflicts, every requested document remains a candidate because an old active
   * conflict may still need to be returned.
   */
  private async resolveConflictAnalysisCandidateDocIds(
    docIds: string[],
    options: DocumentConflictAnalysisOptions,
  ): Promise<string[]> {
    if (!options.since || options.includeUnresolvedFromBefore) {
      return docIds;
    }
    const requestedDocIds = new Set(docIds);
    const movedDocIds = new Set<string>();
    const cursor: ProcessChangesCursor = {
      changeSeq: options.since.changeSeqAsOf,
      lastModified: 0,
      docId: "",
    };
    for await (const summary of this.iterateChangeMetadataSince(cursor)) {
      if (requestedDocIds.has(summary.docId)) {
        movedDocIds.add(summary.docId);
      }
    }
    return docIds.filter((docId) => movedDocIds.has(docId));
  }

  /**
   * Finds the latest local store receipt order. This is intentionally metadata
   * only and works with stores that do not expose a direct max-receipt query.
   */
  private async getStoreMaxReceiptOrder(): Promise<number | undefined> {
    let maxReceiptOrder: number | undefined;
    const metadata = await this.scanAllMetadata(this.store);
    for (const entry of metadata) {
      if (typeof entry.receiptOrder !== "number") {
        continue;
      }
      maxReceiptOrder =
        maxReceiptOrder === undefined
          ? entry.receiptOrder
          : Math.max(maxReceiptOrder, entry.receiptOrder);
    }
    return maxReceiptOrder;
  }

  /**
   * Replays verified document changes and detects conflict/resolution events.
   *
   * The input `plan` is metadata-only and has already determined that analyzing
   * this document is worth the cost. This method performs the private Automerge
   * work: decrypting changes, replaying them in dependency order, inspecting
   * changed paths, and optionally resolving conflicting value summaries. All
   * Automerge-specific objects are converted to MindooDB DTOs before returning.
   *
   * Conflict detection has three phases:
   * 1. Before applying a change, inspect existing multi-head states. This catches
   *    conflicts that exist between active heads and conflicts that are about to
   *    be resolved by a merge/resolution change.
   * 2. After applying a change, inspect Automerge patches for changed paths and
   *    confirm conflicts with `getConflicts()` on those changed paths only.
   * 3. After replay completes, inspect remaining active heads so unresolved
   *    conflicts are still reported for documents that never wrote a merge change.
   *
   * @param docId Document being analyzed.
   * @param plan Metadata-only replay/concurrency plan for the document.
   * @param options Analysis options propagated from the public API.
   * @returns Conflict findings, resolution events, and the number of entries
   *   successfully replayed.
   */
  private async detectDocumentConflictsFromPlan(
    docId: string,
    plan: ReturnType<typeof computeDocumentConflictAnalysisPlan>,
    options: DocumentConflictAnalysisOptions,
  ): Promise<ConflictDetectionResult> {
    const verifiedChanges = await this.loadVerifiedReplayChanges(
      plan.replayEntries,
    );
    const hashToEntryId = this.buildAutomergeHashToEntryId(
      plan.replayEntries,
      verifiedChanges,
    );
    const activeConflictPaths = new Map<string, DocumentConflictPath>();
    const conflicts: DocumentConflictSummary[] = [];
    const resolutions: Array<
      Extract<DocumentConflictAnalysisEvent, { type: "conflictResolved" }>
    > = [];
    const maxConflictsPerDoc = options.maxConflictsPerDoc;
    let entriesApplied = 0;
    let doc = Automerge.init<MindooDocPayload>();

    for (const entryId of plan.orderedReplayEntryIds) {
      this.throwIfConflictAnalysisAborted(options.signal);
      const change = verifiedChanges.get(entryId);
      if (!change) {
        continue;
      }

      const beforeHeads = Automerge.getHeads(doc);
      // A multi-head state can already contain conflicts before the next change
      // is applied. This is especially important for resolution changes: the
      // conflict exists in the dependency heads and disappears after the write.
      if (beforeHeads.length > 1) {
        const alreadyReported = new Set([
          ...conflicts.flatMap((conflict) =>
            conflict.paths.map((path) => path.pathString),
          ),
          ...activeConflictPaths.keys(),
        ]);
        const preApplyConflictPaths = this.collectDocumentConflictPaths(
          doc,
          options.detail === "values",
        ).filter((path) => !alreadyReported.has(path.pathString));
        const conflictPathCount = conflicts.reduce(
          (count, conflict) => count + conflict.paths.length,
          0,
        );
        const remainingBudget =
          maxConflictsPerDoc === undefined
            ? preApplyConflictPaths.length
            : Math.max(0, maxConflictsPerDoc - conflictPathCount);
        const boundedPreApplyConflictPaths = preApplyConflictPaths.slice(
          0,
          remainingBudget,
        );
        if (boundedPreApplyConflictPaths.length > 0) {
          for (const path of boundedPreApplyConflictPaths) {
            activeConflictPaths.set(path.pathString, path);
          }
          if (this.shouldEmitConflictObservation(change.entry, options)) {
            conflicts.push({
              docId,
              location: {
                kind:
                  change.entry.dependencyIds.length > 1
                    ? "merge-deps"
                    : "active-heads",
                entryId: change.entry.id,
                createdAt: change.entry.createdAt,
                receiptOrder: change.entry.receiptOrder,
                createdByPublicKey: change.entry.createdByPublicKey,
                headEntryIds: beforeHeads
                  .map((head) => hashToEntryId.get(head))
                  .filter(
                    (headEntryId): headEntryId is string =>
                      typeof headEntryId === "string",
                  ),
                automergeHeads: [...beforeHeads],
              },
              paths: boundedPreApplyConflictPaths,
            });
          }
        }
      }
      const afterDoc = Automerge.loadIncremental(doc, change.changeBytes);
      const afterHeads = Automerge.getHeads(afterDoc);
      const patches = this.diffAutomergeHeads(
        afterDoc,
        beforeHeads,
        afterHeads,
      );
      const detectedPaths = new Map<string, DocumentConflictPath>();

      // Patches tell us which paths changed, keeping analysis proportional to
      // the change size. We then confirm conflict state with getConflicts() for
      // those paths only, rather than walking arbitrary JSON after every change.
      for (const patch of patches) {
        const path = this.getConflictPatchPath(patch);
        if (!path) {
          continue;
        }
        if (this.isInternalConflictPath(path)) {
          continue;
        }
        const pathString = formatDocumentConflictPath(path);
        const action = this.getConflictPatchAction(patch);
        const isConflictPut =
          action === "put" &&
          (this.isConflictPatch(patch) ||
            this.hasDocumentConflictAtPath(afterDoc, path));

        if (isConflictPut) {
          const conflictPath = this.buildDocumentConflictPath(
            afterDoc,
            path,
            options.detail === "values",
          );
          detectedPaths.set(pathString, conflictPath);
          activeConflictPaths.set(pathString, conflictPath);
          continue;
        }

        if (
          (action === "put" || action === "del") &&
          activeConflictPaths.has(pathString)
        ) {
          if (this.shouldEmitConflictObservation(change.entry, options)) {
            resolutions.push({
              type: "conflictResolved",
              docId,
              entryId: change.entry.id,
              createdAt: change.entry.createdAt,
              receiptOrder: change.entry.receiptOrder,
              createdByPublicKey: change.entry.createdByPublicKey,
              path: activeConflictPaths.get(pathString)!,
              automergeHash: change.automergeHash,
            });
          }
          activeConflictPaths.delete(pathString);
        }
      }

      if (
        detectedPaths.size > 0 &&
        this.shouldEmitConflictObservation(change.entry, options)
      ) {
        conflicts.push({
          docId,
          location: {
            kind: "entry-after",
            entryId: change.entry.id,
            createdAt: change.entry.createdAt,
            receiptOrder: change.entry.receiptOrder,
            createdByPublicKey: change.entry.createdByPublicKey,
            headEntryIds: afterHeads
              .map((head) => hashToEntryId.get(head))
              .filter(
                (headEntryId): headEntryId is string =>
                  typeof headEntryId === "string",
              ),
            automergeHeads: [...afterHeads],
          },
          paths: Array.from(detectedPaths.values()).sort((left, right) =>
            left.pathString.localeCompare(right.pathString),
          ),
        });
      }

      doc = afterDoc;
      entriesApplied++;

      const conflictPathCount = conflicts.reduce(
        (count, conflict) => count + conflict.paths.length,
        0,
      );
      if (
        maxConflictsPerDoc !== undefined &&
        conflictPathCount >= maxConflictsPerDoc
      ) {
        break;
      }
    }

    // If the document still has multiple active heads after replay, there may
    // be unresolved conflicts with no later patch to surface them. Do one final
    // tree scan in that bounded case so active conflicts are visible.
    if (
      plan.activeHeadEntryIds.length > 1 &&
      (maxConflictsPerDoc === undefined ||
        conflicts.reduce(
          (count, conflict) => count + conflict.paths.length,
          0,
        ) < maxConflictsPerDoc)
    ) {
      const alreadyReported = new Set(
        conflicts.flatMap((conflict) =>
          conflict.paths.map((path) => path.pathString),
        ),
      );
      const activeConflictPaths = this.collectDocumentConflictPaths(
        doc,
        options.detail === "values",
      ).filter((path) => !alreadyReported.has(path.pathString));
      const remainingBudget =
        maxConflictsPerDoc === undefined
          ? activeConflictPaths.length
          : Math.max(
              0,
              maxConflictsPerDoc -
                conflicts.reduce(
                  (count, conflict) => count + conflict.paths.length,
                  0,
                ),
            );
      const boundedActiveConflictPaths = activeConflictPaths.slice(
        0,
        remainingBudget,
      );
      if (boundedActiveConflictPaths.length > 0) {
        const activeHeadEntries = plan.activeHeadEntryIds
          .map((entryId) => plan.replayById.get(entryId))
          .filter((entry): entry is StoreEntryMetadata => entry !== undefined);
        const latestActiveHeadEntry = activeHeadEntries.sort((left, right) => {
          const leftOrder = left.receiptOrder ?? left.createdAt;
          const rightOrder = right.receiptOrder ?? right.createdAt;
          return leftOrder !== rightOrder
            ? rightOrder - leftOrder
            : right.id.localeCompare(left.id);
        })[0];
        if (
          options.includeUnresolvedFromBefore ||
          this.shouldEmitConflictObservation(latestActiveHeadEntry, options)
        ) {
          conflicts.push({
            docId,
            location: {
              kind: "active-heads",
              entryId: latestActiveHeadEntry?.id,
              createdAt: latestActiveHeadEntry?.createdAt,
              receiptOrder: latestActiveHeadEntry?.receiptOrder,
              createdByPublicKey: latestActiveHeadEntry?.createdByPublicKey,
              headEntryIds: [...plan.activeHeadEntryIds],
              automergeHeads: Automerge.getHeads(doc),
            },
            paths: boundedActiveConflictPaths,
          });
        }
      }
    }

    return { conflicts, resolutions, entriesApplied };
  }

  /**
   * Applies incremental-scan visibility rules to conflict and resolution events.
   *
   * Receipt order is preferred because it represents local arrival. Created-at is
   * only a fallback for legacy metadata that predates receipt-order assignment.
   */
  private shouldEmitConflictObservation(
    entry: StoreEntryMetadata | undefined,
    options: DocumentConflictAnalysisOptions,
  ): boolean {
    if (!options.since) {
      return true;
    }
    if (!entry) {
      return options.includeUnresolvedFromBefore === true;
    }
    if (
      typeof entry.receiptOrder === "number" &&
      typeof options.since.storeReceiptOrderAsOf === "number"
    ) {
      return entry.receiptOrder > options.since.storeReceiptOrderAsOf;
    }
    return entry.createdAt > options.since.takenAt;
  }

  /**
   * Loads, verifies, decrypts, and decodes replay changes for conflict analysis.
   *
   * This mirrors the security checks used by normal materialization paths:
   * admin-only databases ignore non-admin entries, signatures are verified
   * before decryption, and malformed/missing entries are skipped with warnings.
   *
   * @param replayEntries Metadata entries selected by the conflict planner.
   * @returns Map keyed by store entry ID containing decrypted change bytes and
   *   decoded Automerge hash/dependency metadata for private replay.
   */
  private async loadVerifiedReplayChanges(
    replayEntries: StoreEntryMetadata[],
  ): Promise<Map<string, VerifiedReplayChange>> {
    if (replayEntries.length > 0) {
      await this.ingestSealedKeyFromEntries(replayEntries);
    }
    const loadedEntries =
      replayEntries.length > 0
        ? await this.store.getEntries(replayEntries.map((entry) => entry.id))
        : [];
    const entryById = new Map(loadedEntries.map((entry) => [entry.id, entry]));
    const result = new Map<string, VerifiedReplayChange>();

    for (const metadata of replayEntries) {
      const entry = entryById.get(metadata.id);
      if (!entry) {
        this.logger.warn(
          `Conflict analysis: entry ${metadata.id} not found in store, skipping`,
        );
        continue;
      }
      if (await this.shouldSkipLoadedEntryForBuiltin(entry)) {
        this.logger.warn(
          `Admin-only DB: skipping conflict analysis entry ${entry.id} not signed by admin key`,
        );
        continue;
      }
      const isValid = await this.verifyEntrySignatureForDb(
        entry,
        entry.encryptedData,
      );
      if (!isValid) {
        this.logger.warn(
          `Invalid signature for conflict analysis entry ${entry.id}, skipping`,
        );
        continue;
      }
      const changeBytes = await this.tenant.decryptPayload(
        entry.encryptedData,
        entry.decryptionKeyId,
      );
      const decodedChange = Automerge.decodeChange(changeBytes) as Record<
        string,
        unknown
      >;
      result.set(metadata.id, {
        entry: metadata,
        changeBytes,
        automergeHash:
          typeof decodedChange.hash === "string" ? decodedChange.hash : null,
        dependencyHashes: Array.isArray(decodedChange.deps)
          ? decodedChange.deps.filter(
              (dep): dep is string => typeof dep === "string",
            )
          : [],
      });
    }

    return result;
  }

  /**
   * Builds a private lookup from Automerge change hashes to MindooDB entry IDs.
   *
   * Public conflict DTOs use MindooDB entry IDs, while Automerge heads are
   * hashes. This lookup lets us translate internal head sets back to stable
   * store-entry references for UI and report consumers.
   *
   * @param replayEntries Store metadata for replay entries.
   * @param verifiedChanges Decrypted/decoded changes keyed by entry ID.
   * @returns Map from Automerge hash to MindooDB store entry ID.
   */
  private buildAutomergeHashToEntryId(
    replayEntries: StoreEntryMetadata[],
    verifiedChanges: Map<string, VerifiedReplayChange>,
  ): Map<string, string> {
    const result = new Map<string, string>();
    for (const entry of replayEntries) {
      const parsed = parseDocEntryId(entry.id);
      if (parsed) {
        result.set(parsed.automergeHash, entry.id);
      }
      const verified = verifiedChanges.get(entry.id);
      if (verified?.automergeHash) {
        result.set(verified.automergeHash, entry.id);
      }
    }
    return result;
  }

  /**
   * Calls Automerge's diff API through a defensive private adapter.
   *
   * The public API must not depend on Automerge patch types. This wrapper keeps
   * the cast and optional-method handling localized so a future Automerge API
   * change affects only this internal method.
   *
   * @param doc Materialized internal Automerge document containing both head sets.
   * @param beforeHeads Heads before applying the current change.
   * @param afterHeads Heads after applying the current change.
   * @returns Raw patch-like records for internal inspection only.
   */
  private diffAutomergeHeads(
    doc: AutomergeTypes.Doc<MindooDocPayload>,
    beforeHeads: string[],
    afterHeads: string[],
  ): Array<Record<string, unknown>> {
    const automergeApi = Automerge as unknown as {
      diff?: (
        doc: AutomergeTypes.Doc<MindooDocPayload>,
        before: string[],
        after: string[],
      ) => Array<Record<string, unknown>>;
    };
    if (typeof automergeApi.diff !== "function") {
      return [];
    }
    return automergeApi.diff(doc, beforeHeads, afterHeads);
  }

  /**
   * Reads a patch action without leaking Automerge patch types into the codebase.
   *
   * @param patch Raw patch-like record returned by the private diff adapter.
   * @returns Patch action string, or null when unavailable.
   */
  private getConflictPatchAction(
    patch: Record<string, unknown>,
  ): string | null {
    return typeof patch.action === "string" ? patch.action : null;
  }

  /**
   * Normalizes a raw patch path into a JSON-safe MindooDB path array.
   *
   * @param patch Raw patch-like record returned by the private diff adapter.
   * @returns A path made of string/number segments, or null for unsupported
   *   patch shapes.
   */
  private getConflictPatchPath(
    patch: Record<string, unknown>,
  ): Array<string | number> | null {
    const path = patch.path;
    if (!Array.isArray(path) || path.length === 0) {
      return null;
    }
    const normalized = path.filter(
      (segment): segment is string | number =>
        typeof segment === "string" || typeof segment === "number",
    );
    return normalized.length === path.length ? normalized : null;
  }

  /**
   * Checks Automerge's optional conflict marker on a raw patch.
   *
   * Some conflict states are not surfaced solely by this flag, so callers also
   * verify changed paths with `hasDocumentConflictAtPath()`.
   *
   * @param patch Raw patch-like record returned by the private diff adapter.
   * @returns True when the patch explicitly says it wrote a conflicted value.
   */
  private isConflictPatch(patch: Record<string, unknown>): boolean {
    return patch.conflict === true;
  }

  /**
   * Filters MindooDB bookkeeping fields out of app-facing conflict results.
   *
   * `_lastModified` can conflict naturally because independent replicas update
   * it during every change. Reporting it would be noisy and not useful to app
   * developers analyzing their own JSON payload.
   *
   * @param path Candidate conflict path.
   * @returns True when the path belongs to MindooDB internals.
   */
  private isInternalConflictPath(path: Array<string | number>): boolean {
    return path[0] === "_lastModified";
  }

  /**
   * Confirms whether a specific document path currently has multiple values.
   *
   * This is the narrow, path-level use of Automerge conflict inspection. It is
   * called only for paths surfaced by patches or by the bounded active-head scan.
   *
   * @param doc Internal document or nested object containing the candidate path.
   * @param path Path relative to `doc`.
   * @returns True when Automerge reports more than one conflicting value.
   */
  private hasDocumentConflictAtPath(
    doc: AutomergeTypes.Doc<MindooDocPayload>,
    path: Array<string | number>,
  ): boolean {
    if (path.length === 0) {
      return false;
    }
    const prop = path[path.length - 1];
    const parent = this.readValueAtDocumentPath(doc, path.slice(0, -1));
    if (parent === undefined || parent === null) {
      return false;
    }
    const conflicts = Automerge.getConflicts(parent as never, prop as never);
    return !!conflicts && Object.keys(conflicts).length > 1;
  }

  /**
   * Converts a conflict path into the public DTO representation.
   *
   * @param doc Internal document used to optionally resolve value summaries.
   * @param path JSON-style path segments for the conflicted field.
   * @param includeValues Whether to include winner/loser value summaries.
   * @returns Public path DTO with optional conflict values.
   */
  private buildDocumentConflictPath(
    doc: AutomergeTypes.Doc<MindooDocPayload>,
    path: Array<string | number>,
    includeValues: boolean,
  ): DocumentConflictPath {
    const pathString = formatDocumentConflictPath(path);
    const result: DocumentConflictPath = { path: [...path], pathString };
    if (includeValues) {
      result.values = this.getDocumentConflictValueSummaries(doc, path);
    }
    return result;
  }

  /**
   * Scans a materialized document for current conflicts.
   *
   * This is intentionally used only for bounded multi-head states: before a
   * resolving change is applied and after replay if unresolved active heads
   * remain. Regular per-change analysis stays patch-driven for performance.
   *
   * @param doc Internal materialized document to inspect.
   * @param includeValues Whether to include value summaries in returned paths.
   * @returns Sorted conflict path DTOs.
   */
  private collectDocumentConflictPaths(
    doc: AutomergeTypes.Doc<MindooDocPayload>,
    includeValues: boolean,
  ): DocumentConflictPath[] {
    const results = new Map<string, DocumentConflictPath>();
    const seen = new WeakSet<object>();
    this.collectDocumentConflictPathsFromParent(
      doc,
      doc,
      [],
      includeValues,
      results,
      seen,
    );
    return Array.from(results.values()).sort((left, right) =>
      left.pathString.localeCompare(right.pathString),
    );
  }

  /**
   * Recursive worker for `collectDocumentConflictPaths()`.
   *
   * @param root Root internal document used when value summaries need absolute
   *   paths.
   * @param parent Current object/array being inspected.
   * @param basePath Path from `root` to `parent`.
   * @param includeValues Whether to include value summaries.
   * @param results Mutable result map keyed by path string.
   * @param seen Object identity set used to avoid cycles/proxy revisits.
   */
  private collectDocumentConflictPathsFromParent(
    root: AutomergeTypes.Doc<MindooDocPayload>,
    parent: unknown,
    basePath: Array<string | number>,
    includeValues: boolean,
    results: Map<string, DocumentConflictPath>,
    seen: WeakSet<object>,
  ): void {
    if (parent === null || parent === undefined || typeof parent !== "object") {
      return;
    }
    if (seen.has(parent)) {
      return;
    }
    seen.add(parent);

    const keys: Array<string | number> = Array.isArray(parent)
      ? parent.map((_value, index) => index)
      : Object.keys(parent);

    for (const key of keys) {
      const path = [...basePath, key];
      if (this.isInternalConflictPath(path)) {
        continue;
      }
      if (
        this.hasDocumentConflictAtPath(
          parent as AutomergeTypes.Doc<MindooDocPayload>,
          [key],
        )
      ) {
        const conflictPath = this.buildDocumentConflictPath(
          root,
          path,
          includeValues,
        );
        results.set(conflictPath.pathString, conflictPath);
      }
      this.collectDocumentConflictPathsFromParent(
        root,
        (parent as Record<string | number, unknown>)[key],
        path,
        includeValues,
        results,
        seen,
      );
    }
  }

  /**
   * Reads winner/loser summaries for one conflicted path.
   *
   * Values are converted into JSON-safe summaries so callers can inspect them
   * without seeing Automerge-specific wrappers or mutable document objects.
   *
   * @param doc Internal document containing the conflict.
   * @param path Absolute path to the conflicted field.
   * @returns Stable list of conflict value summaries.
   */
  private getDocumentConflictValueSummaries(
    doc: AutomergeTypes.Doc<MindooDocPayload>,
    path: Array<string | number>,
  ): DocumentConflictValueSummary[] {
    if (path.length === 0) {
      return [];
    }
    const prop = path[path.length - 1];
    const parent = this.readValueAtDocumentPath(doc, path.slice(0, -1));
    if (parent === undefined || parent === null) {
      return [];
    }
    const conflicts = Automerge.getConflicts(parent as never, prop as never);
    if (!conflicts) {
      return [];
    }
    const winner = this.readValueAtDocumentPath(doc, path);
    const winnerFingerprint = this.fingerprintConflictValue(winner);
    return Object.entries(conflicts)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([conflictId, value]) => ({
        conflictId,
        preview: this.previewChangeValue(value),
        value: this.toJsonSafeConflictValue(value),
        isWinner: this.fingerprintConflictValue(value) === winnerFingerprint,
      }));
  }

  /**
   * Reads a nested value using the public path representation.
   *
   * @param root Root object/document to read from.
   * @param path String/number path segments.
   * @returns The value at the path, or undefined when any segment is missing.
   */
  private readValueAtDocumentPath(
    root: unknown,
    path: Array<string | number>,
  ): unknown {
    let current = root;
    for (const segment of path) {
      if (current === null || current === undefined) {
        return undefined;
      }
      current = (current as Record<string | number, unknown>)[segment];
    }
    return current;
  }

  /**
   * Produces a stable comparison key for conflict winner detection.
   *
   * @param value Value to fingerprint.
   * @returns String key derived from the JSON-safe representation.
   */
  private fingerprintConflictValue(value: unknown): string {
    try {
      return JSON.stringify(this.toJsonSafeConflictValue(value));
    } catch {
      return String(value);
    }
  }

  /**
   * Converts arbitrary conflict values to bounded, JSON-safe data.
   *
   * This avoids exposing live Automerge objects and prevents very deep or cyclic
   * structures from overwhelming reports.
   *
   * @param value Value to convert.
   * @param depth Current recursion depth.
   * @param seen Objects already visited during this conversion.
   * @returns JSON-safe scalar, array/object subset, or compact placeholder.
   */
  private toJsonSafeConflictValue(
    value: unknown,
    depth = 0,
    seen = new WeakSet<object>(),
  ): unknown {
    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean"
    ) {
      return value;
    }
    if (
      value === undefined ||
      typeof value === "function" ||
      typeof value === "symbol"
    ) {
      return undefined;
    }
    if (value instanceof Uint8Array) {
      return { type: "Uint8Array", byteLength: value.byteLength };
    }
    if (typeof value !== "object") {
      return String(value);
    }
    if (seen.has(value)) {
      return "[Circular]";
    }
    if (depth >= 4) {
      return this.previewChangeValue(value);
    }
    seen.add(value);
    if (Array.isArray(value)) {
      return value
        .slice(0, 50)
        .map((item) => this.toJsonSafeConflictValue(item, depth + 1, seen));
    }
    const result: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value).slice(0, 50)) {
      result[key] = this.toJsonSafeConflictValue(child, depth + 1, seen);
    }
    return result;
  }

  /**
   * Throws when the caller cancels conflict analysis.
   *
   * @param signal Optional `AbortSignal` supplied through analysis options.
   */
  private throwIfConflictAnalysisAborted(signal?: AbortSignal): void {
    if (signal?.aborted) {
      throw new Error("Conflict analysis aborted");
    }
  }

  /**
   * Cooperatively yields to the event loop during long browser/server scans.
   *
   * @param yieldEveryMs Minimum elapsed time before yielding. Undefined disables
   *   cooperative yielding; `0` yields at every call site.
   * @param lastYieldAt Timestamp of the previous yield.
   * @returns Updated timestamp to carry into the next call.
   */
  private async maybeYieldForConflictAnalysis(
    yieldEveryMs: number | undefined,
    lastYieldAt: number,
  ): Promise<number> {
    if (yieldEveryMs === undefined || yieldEveryMs < 0) {
      return lastYieldAt;
    }
    const now = Date.now();
    if (now - lastYieldAt < yieldEveryMs) {
      return lastYieldAt;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    return Date.now();
  }

  /**
   * Derives human-readable changed field paths for one DAG entry.
   *
   * This compares the branch-local document state at the selected entry with each
   * reachable parent state, then normalizes array indices so the UI can show stable
   * paths such as `_attachments[].fileName` instead of raw Automerge op keys only.
   */
  private async deriveReadableTouchedPaths(
    docId: string,
    entryMetadata: StoreEntryMetadata,
    allEntryMetadata: StoreEntryMetadata[],
    touchedKeys: string[],
  ): Promise<string[]> {
    if (entryMetadata.entryType === "doc_snapshot") {
      return [];
    }

    const currentDoc = await this.materializeBranchInternalDoc(
      docId,
      allEntryMetadata,
      entryMetadata.id,
    );
    const currentData = this.getReadableDiffValueForDoc(currentDoc);
    const parentEntryIds = entryMetadata.dependencyIds.filter((dependencyId) =>
      allEntryMetadata.some((entry) => entry.id === dependencyId),
    );
    const diffPaths = new Set<string>();

    if (parentEntryIds.length === 0) {
      this.collectReadableDiffPaths(undefined, currentData, "", diffPaths);
    } else {
      for (const parentEntryId of parentEntryIds) {
        const parentDoc = await this.materializeBranchInternalDoc(
          docId,
          allEntryMetadata,
          parentEntryId,
        );
        const parentData = this.getReadableDiffValueForDoc(parentDoc);
        this.collectReadableDiffPaths(parentData, currentData, "", diffPaths);
      }
    }

    const normalizedPaths = Array.from(diffPaths)
      .map((path) => path.replace(/\[\d+\]/g, "[]"))
      .filter(
        (path, index, allPaths) =>
          path.length > 0 && allPaths.indexOf(path) === index,
      )
      .sort();
    if (normalizedPaths.length === 0) {
      return [];
    }

    const touchedKeySet = new Set(touchedKeys);
    if (touchedKeySet.size === 0) {
      return normalizedPaths;
    }

    const filteredPaths = normalizedPaths.filter((path) =>
      touchedKeySet.has(this.extractLeafPathSegment(path)),
    );
    return filteredPaths.length > 0 ? filteredPaths : normalizedPaths;
  }

  async getAllDocumentIds(options?: ListDocumentIdsOptions): Promise<string[]> {
    // Return all non-deleted document IDs from index, optionally narrowed to a
    // list of id prefixes (matched on the `<prefix>_` boundary; see matchesDocIdPrefix).
    const idPrefix = this.normalizeIdPrefixFilter(options?.idPrefix);
    const docIds: string[] = [];
    for (const entry of this.index.values()) {
      if (entry.accessState === "visible" && !entry.isDeleted) {
        if (idPrefix && !matchesAnyDocIdPrefix(entry.docId, idPrefix)) continue;
        docIds.push(entry.docId);
      }
    }
    return docIds;
  }

  async getDeletedDocumentIds(
    options?: ListDocumentIdsOptions,
  ): Promise<string[]> {
    const idPrefix = this.normalizeIdPrefixFilter(options?.idPrefix);
    const docIds: string[] = [];
    for (const entry of this.index.values()) {
      if (entry.accessState === "visible" && entry.isDeleted) {
        if (idPrefix && !matchesAnyDocIdPrefix(entry.docId, idPrefix)) continue;
        docIds.push(entry.docId);
      }
    }
    return docIds;
  }

  async listDocumentCreationDates(
    options?: ListDocumentCreationDatesOptions,
  ): Promise<DocumentCreationDate[]> {
    const startedAt = Date.now();
    const idPrefix = this.normalizeIdPrefixFilter(options?.idPrefix);
    const include = options?.include ?? "existing";
    const matchesLifecycle = (isDeleted: boolean): boolean =>
      include === "all" ? true : include === "deleted" ? isDeleted : !isDeleted;

    // The index is the document universe here: it is already access-filtered
    // and, on a time-travel instance, already reflects existence and deletion
    // at the cutoff (every scan feeding it is bounded by timeTravelDate). So
    // the scan below only has to supply dates, never lifecycle state.
    const candidates = this.index.toArray().filter(
      (entry) =>
        entry.accessState === "visible" &&
        matchesLifecycle(entry.isDeleted) &&
        (idPrefix === undefined || matchesAnyDocIdPrefix(entry.docId, idPrefix)),
    );
    if (candidates.length === 0) {
      return [];
    }

    // One metadata-only pass over the whole store. doc_snapshot is included as
    // the fallback origin for documents whose doc_create was dropped by
    // compaction; a snapshot is always younger than the create it replaces, so
    // the oldest of the two is the best creation date available.
    const originEntries = await this.scanAllMetadata(this.store, {
      entryTypes: ["doc_create", "doc_snapshot"],
    });
    const createdAtByDocId = new Map<string, number>();
    for (const entry of originEntries) {
      const known = createdAtByDocId.get(entry.docId);
      if (known === undefined || entry.createdAt < known) {
        createdAtByDocId.set(entry.docId, entry.createdAt);
      }
    }

    const results: DocumentCreationDate[] = candidates.map((entry) => ({
      docId: entry.docId,
      // A document whose entire origin was purged keeps its index entry. Date
      // it by its last change rather than dropping it from the listing.
      createdAt: createdAtByDocId.get(entry.docId) ?? entry.lastModified,
      isDeleted: entry.isDeleted,
    }));
    // Plain comparison, NOT localeCompare: ids are ObjectIds in ASCII order and
    // locale collation would reorder digits against letters, so the tie-break
    // for same-millisecond documents would no longer follow their ids.
    results.sort((left, right) =>
      left.createdAt !== right.createdAt
        ? left.createdAt - right.createdAt
        : left.docId < right.docId
          ? -1
          : left.docId > right.docId
            ? 1
            : 0,
    );
    if (options?.order === "desc") {
      results.reverse();
    }

    this.logger.debug(
      `Listed ${results.length} document creation date(s) from ${originEntries.length} ` +
        `origin entries in ${Date.now() - startedAt}ms`,
    );
    return results;
  }

  async getAllDocumentIdsAtTimestamp(timestamp: number): Promise<string[]> {
    // findEntries() uses an exclusive upper bound (createdAt < creationDateUntil).
    // Query up to timestamp + 1 so entries created exactly at `timestamp` are included
    // for the strict checks below (createTime < timestamp, deleteTime > timestamp).
    let upperBoundExclusive =
      timestamp === Number.MAX_SAFE_INTEGER ? timestamp : timestamp + 1;
    if (this.timeTravelDate != null && this.timeBasis === "author") {
      upperBoundExclusive = Math.min(upperBoundExclusive, this.timeTravelDate);
    }

    // We only need lifecycle metadata for this query. Changes and snapshots can
    // affect document contents, but create/delete/undelete determine existence.
    // A trusted-clock instance bounds by its cutoff in memory instead.
    const [creates, deletes, undeletes] = (await Promise.all([
      this.store.findEntries("doc_create", null, upperBoundExclusive),
      this.store.findEntries("doc_delete", null, upperBoundExclusive),
      this.store.findEntries("doc_undelete", null, upperBoundExclusive),
    ])).map((entries) => this.filterTimeTravelPage(entries));

    const lifecycleEntriesByDocId = new Map<string, StoreEntryMetadata[]>();
    const addLifecycleEntry = (entry: StoreEntryMetadata) => {
      // Group entries by document so each document's lifecycle can be evaluated
      // independently without materializing its Automerge state.
      const entries = lifecycleEntriesByDocId.get(entry.docId) ?? [];
      entries.push(entry);
      lifecycleEntriesByDocId.set(entry.docId, entries);
    };
    for (const entry of creates) {
      addLifecycleEntry(entry);
    }
    for (const entry of deletes) {
      addLifecycleEntry(entry);
    }
    for (const entry of undeletes) {
      addLifecycleEntry(entry);
    }

    const docIds: string[] = [];
    for (const [docId, lifecycleEntries] of lifecycleEntriesByDocId.entries()) {
      // A document cannot exist before its create entry, even if malformed or
      // partial metadata somehow contains later lifecycle entries.
      if (
        !lifecycleEntries.some(
          (entry) =>
            entry.entryType === "doc_create" && entry.createdAt <= timestamp,
        )
      ) {
        continue;
      }
      const createEntry = lifecycleEntries.find(
        (entry) => entry.entryType === "doc_create",
      );
      if (
        createEntry &&
        !(await this.tenant.hasDecryptionKey(createEntry.decryptionKeyId))
      ) {
        continue;
      }
      const terminalEntries = lifecycleEntries.filter(
        (entry) =>
          (entry.entryType === "doc_delete" ||
            entry.entryType === "doc_undelete") &&
          entry.createdAt <= timestamp,
      );
      if (terminalEntries.length === 0) {
        // Fast path (the vast majority of documents): no delete/undelete ever
        // happened up to `timestamp`, so the document is alive and we never
        // need its change metadata.
        docIds.push(docId);
        continue;
      }
      // Causal path: the doc has terminal lifecycle entries, so alive/deleted
      // must be derived exactly like getDocumentAtTimestamp derives it —
      // grounded slice, dependency-based heads, causal supersession — instead
      // of a purely chronological "latest terminal wins". A same-instant
      // delete→undelete pair or cross-replica clock skew would otherwise be
      // decided by id tie-break, which can disagree with causality and with
      // getDocumentAtTimestamp for the same instant. The extra per-doc
      // metadata scan is bounded by the number of ever-deleted documents.
      const allEntryMetadata = await this.scanAllMetadata(this.store, {
        docId,
      });
      const relevantEntries = pruneToGroundedEntries(
        allEntryMetadata.filter(
          (entry) =>
            entry.createdAt <= timestamp &&
            (this.isDocumentReplayEntry(entry) ||
              entry.entryType === "doc_snapshot"),
        ),
      );
      if (!this.computeIsDeletedFromMetadata(relevantEntries)) {
        docIds.push(docId);
      }
    }

    return docIds;
  }

  async deleteDocument(
    docId: string,
    options: DeleteOptions = {},
  ): Promise<void> {
    return this.deleteDocInternal(
      docId,
      options.signingKeyPair,
      options.signingKeyPassword,
      options.bypassAccessControlPrecheck,
      options.attribution,
    );
  }

  /**
   * The signed and decrypted Automerge changes of a document, without loading
   * it: every `doc_create`, `doc_change`, `doc_delete` and `doc_undelete` entry
   * whose signature verifies, decrypted, in store order. Snapshots are left
   * out, so nothing here has to be trusted beyond the signed entries.
   *
   * For documents this process refuses to load (`DocumentTooLargeError`):
   * hand the changes to an Automerge instance that may fail on its own, such
   * as one in a worker, to read the document there.
   *
   * Not available while the tenant enforces access control, where each change
   * is judged against the document state it produces. Returns `null` for an
   * unknown document.
   */
  async getDocumentPayloads(docId: string): Promise<MindooDocumentPayloads | null> {
    const allEntryMetadata = await this.scanAllMetadata(this.store, { docId });
    if (allEntryMetadata.length === 0) return null;
    await this.ingestSealedKeyFromEntries(allEntryMetadata);
    if (await this.isAclEnforced()) {
      throw new Error(
        `Document ${docId} cannot be read without loading it while access control is enforced`,
      );
    }
    const replay = allEntryMetadata
      .filter((meta) => this.isDocumentReplayEntry(meta))
      .sort((a, b) =>
        (a.receivedAt ?? a.createdAt) === (b.receivedAt ?? b.createdAt)
          ? a.id.localeCompare(b.id)
          : (a.receivedAt ?? a.createdAt) - (b.receivedAt ?? b.createdAt),
      );
    const fetched = await this.fetchEntries(replay.map((meta) => meta.id));
    const byId = new Map(fetched.map((entry) => [entry.id, entry]));
    const changes: Uint8Array[] = [];
    let decryptionKeyId: string | null = null;
    for (const meta of replay) {
      const entry = byId.get(meta.id);
      if (!entry) continue;
      if (await this.shouldSkipLoadedEntryForBuiltin(entry)) continue;
      if (!(await this.verifyEntrySignatureForDb(entry, entry.encryptedData))) {
        this.logger.warn(`Invalid signature for entry ${entry.id}, skipping`);
        continue;
      }
      changes.push(await this.tenant.decryptPayload(entry.encryptedData, entry.decryptionKeyId));
      if (meta.entryType === "doc_create" || decryptionKeyId === null) {
        decryptionKeyId = entry.decryptionKeyId;
      }
    }
    if (changes.length === 0) return null;
    return {
      docId,
      changes,
      decryptionKeyId: decryptionKeyId ?? replay[0].decryptionKeyId,
      heads: this.replayHeads(replay),
      estimate: estimateDocumentLoad(null, changes),
    };
  }

  /**
   * Deletes a document this process cannot load, from a lifecycle change built
   * elsewhere (see {@link getDocumentPayloads}): an Automerge change on top of
   * the document's current heads that touches nothing but `_lastModified` and
   * `_attachments` at the root, as `deleteDocument()` would write it. The
   * change is checked for exactly that before it is signed, encrypted and
   * stored as a `doc_delete` entry; the body stays in the history, as with
   * every delete.
   *
   * `documentUsernameHash` is the document's `username_hash` field, if any
   * (the built-in user databases decide who may delete by it).
   */
  async deleteDocumentWithChange(
    docId: string,
    lifecycleChange: Uint8Array,
    options: { documentUsernameHash?: string | null; attribution?: ChangeAttributionInput } = {},
  ): Promise<void> {
    this.assertWritable("deleteDocumentWithChange");
    const allEntryMetadata = await this.scanAllMetadata(this.store, { docId });
    const replay = allEntryMetadata.filter((meta) => this.isDocumentReplayEntry(meta));
    if (replay.length === 0) throw new DocumentNotFoundError(docId);
    if (await this.isAclEnforced()) {
      throw new Error(`Document ${docId} cannot be deleted without loading it while access control is enforced`);
    }
    const latest = [...replay].sort((a, b) => a.createdAt - b.createdAt).at(-1)!;
    if (latest.entryType === "doc_delete") return; // already deleted

    const decoded = Automerge.decodeChange(lifecycleChange);
    const heads = this.replayHeads(replay);
    const deps = [...(decoded.deps ?? [])].sort();
    if (deps.length !== heads.length || deps.some((dep, index) => dep !== [...heads].sort()[index])) {
      throw new Error(`The delete change for ${docId} does not build on the document's current heads`);
    }
    const allowedKeys = new Set(["_lastModified", "_attachments"]);
    for (const op of decoded.ops ?? []) {
      if (op.obj !== "_root" || typeof op.key !== "string" || !allowedKeys.has(op.key)) {
        throw new Error(`The delete change for ${docId} touches more than _lastModified and _attachments`);
      }
    }

    await this.assertLifecycleMutationAllowed(
      "doc_delete",
      undefined,
      undefined,
      options.documentUsernameHash ?? null,
      docId,
    );
    const createMeta = replay.find((meta) => meta.entryType === "doc_create") ?? replay[0];
    const decryptionKeyId = createMeta.decryptionKeyId;
    const now = semanticNow();
    const automergeHash = decoded.hash;
    const encryptedPayload = await this.tenant.encryptPayload(lifecycleChange, decryptionKeyId);
    const contentHash = await computeContentHash(encryptedPayload, this.getSubtle());
    const entryId = await generateDocEntryId(docId, automergeHash, decoded.deps ?? [], this.getSubtle());
    const dependencyIds = await this.ensureAutomergeDepsResolved(docId, decoded.deps ?? []);
    const currentUser = await this.tenant.getCurrentUserId();
    const signature = await this.tenant.signPayload(encryptedPayload);
    const entryMetadata: StoreEntryMetadata = {
      entryType: "doc_delete",
      id: entryId,
      contentHash,
      docId,
      dependencyIds,
      createdAt: now,
      createdByPublicKey: currentUser.userSigningPublicKey,
      decryptionKeyId,
      signature,
      originalSize: lifecycleChange.length,
      encryptedSize: encryptedPayload.length,
      entryVersion: CURRENT_STORE_ENTRY_VERSION,
    };
    entryMetadata.metadataSignature = await this.computeEntryMetadataSignature(entryMetadata);
    await this.putLocalEntries([{ ...entryMetadata, encryptedData: encryptedPayload }]);
    this.registerAutomergeHashMapping(docId, automergeHash, entryId);
    this.docCache.delete(docId);
    this.dirtyDocIds.delete(docId);
    const awaitingWitness = isProvisional(entryMetadata);
    this.updateIndex(
      docId,
      now,
      true,
      decryptionKeyId,
      "visible",
      awaitingWitness,
      isVersioned(entryMetadata) && !awaitingWitness,
      true,
    );
    this.cacheMetaDirty = true;
    this.cacheManager?.markDirty();
    this.logger.info(`Document ${docId} deleted from a prepared change`);
  }

  /** Automerge hashes of the replay entries nothing else depends on: the document's heads. */
  private replayHeads(replay: StoreEntryMetadata[]): string[] {
    const dependedOn = new Set(replay.flatMap((meta) => meta.dependencyIds));
    const heads: string[] = [];
    for (const meta of replay) {
      if (dependedOn.has(meta.id)) continue;
      const parsed = parseDocEntryId(meta.id);
      if (parsed) heads.push(parsed.automergeHash);
    }
    return heads;
  }

  /**
   * Bulk-delete documents in a single append-only store write.
   *
   * Semantically equivalent to calling {@link deleteDocument} once per id, but
   * all `doc_delete` lifecycle entries are written through ONE `putEntries()`
   * call (a single readwrite transaction on IndexedDB-backed stores), and the
   * deleted documents are dropped from the L1 cache instead of being
   * dirty-tracked (the entries are already durable, so no L2 flush is needed).
   *
   * Documents that are missing or already deleted are skipped (idempotent
   * bulk semantics: a re-run of a destructive import must not fail because a
   * previous run already removed some documents). Any other failure, including
   * a denied ACL precheck, rejects the whole call before anything is written.
   */
  async deleteDocuments(
    docIds: string[],
    options: DeleteOptions = {},
  ): Promise<void> {
    this.assertWritable("deleteDocuments");
    if (docIds.length === 0) {
      return;
    }
    const changeMessage = encodeChangeAttribution(options.attribution);
    // One gate call per document id: inside `userdirectory` the applicable rule
    // depends on the id (personal documents are owned by their creator), so a
    // single batch-wide check would deny an owner deleting their own data.
    if (
      hasBuiltinWriteInvariant(this.effectiveBuiltinDbId()) ||
      this._isAdminOnlyDb
    ) {
      for (const docId of docIds) {
        await this.assertLifecycleMutationAllowed(
          "doc_delete",
          options.signingKeyPair,
          options.signingKeyPassword,
          undefined,
          docId,
        );
      }
    } else {
      await this.assertLifecycleMutationAllowed(
        "doc_delete",
        options.signingKeyPair,
        options.signingKeyPassword,
      );
    }
    this.logger.info(`Bulk-deleting ${docIds.length} documents`);

    // Unlike creation, a delete must first materialize the CURRENT document
    // (the doc_delete entry is an Automerge change on its heads), which costs
    // an IndexedDB metadata scan plus per-entry decrypt + signature verify.
    // Those are independent per document and dominated by IndexedDB/WebCrypto
    // latency (both run off the JS thread), so prepare with bounded
    // concurrency instead of strictly sequentially. Results keep input order;
    // any failure rejects the whole batch before anything is written
    // (fail-fast, same as the sequential version).
    const preparedByIndex: Array<Awaited<
      ReturnType<BaseMindooDB["prepareLifecycleEntry"]>
    > | null> = new Array(docIds.length).fill(null);
    const concurrency = Math.min(8, docIds.length);
    let nextIndex = 0;
    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (true) {
          const index = nextIndex++;
          if (index >= docIds.length) {
            return;
          }
          const docId = docIds[index];
          const internalDoc = await this.loadDocumentInternal(docId);
          if (!internalDoc || internalDoc.isDeleted) {
            this.logger.debug(
              `Skipping bulk delete for ${docId} — not found or already deleted`,
            );
            continue;
          }
          // Prepared on a copy: the cached document may be evicted, and then
          // saved to the L2 cache, before the batch is written. Sharing its
          // Automerge state would save the delete change of a document that
          // is still marked alive, or of a batch that is never written.
          preparedByIndex[index] = await this.prepareLifecycleEntry(
            { ...internalDoc, doc: Automerge.clone(internalDoc.doc) },
            "doc_delete",
            options.signingKeyPair,
            options.signingKeyPassword,
            options.bypassAccessControlPrecheck,
            changeMessage,
          );
        }
      }),
    );
    const prepared = preparedByIndex.filter(
      (p): p is NonNullable<(typeof preparedByIndex)[number]> => p !== null,
    );

    if (prepared.length === 0) {
      return;
    }

    await this.putLocalEntries(prepared.map((p) => p.fullEntry));
    for (const p of prepared) {
      await this.applyLifecycleEntryLocally(p, { markDirty: false });
    }
    // One metadata-checkpoint invalidation for the whole batch.
    this.cacheMetaDirty = true;
    this.cacheManager?.markDirty();
    this.logger.info(
      `Bulk-deleted ${prepared.length} documents (${docIds.length - prepared.length} skipped)`,
    );
  }

  async deleteDocumentWithSigningKey(
    docId: string,
    signingKeyPair: SigningKeyPair,
    signingKeyPassword: string,
  ): Promise<void> {
    return this.deleteDocument(docId, { signingKeyPair, signingKeyPassword });
  }

  async undeleteDocument(
    docId: string,
    options: UndeleteOptions = {},
  ): Promise<void> {
    return this.undeleteDocInternal(
      docId,
      options.signingKeyPair,
      options.signingKeyPassword,
      options.bypassAccessControlPrecheck,
      options.attribution,
    );
  }

  private async assertLifecycleMutationAllowed(
    op: "doc_delete" | "doc_undelete",
    signingKeyPair?: SigningKeyPair,
    signingKeyPassword?: string,
    documentUsernameHash?: string | null,
    docId?: string,
  ): Promise<void> {
    this.assertWritable("document lifecycle mutation");
    const useCustomSigningKey =
      signingKeyPair !== undefined && signingKeyPassword !== undefined;
    if ((signingKeyPair !== undefined) !== (signingKeyPassword !== undefined)) {
      throw new Error(
        "Lifecycle mutation requires both signingKeyPair and signingKeyPassword",
      );
    }
    const signerPublicKey = await this.resolveSignerPublicKey(
      useCustomSigningKey ? signingKeyPair : undefined,
    );
    await this.assertBuiltinWriteAllowed(
      op,
      signerPublicKey,
      documentUsernameHash,
      docId,
    );
  }

  /**
   * Write a delete or undelete lifecycle entry for an existing document.
   *
   * The document body is preserved; this method only writes a small Automerge
   * change that advances `_lastModified`, wraps it in the requested lifecycle
   * StoreEntry type, signs/encrypts it, and updates local caches/indexes.
   */
  private async writeLifecycleEntry(
    internalDoc: InternalDoc,
    entryType: "doc_delete" | "doc_undelete",
    signingKeyPair?: SigningKeyPair,
    signingKeyPassword?: string,
    bypassPrecheck?: boolean,
    attribution?: ChangeAttributionInput,
  ): Promise<void> {
    const prepared = await this.prepareLifecycleEntry(
      internalDoc,
      entryType,
      signingKeyPair,
      signingKeyPassword,
      bypassPrecheck,
      encodeChangeAttribution(attribution),
    );
    await this.putLocalEntries([prepared.fullEntry]);
    await this.applyLifecycleEntryLocally(prepared, { markDirty: true });
  }

  /**
   * Build (but do not persist) a delete/undelete lifecycle entry for an
   * existing document, including the ACL precheck. Callers persist the
   * returned `fullEntry` (single or batched `putEntries`) and then call
   * {@link applyLifecycleEntryLocally} to update caches and indexes.
   */
  private async prepareLifecycleEntry(
    internalDoc: InternalDoc,
    entryType: "doc_delete" | "doc_undelete",
    signingKeyPair?: SigningKeyPair,
    signingKeyPassword?: string,
    bypassPrecheck?: boolean,
    changeMessage?: string,
  ): Promise<{
    internalDoc: InternalDoc;
    entryType: "doc_delete" | "doc_undelete";
    newDoc: AutomergeTypes.Doc<MindooDocPayload>;
    automergeHash: string;
    entryId: string;
    entryMetadata: StoreEntryMetadata;
    fullEntry: StoreEntry;
    now: number;
  }> {
    // Delete and undelete are encoded as normal Automerge changes so the DAG
    // keeps causal ancestry, while the StoreEntry type carries lifecycle intent.
    const useCustomSigningKey =
      signingKeyPair !== undefined && signingKeyPassword !== undefined;
    const now = semanticNow();
    const docId = internalDoc.id;

    // Lifecycle changes are intentionally non-destructive: they only bump
    // `_lastModified` and repair missing legacy attachment arrays. The document
    // body remains available for history and future undeletion.
    //
    // Same-millisecond hazard: the change writes ONLY `_lastModified`, and
    // Automerge dedupes a same-value assignment into an EMPTY change (heads
    // unchanged, getLastLocalChange returns the PREVIOUS change). A delete in
    // the same millisecond as the last change would then reuse the previous
    // change's hash, collide with its entry id, and the doc_delete would
    // silently never be persisted — the document resurrects on sync/reload.
    // If the mutation dedupes to nothing, fall back to an explicit
    // `emptyChange`, which always advances the heads with a fresh hash while
    // keeping causal ancestry intact.
    const headsBefore = Automerge.getHeads(internalDoc.doc);
    let newDoc = this.runChangeWithOutdatedDocRecovery(internalDoc, (doc) =>
      Automerge.change(
        doc,
        { time: now, message: changeMessage },
        (mutableDoc: MindooDocPayload) => {
          if (!Array.isArray(mutableDoc._attachments)) {
            mutableDoc._attachments = [];
          }
          mutableDoc._lastModified = now;
        },
      ),
    );
    if (
      Automerge.getHeads(newDoc).every((head) => headsBefore.includes(head))
    ) {
      newDoc = Automerge.emptyChange(newDoc, {
        time: now,
        message: changeMessage,
      }) as AutomergeTypes.Doc<MindooDocPayload>;
    }

    const changeBytes = Automerge.getLastLocalChange(newDoc);
    if (!changeBytes) {
      throw new Error("Failed to get change bytes from Automerge document");
    }

    const decodedChange = Automerge.decodeChange(changeBytes);
    const automergeHash = decodedChange.hash;
    const automergeDepHashes = decodedChange.deps || [];
    const encryptedPayload = await this.tenant.encryptPayload(
      changeBytes,
      internalDoc.decryptionKeyId,
    );
    const contentHash = await computeContentHash(
      encryptedPayload,
      this.getSubtle(),
    );
    const entryId = await generateDocEntryId(
      docId,
      automergeHash,
      automergeDepHashes,
      this.getSubtle(),
    );
    // Convert Automerge dependency hashes back into store entry IDs so metadata
    // consumers can traverse the lifecycle DAG without decrypting payloads.
    const dependencyIds = await this.ensureAutomergeDepsResolved(
      docId,
      automergeDepHashes,
    );

    let signature: Uint8Array;
    let createdByPublicKey: string;
    if (useCustomSigningKey) {
      signature = await this.tenant.signPayloadWithKey(
        encryptedPayload,
        signingKeyPair!,
        signingKeyPassword!,
      );
      createdByPublicKey = signingKeyPair!.publicKey;
    } else {
      const currentUser = await this.tenant.getCurrentUserId();
      signature = await this.tenant.signPayload(encryptedPayload);
      createdByPublicKey = currentUser.userSigningPublicKey;
    }

    // Attachment snapshot for lifecycle entries: a delete marks the document
    // inactive, so its attachments are no longer referenced (empty set -> their
    // chunks become reclaim candidates); an undelete restores the current set.
    const lifecycleAttachmentRefs =
      entryType === "doc_delete" ? [] : this.collectAttachmentRefs(newDoc);

    // The encrypted Automerge change is the payload; the metadata classifies it
    // as a delete or undelete lifecycle entry for fast history/view queries.
    const entryMetadata: StoreEntryMetadata = {
      entryType,
      id: entryId,
      contentHash,
      docId,
      dependencyIds,
      createdAt: now,
      createdByPublicKey,
      decryptionKeyId: internalDoc.decryptionKeyId,
      signature,
      originalSize: changeBytes.length,
      encryptedSize: encryptedPayload.length,
      attachmentRefs:
        lifecycleAttachmentRefs.length > 0
          ? lifecycleAttachmentRefs
          : undefined,
      entryVersion: CURRENT_STORE_ENTRY_VERSION,
    };
    // Bind the metadata with the author signature (audit finding #5).
    entryMetadata.metadataSignature = await this.computeEntryMetadataSignature(
      entryMetadata,
      useCustomSigningKey ? { signingKeyPair, signingKeyPassword } : undefined,
    );
    const fullEntry: StoreEntry = {
      ...entryMetadata,
      encryptedData: encryptedPayload,
    };

    // Client-side write-policy precheck (docs/accesscontrol.md §9). For deletes
    // the rules default to the "before" state; both states are supplied so either
    // `when` resolves. Throws AccessDeniedError if denied.
    {
      const beforeState = this.docAtHeads(
        internalDoc,
        newDoc,
        automergeDepHashes as AutomergeTypes.Heads,
      );
      await this.assertWriteAllowed({
        op: entryType,
        signerKey: createdByPublicKey,
        isAuthor: await this.resolveIsAuthor(
          docId,
          createdByPublicKey,
          Number.MAX_SAFE_INTEGER,
        ),
        bypass: bypassPrecheck,
        getBeforeDoc: () =>
          this.convertAutomergeToJS(beforeState) as unknown as Record<
            string,
            unknown
          >,
        getAfterDoc: () =>
          this.convertAutomergeToJS(newDoc) as unknown as Record<
            string,
            unknown
          >,
      });
    }

    return {
      internalDoc,
      entryType,
      newDoc,
      automergeHash,
      entryId,
      entryMetadata,
      fullEntry,
      now,
    };
  }

  /**
   * Apply a persisted lifecycle entry (see {@link prepareLifecycleEntry}) to
   * the in-memory document, cache, and changefeed index. Must be called after
   * the entry was written to the store.
   *
   * With `markDirty: false` (bulk path) the document is dropped from the L1
   * cache instead of being dirty-tracked: the lifecycle entry is already
   * durable in the append-only store, so skipping the L2 flush avoids the
   * per-document flush-before-evict write storm during large batches.
   */
  private async applyLifecycleEntryLocally(
    prepared: {
      internalDoc: InternalDoc;
      entryType: "doc_delete" | "doc_undelete";
      newDoc: AutomergeTypes.Doc<MindooDocPayload>;
      automergeHash: string;
      entryId: string;
      entryMetadata: StoreEntryMetadata;
      now: number;
    },
    options: { markDirty: boolean },
  ): Promise<void> {
    const {
      internalDoc,
      entryType,
      newDoc,
      automergeHash,
      entryId,
      entryMetadata,
      now,
    } = prepared;
    const docId = internalDoc.id;
    this.registerAutomergeHashMapping(docId, automergeHash, entryId);

    // Keep the loaded document, cache, index, and sync dirty tracking in step
    // with the append-only store entry we just wrote.
    internalDoc.doc = newDoc;
    internalDoc.isDeleted = entryType === "doc_delete";
    internalDoc.lastModified = now;
    // The delete/undelete entry just written is versioned and un-witnessed, so
    // the document is awaiting witness until pushed + stamped with a receipt.
    internalDoc.awaitingWitness =
      isProvisional(entryMetadata) || (internalDoc.awaitingWitness ?? false);
    // The doc is now witness-era (we just wrote a versioned entry), so it is
    // witnessed iff it is no longer awaiting a receipt.
    internalDoc.witnessed =
      isVersioned(entryMetadata) && !internalDoc.awaitingWitness;
    // Force the changeSeq bump: a lifecycle entry was just written, so the
    // changefeed must re-emit the doc even if all tracked index fields happen
    // to match the previous state in the same millisecond.
    if (options.markDirty) {
      await this.storeCachedDocument(internalDoc);
      this.updateIndex(
        docId,
        internalDoc.lastModified,
        internalDoc.isDeleted,
        internalDoc.decryptionKeyId,
        "visible",
        internalDoc.awaitingWitness,
        internalDoc.witnessed,
        true,
      );
      this.markDocDirty(docId);
    } else {
      this.docCache.delete(docId);
      this.dirtyDocIds.delete(docId);
      this.updateIndex(
        docId,
        internalDoc.lastModified,
        internalDoc.isDeleted,
        internalDoc.decryptionKeyId,
        "visible",
        internalDoc.awaitingWitness,
        internalDoc.witnessed,
        true,
      );
    }
  }

  /**
   * Internal method to delete a document.
   * Handles both regular deletion (signed by current user) and
   * deletion with a custom signing key (e.g., for directory operations).
   */
  private async deleteDocInternal(
    docId: string,
    signingKeyPair?: SigningKeyPair,
    signingKeyPassword?: string,
    bypassPrecheck?: boolean,
    attribution?: ChangeAttributionInput,
  ): Promise<void> {
    encodeChangeAttribution(attribution);
    const useCustomSigningKey =
      signingKeyPair !== undefined && signingKeyPassword !== undefined;
    this.logger.debug(
      `Deleting document ${docId}${useCustomSigningKey ? " using custom signing key" : ""}`,
    );
    await this.assertLifecycleMutationAllowed(
      "doc_delete",
      signingKeyPair,
      signingKeyPassword,
      undefined,
      docId,
    );

    // Get current document
    const internalDoc = await this.loadDocumentInternal(docId);
    if (!internalDoc || internalDoc.isDeleted) {
      throw new Error(`Document ${docId} not found or already deleted`);
    }
    await this.writeLifecycleEntry(
      internalDoc,
      "doc_delete",
      signingKeyPair,
      signingKeyPassword,
      bypassPrecheck,
      attribution,
    );
    this.logger.info(`Document ${docId} deleted successfully`);
  }

  private async undeleteDocInternal(
    docId: string,
    signingKeyPair?: SigningKeyPair,
    signingKeyPassword?: string,
    bypassPrecheck?: boolean,
    attribution?: ChangeAttributionInput,
  ): Promise<void> {
    encodeChangeAttribution(attribution);
    const useCustomSigningKey =
      signingKeyPair !== undefined && signingKeyPassword !== undefined;
    this.logger.debug(
      `Undeleting document ${docId}${useCustomSigningKey ? " using custom signing key" : ""}`,
    );
    const internalDoc = await this.loadDocumentInternal(docId);
    if (!internalDoc) {
      throw new DocumentNotFoundError(docId);
    }
    await this.assertLifecycleMutationAllowed(
      "doc_undelete",
      signingKeyPair,
      signingKeyPassword,
      this.usernameHashFromInternalDoc(internalDoc),
      docId,
    );
    if (!internalDoc.isDeleted) {
      this.logger.debug(
        `Document ${docId} is already alive; undelete is a no-op`,
      );
      return;
    }

    await this.writeLifecycleEntry(
      internalDoc,
      "doc_undelete",
      signingKeyPair,
      signingKeyPassword,
      bypassPrecheck,
      attribution,
    );
    this.logger.info(`Document ${docId} undeleted successfully`);
  }

  async changeDoc(
    doc: MindooDoc,
    changeFunc: (doc: MindooDoc) => void | Promise<void>,
    options: ChangeOptions = {},
  ): Promise<void> {
    return this.changeDocInternal(
      doc,
      changeFunc,
      options.signingKeyPair,
      options.signingKeyPassword,
      options.bypassAccessControlPrecheck,
      undefined,
      undefined,
      options.attribution,
    );
  }

  async changeDocWithSigningKey(
    doc: MindooDoc,
    changeFunc: (doc: MindooDoc) => void | Promise<void>,
    signingKeyPair: SigningKeyPair,
    signingKeyPassword: string,
  ): Promise<void> {
    return this.changeDoc(doc, changeFunc, {
      signingKeyPair,
      signingKeyPassword,
    });
  }

  async applyTextPatch(
    doc: MindooDoc,
    patch: MindooTextPatch,
    options: PatchOptions = {},
  ): Promise<MindooTextPatchResult> {
    this.assertWritable("applyTextPatch");
    const changeMessage = encodeChangeAttribution(options.attribution);
    const docId = doc.getId();
    this.logger.debug(
      `===== applyTextPatch called for document ${docId} =====`,
    );

    let internalDoc = this.getCachedDocument(docId);
    if (!internalDoc) {
      const loadedDoc = await this.loadDocumentInternal(docId);
      if (!loadedDoc) {
        throw new DocumentNotFoundError(docId);
      }
      internalDoc = loadedDoc;
    }

    if (internalDoc.isDeleted) {
      throw new DocumentDeletedError(docId);
    }

    this.validateTextPatch(patch);
    const now = semanticNow();
    const headsBeforeChange = Automerge.getHeads(internalDoc.doc);
    const baseHeads = patch.baseHeads;
    const applyEdits = (automergeDoc: MindooDocPayload) => {
      this.ensureTextPath(automergeDoc, patch.path);
      for (const edit of patch.edits) {
        Automerge.splice(
          automergeDoc as AutomergeTypes.Doc<MindooDocPayload>,
          patch.path as AutomergeTypes.Prop[],
          edit.index,
          edit.deleteCount,
          edit.insert ?? "",
        );
      }
      automergeDoc._lastModified = now;
    };

    let newDoc: AutomergeTypes.Doc<MindooDocPayload>;
    try {
      newDoc = this.runChangeWithOutdatedDocRecovery(internalDoc, (doc) => {
        if (baseHeads && baseHeads.length > 0) {
          const result = Automerge.changeAt(
            doc,
            baseHeads as AutomergeTypes.Heads,
            { message: changeMessage },
            applyEdits,
          );
          return result.newDoc as AutomergeTypes.Doc<MindooDocPayload>;
        }
        return Automerge.change(doc, { message: changeMessage }, applyEdits);
      });
      if (this.isDebugEnabled())
        this.logger.debug(
          `Successfully applied text patch, new document heads: ${JSON.stringify(Automerge.getHeads(newDoc))}`,
        );
    } catch (error) {
      this.logger.error(
        `Error applying text patch for document ${docId}:`,
        error,
      );
      throw error;
    }

    await this.persistDocumentChange({
      internalDoc,
      newDoc,
      now,
      headsBeforeChange,
      useCustomKey: false,
      successMessage: "text patched",
    });

    const wrapped = this.wrapDocument(internalDoc);
    return {
      doc: wrapped,
      heads: wrapped.getHeads(),
      data: wrapped.getData(),
    };
  }

  async applyRichTextPatch(
    doc: MindooDoc,
    patch: MindooRichTextPatch,
    options: PatchOptions = {},
  ): Promise<MindooRichTextPatchResult> {
    this.assertWritable("applyRichTextPatch");
    const changeMessage = encodeChangeAttribution(options.attribution);
    const docId = doc.getId();
    this.logger.debug(
      `===== applyRichTextPatch called for document ${docId} =====`,
    );

    let internalDoc = this.getCachedDocument(docId);
    if (!internalDoc) {
      const loadedDoc = await this.loadDocumentInternal(docId);
      if (!loadedDoc) {
        throw new DocumentNotFoundError(docId);
      }
      internalDoc = loadedDoc;
    }

    if (internalDoc.isDeleted) {
      throw new DocumentDeletedError(docId);
    }

    this.validateRichTextPatch(patch);
    const now = semanticNow();
    const headsBeforeChange = Automerge.getHeads(internalDoc.doc);
    const spansSequence =
      patch.spansSequence ?? (patch.spans ? [patch.spans] : []);
    const applySpans = (automergeDoc: MindooDocPayload) => {
      this.ensureRichTextPath(automergeDoc, patch.path);
      for (const spans of spansSequence) {
        const revivedSpans = this.reviveRichTextSpans(spans);
        try {
          (Automerge as any).updateSpans(
            automergeDoc as AutomergeTypes.Doc<MindooDocPayload>,
            patch.path as AutomergeTypes.Prop[],
            revivedSpans,
            patch.updateSpansConfig,
          );
        } catch (error) {
          if (!this.isRichTextUpdateSpansBoundsError(error)) {
            throw error;
          }
          this.logger.warn(
            `updateSpans failed for document ${docId} at '${patch.path.map(String).join(".")}', resetting rich-text field and applying snapshot from scratch`,
            error,
          );
          this.setJsonValueAtPath(automergeDoc, patch.path, "");
          (Automerge as any).updateSpans(
            automergeDoc as AutomergeTypes.Doc<MindooDocPayload>,
            patch.path as AutomergeTypes.Prop[],
            revivedSpans,
            patch.updateSpansConfig,
          );
        }
      }
      automergeDoc._lastModified = now;
    };

    let newDoc: AutomergeTypes.Doc<MindooDocPayload>;
    try {
      newDoc = this.runChangeWithOutdatedDocRecovery(internalDoc, (doc) => {
        if (patch.baseHeads && patch.baseHeads.length > 0) {
          return this.changeOnForkAt(
            doc,
            patch.baseHeads as AutomergeTypes.Heads,
            applySpans,
            changeMessage,
          );
        }
        return Automerge.change(doc, { message: changeMessage }, applySpans);
      });
      if (this.isDebugEnabled())
        this.logger.debug(
          `Successfully applied rich-text patch, new document heads: ${JSON.stringify(Automerge.getHeads(newDoc))}`,
        );
    } catch (error) {
      this.logger.error(
        `Error applying rich-text patch for document ${docId}:`,
        error,
      );
      throw error;
    }

    await this.persistDocumentChange({
      internalDoc,
      newDoc,
      now,
      headsBeforeChange,
      useCustomKey: false,
      successMessage: "rich text patched",
    });

    const wrapped = this.wrapDocument(internalDoc);
    return {
      doc: wrapped,
      heads: wrapped.getHeads(),
      data: wrapped.getData(),
    };
  }

  async applyDocumentUpdate(
    doc: MindooDoc,
    update: MindooDocumentUpdate,
    options: PatchOptions = {},
  ): Promise<MindooJsonPatchResult> {
    this.assertWritable("applyDocumentUpdate");
    const internalDoc = await this.applyDocumentUpdateInternal(doc.getId(), update, options);
    const wrapped = this.wrapDocument(internalDoc);
    return {
      doc: wrapped,
      heads: wrapped.getHeads(),
      data: wrapped.getData(),
    };
  }

  async applyDocumentUpdates(
    updates: Array<{ docId: string; update: MindooDocumentUpdate }>,
    options: PatchOptions & Pick<BulkChangeOptions, "batchSize"> = {},
  ): Promise<BulkChangeResult> {
    return this.runBulkChange("applyDocumentUpdates", updates.map((entry) => entry.docId), options.batchSize,
      async (docId, index, batch) => {
        await this.applyDocumentUpdateInternal(docId, updates[index].update, options, batch);
      });
  }

  private async applyDocumentUpdateInternal(
    docId: string,
    update: MindooDocumentUpdate,
    options: PatchOptions,
    batch?: ChangeBatch,
  ): Promise<InternalDoc> {
    const changeMessage = encodeChangeAttribution(options.attribution);
    let internalDoc = batch ? await this.forkForBatch(docId, batch) : this.getCachedDocument(docId);
    if (!internalDoc) {
      const loadedDoc = await this.loadDocumentInternal(docId);
      if (!loadedDoc) {
        throw new DocumentNotFoundError(docId);
      }
      internalDoc = loadedDoc;
    }
    if (internalDoc.isDeleted) {
      throw new DocumentDeletedError(docId);
    }

    const baseHeads = commonUpdateBaseHeads(update);
    if (baseHeads === null) {
      throw new Error(
        "applyDocumentUpdate: the parts of one update must share their baseHeads",
      );
    }
    const hasFields =
      Object.keys(update.set ?? {}).length > 0 || (update.unset?.length ?? 0) > 0;
    if (update.json) this.validateJsonPatch(update.json);
    for (const patch of update.text ?? []) this.validateTextPatch(patch);
    for (const patch of update.richText ?? []) this.validateRichTextPatch(patch);
    for (const patch of update.richTextSteps ?? []) this.validateRichTextStepPatch(patch);
    // top-level fields go through changeDoc elsewhere, which checks sealed access
    if (hasFields && !batch) await this.assertCurrentSealedAccess(internalDoc);

    const now = semanticNow();
    const headsBeforeChange = Automerge.getHeads(internalDoc.doc);
    const applyAll = (automergeDoc: MindooDocPayload) => {
      for (const [key, value] of Object.entries(update.set ?? {})) {
        if (value !== undefined) {
          this.assignValue(automergeDoc, automergeDoc, key, [key], value);
        }
      }
      for (const key of update.unset ?? []) {
        delete (automergeDoc as any)[key];
      }
      if (update.json) this.applyJsonPatchOperations(automergeDoc, update.json);
      for (const patch of update.text ?? []) this.applyTextEditsInChange(automergeDoc, patch);
      for (const patch of update.richText ?? []) this.applyRichTextSpansInChange(automergeDoc, patch, docId);
      for (const patch of update.richTextSteps ?? []) this.applyRichTextStepsInChange(automergeDoc, patch);
      automergeDoc._lastModified = now;
    };

    let newDoc: AutomergeTypes.Doc<MindooDocPayload>;
    try {
      newDoc = this.runChangeWithOutdatedDocRecovery(internalDoc, (current) =>
        baseHeads
          ? this.changeOnForkAt(current, baseHeads as AutomergeTypes.Heads, applyAll, changeMessage)
          : Automerge.change(current, { message: changeMessage }, applyAll),
      );
    } catch (error) {
      this.logger.error(`Error applying document update for document ${docId}:`, error);
      throw error;
    }

    await this.persistDocumentChange({
      internalDoc,
      newDoc,
      now,
      headsBeforeChange,
      useCustomKey: false,
      successMessage: "document updated",
      batch,
    });
    return internalDoc;
  }

  /** The edits of one text patch, inside a change. */
  private applyTextEditsInChange(automergeDoc: MindooDocPayload, patch: MindooTextPatch): void {
    this.ensureTextPath(automergeDoc, patch.path);
    for (const edit of patch.edits) {
      Automerge.splice(
        automergeDoc as AutomergeTypes.Doc<MindooDocPayload>,
        patch.path as AutomergeTypes.Prop[],
        edit.index,
        edit.deleteCount,
        edit.insert ?? "",
      );
    }
  }

  /** One rich-text snapshot (or sequence), inside a change, with the reset-and-retry recovery. */
  private applyRichTextSpansInChange(
    automergeDoc: MindooDocPayload,
    patch: MindooRichTextPatch,
    docId: string,
  ): void {
    this.ensureRichTextPath(automergeDoc, patch.path);
    const spansSequence = patch.spansSequence ?? (patch.spans ? [patch.spans] : []);
    for (const spans of spansSequence) {
      const revivedSpans = this.reviveRichTextSpans(spans);
      try {
        (Automerge as any).updateSpans(
          automergeDoc as AutomergeTypes.Doc<MindooDocPayload>,
          patch.path as AutomergeTypes.Prop[],
          revivedSpans,
          patch.updateSpansConfig,
        );
      } catch (error) {
        if (!this.isRichTextUpdateSpansBoundsError(error)) {
          throw error;
        }
        this.logger.warn(
          `updateSpans failed for document ${docId} at '${patch.path.map(String).join(".")}', resetting rich-text field and applying snapshot from scratch`,
          error,
        );
        this.setJsonValueAtPath(automergeDoc, patch.path, "");
        (Automerge as any).updateSpans(
          automergeDoc as AutomergeTypes.Doc<MindooDocPayload>,
          patch.path as AutomergeTypes.Prop[],
          revivedSpans,
          patch.updateSpansConfig,
        );
      }
    }
  }

  /** Positional rich-text steps (splices and marks), inside a change. */
  private applyRichTextStepsInChange(automergeDoc: MindooDocPayload, patch: MindooRichTextStepPatch): void {
    this.ensureRichTextPath(automergeDoc, patch.path);
    for (const step of patch.steps) {
      Automerge.splice(
        automergeDoc as AutomergeTypes.Doc<MindooDocPayload>,
        patch.path as AutomergeTypes.Prop[],
        step.index,
        step.deleteCount,
        step.insert ?? "",
      );
      for (const markRange of step.marks ?? []) {
        for (const [name, value] of Object.entries(markRange.marks)) {
          (Automerge as any).mark(
            automergeDoc as AutomergeTypes.Doc<MindooDocPayload>,
            patch.path as AutomergeTypes.Prop[],
            { start: markRange.index, end: markRange.index + markRange.length, expand: "none" },
            name,
            this.reviveRichTextValue(value),
          );
        }
      }
    }
  }

  async applyRichTextStepsPatch(
    doc: MindooDoc,
    patch: MindooRichTextStepPatch,
    options: PatchOptions = {},
  ): Promise<MindooRichTextPatchResult> {
    this.assertWritable("applyRichTextStepsPatch");
    const changeMessage = encodeChangeAttribution(options.attribution);
    const docId = doc.getId();
    this.logger.debug(
      `===== applyRichTextStepsPatch called for document ${docId} =====`,
    );

    let internalDoc = this.getCachedDocument(docId);
    if (!internalDoc) {
      const loadedDoc = await this.loadDocumentInternal(docId);
      if (!loadedDoc) {
        throw new DocumentNotFoundError(docId);
      }
      internalDoc = loadedDoc;
    }

    if (internalDoc.isDeleted) {
      throw new DocumentDeletedError(docId);
    }

    this.validateRichTextStepPatch(patch);
    const now = semanticNow();
    const headsBeforeChange = Automerge.getHeads(internalDoc.doc);
    const applySteps = (automergeDoc: MindooDocPayload) => {
      this.ensureRichTextPath(automergeDoc, patch.path);
      const beforeValue = this.readValueAtPath(automergeDoc, patch.path);
      const beforeLength =
        typeof beforeValue === "string" ? beforeValue.length : null;
      this.logger.info("[RichTextSteps] Applying positional steps", {
        docId,
        path: patch.path,
        baseHeads: patch.baseHeads,
        stepCount: patch.steps.length,
        firstStep: patch.steps[0],
        beforeLength,
      });
      for (const step of patch.steps) {
        Automerge.splice(
          automergeDoc as AutomergeTypes.Doc<MindooDocPayload>,
          patch.path as AutomergeTypes.Prop[],
          step.index,
          step.deleteCount,
          step.insert ?? "",
        );
        for (const markRange of step.marks ?? []) {
          for (const [name, value] of Object.entries(markRange.marks)) {
            (Automerge as any).mark(
              automergeDoc as AutomergeTypes.Doc<MindooDocPayload>,
              patch.path as AutomergeTypes.Prop[],
              {
                start: markRange.index,
                end: markRange.index + markRange.length,
                expand: "none",
              },
              name,
              this.reviveRichTextValue(value),
            );
          }
        }
      }
      const afterValue = this.readValueAtPath(automergeDoc, patch.path);
      this.logger.info("[RichTextSteps] Applied positional steps", {
        docId,
        afterLength: typeof afterValue === "string" ? afterValue.length : null,
      });
      automergeDoc._lastModified = now;
    };

    let newDoc: AutomergeTypes.Doc<MindooDocPayload>;
    try {
      newDoc = this.runChangeWithOutdatedDocRecovery(internalDoc, (doc) => {
        if (patch.baseHeads && patch.baseHeads.length > 0) {
          const result = Automerge.changeAt(
            doc,
            patch.baseHeads as AutomergeTypes.Heads,
            { message: changeMessage },
            applySteps,
          );
          return result.newDoc as AutomergeTypes.Doc<MindooDocPayload>;
        }
        return Automerge.change(doc, { message: changeMessage }, applySteps);
      });
      if (this.isDebugEnabled())
        this.logger.debug(
          `Successfully applied rich-text steps, new document heads: ${JSON.stringify(Automerge.getHeads(newDoc))}`,
        );
    } catch (error) {
      this.logger.error(
        `Error applying rich-text steps for document ${docId}:`,
        error,
      );
      throw error;
    }

    await this.persistDocumentChange({
      internalDoc,
      newDoc,
      now,
      headsBeforeChange,
      useCustomKey: false,
      successMessage: "rich text steps patched",
    });

    const wrapped = this.wrapDocument(internalDoc);
    return {
      doc: wrapped,
      heads: wrapped.getHeads(),
      data: wrapped.getData(),
    };
  }

  async getRichTextSnapshot(
    doc: MindooDoc,
    path: Array<string | number>,
  ): Promise<MindooRichTextSnapshot> {
    const docId = doc.getId();
    this.validateJsonPath(path, "Rich-text snapshot");
    let internalDoc = this.wrappedInternalDocs.get(doc) ?? null;
    if (!internalDoc) {
      internalDoc = this.getCachedDocument(docId);
    }
    if (!internalDoc) {
      const loadedDoc = await this.loadDocumentInternal(docId);
      if (!loadedDoc) {
        throw new DocumentNotFoundError(docId);
      }
      internalDoc = loadedDoc;
    }
    if (internalDoc.isDeleted) {
      throw new DocumentDeletedError(docId);
    }
    const spans = (Automerge as any).spans(
      internalDoc.doc as AutomergeTypes.Doc<MindooDocPayload>,
      path as AutomergeTypes.Prop[],
    ) as unknown[];
    return {
      path: [...path],
      heads: Automerge.getHeads(internalDoc.doc),
      spans: this.dehydrateRichTextSpans(spans),
    };
  }

  async getTextCursors(
    doc: MindooDoc,
    path: Array<string | number>,
    positions: MindooTextCursorPosition[],
    options?: MindooTextCursorOptions,
  ): Promise<MindooTextCursorsResult> {
    this.validateJsonPath(path, "Text cursor");
    if (!Array.isArray(positions)) {
      throw new Error("Text cursor positions must be an array");
    }
    const { automergeDoc, heads } = await this.resolveTextCursorTarget(
      doc,
      options,
    );
    if (
      options?.move !== undefined &&
      options.move !== "before" &&
      options.move !== "after"
    ) {
      throw new Error('Text cursor move must be "before" or "after"');
    }
    const source = this.textCursorSource(automergeDoc, heads);
    const text = this.readTextForCursor(source, path);
    const cursors = positions.map((position) => {
      let target: number | "start" | "end";
      if (position === "start" || position === "end") {
        target = position;
      } else if (typeof position === "number" && Number.isFinite(position)) {
        target = this.clampIndex(position, text.length);
      } else {
        throw new Error(
          "Text cursor positions must be numbers, \"start\" or \"end\"",
        );
      }
      return (Automerge as any).getCursor(
        source,
        path as AutomergeTypes.Prop[],
        target,
        options?.move,
      ) as string;
    });
    return {
      path: [...path],
      heads: heads ?? Automerge.getHeads(automergeDoc),
      cursors,
    };
  }

  async resolveTextCursors(
    doc: MindooDoc,
    path: Array<string | number>,
    cursors: string[],
    options?: MindooTextCursorOptions,
  ): Promise<MindooTextCursorPositionsResult> {
    this.validateJsonPath(path, "Text cursor");
    if (
      !Array.isArray(cursors) ||
      cursors.some((cursor) => typeof cursor !== "string" || cursor === "")
    ) {
      throw new Error("Text cursors must be non-empty strings");
    }
    const { automergeDoc, heads } = await this.resolveTextCursorTarget(
      doc,
      options,
    );
    const source = this.textCursorSource(automergeDoc, heads);
    this.readTextForCursor(source, path);
    const positions = cursors.map(
      (cursor) =>
        (Automerge as any).getCursorPosition(
          source,
          path as AutomergeTypes.Prop[],
          cursor,
        ) as number,
    );
    return {
      path: [...path],
      heads: heads ?? Automerge.getHeads(automergeDoc),
      positions,
    };
  }

  private async resolveTextCursorTarget(
    doc: MindooDoc,
    options?: MindooTextCursorOptions,
  ): Promise<{
    automergeDoc: AutomergeTypes.Doc<MindooDocPayload>;
    heads: AutomergeTypes.Heads | undefined;
  }> {
    const docId = doc.getId();
    let internalDoc = this.wrappedInternalDocs.get(doc) ?? null;
    if (!internalDoc) {
      internalDoc = this.getCachedDocument(docId);
    }
    if (!internalDoc) {
      const loadedDoc = await this.loadDocumentInternal(docId);
      if (!loadedDoc) {
        throw new DocumentNotFoundError(docId);
      }
      internalDoc = loadedDoc;
    }
    if (internalDoc.isDeleted) {
      throw new DocumentDeletedError(docId);
    }
    const heads =
      options?.heads && options.heads.length > 0
        ? (options.heads as AutomergeTypes.Heads)
        : undefined;
    return { automergeDoc: internalDoc.doc, heads };
  }

  /** The document itself, or a read-only view of it at `heads`. */
  private textCursorSource(
    automergeDoc: AutomergeTypes.Doc<MindooDocPayload>,
    heads: AutomergeTypes.Heads | undefined,
  ): AutomergeTypes.Doc<MindooDocPayload> {
    return heads ? Automerge.view(automergeDoc, heads) : automergeDoc;
  }

  /** Reads the text a cursor operates on, rejecting non-text fields early. */
  private readTextForCursor(
    source: AutomergeTypes.Doc<MindooDocPayload>,
    path: Array<string | number>,
  ): string {
    const value = this.readValueAtPath(
      source as unknown as MindooDocPayload,
      path,
    );
    if (typeof value !== "string") {
      throw new Error(
        `Text cursors require an Automerge text field at '${path.map(String).join(".")}'`,
      );
    }
    return value;
  }

  async exportAutomergeSnapshot(
    doc: MindooDoc,
  ): Promise<MindooAutomergeSnapshot> {
    const internalDoc = await this.resolveReadableInternalDoc(doc);
    const binary = Automerge.save(internalDoc.doc);
    return {
      binary: new Uint8Array(binary),
      heads: Automerge.getHeads(internalDoc.doc),
    };
  }

  async applyAutomergeChanges(
    doc: MindooDoc,
    patch: MindooAutomergeChangesPatch,
  ): Promise<MindooAutomergePatchResult> {
    this.assertWritable("applyAutomergeChanges");
    const docId = doc.getId();
    this.logger.debug(
      `===== applyAutomergeChanges called for document ${docId} =====`,
    );

    if (!Array.isArray(patch.changes) || patch.changes.length === 0) {
      throw new Error(
        "Automerge changes patch must include at least one change byte sequence",
      );
    }

    let internalDoc = this.getCachedDocument(docId);
    if (!internalDoc) {
      const loadedDoc = await this.loadDocumentInternal(docId);
      if (!loadedDoc) {
        throw new DocumentNotFoundError(docId);
      }
      internalDoc = loadedDoc;
    }

    if (internalDoc.isDeleted) {
      throw new DocumentDeletedError(docId);
    }

    await this.hydrateAutomergeHashMappingsFromStore(docId);

    const now = semanticNow();
    const headsBeforeChange = Automerge.getHeads(internalDoc.doc);
    if (patch.baseHeads?.length) {
      const baseHeadsKey = [...patch.baseHeads].sort().join("|");
      const currentHeadsKey = [...headsBeforeChange].sort().join("|");
      if (baseHeadsKey !== currentHeadsKey) {
        this.logger.debug(
          `Applying Automerge changes for document ${docId} with stale baseHeads; merging into current heads`,
        );
      }
    }

    let newDoc: AutomergeTypes.Doc<MindooDocPayload>;
    try {
      newDoc = this.runChangeWithOutdatedDocRecovery(
        internalDoc,
        (currentDoc) => {
          const [mergedDoc] = Automerge.applyChanges(
            currentDoc,
            patch.changes.map((change) => new Uint8Array(change)),
          );
          return mergedDoc;
        },
      );
      if (this.isDebugEnabled()) {
        this.logger.debug(
          `Successfully applied Automerge changes, new document heads: ${JSON.stringify(Automerge.getHeads(newDoc))}`,
        );
      }
    } catch (error) {
      this.logger.error(
        `Error applying Automerge changes for document ${docId}:`,
        error,
      );
      throw error;
    }

    const incomingChanges = patch.changes.map(
      (change) => new Uint8Array(change),
    );
    // Which changes are stored already: the lookup must be in memory for that.
    await this.ensureHashLookupLoaded(docId);
    const changesToPersist = incomingChanges.filter((changeBytes) => {
      const hash = Automerge.decodeChange(changeBytes).hash;
      return this.getEntryIdForAutomergeHash(docId, hash) === null;
    });

    if (changesToPersist.length === 0) {
      internalDoc.doc = newDoc;
      internalDoc.lastModified = now;
      await this.storeCachedDocument(internalDoc);
      this.markDocDirty(docId);
    } else {
      await this.persistAutomergeDocumentChanges({
        internalDoc,
        newDoc,
        now,
        changeBytesList: changesToPersist,
        useCustomKey: false,
        successMessage: "Automerge changes applied",
      });
    }

    const wrapped = this.wrapDocument(internalDoc);
    const mergedHeads = wrapped.getHeads();
    let changesSince: MindooAutomergePatchResult["changesSince"];
    if (patch.replicaHeads?.length) {
      try {
        const missingChanges = Automerge.getChangesSince(
          newDoc,
          patch.replicaHeads as AutomergeTypes.Heads,
        );
        changesSince = {
          sinceHeads: [...patch.replicaHeads],
          changes: missingChanges.map((change) => new Uint8Array(change)),
        };
      } catch (error) {
        this.logger.debug(
          `Could not compute Automerge changesSince for document ${docId}:`,
          error,
        );
      }
    }

    return {
      doc: wrapped,
      heads: mergedHeads,
      data: wrapped.getData(),
      changesSince,
    };
  }

  private async resolveReadableInternalDoc(
    doc: MindooDoc,
  ): Promise<InternalDoc> {
    const docId = doc.getId();
    let internalDoc = this.wrappedInternalDocs.get(doc) ?? null;
    if (!internalDoc) {
      internalDoc = this.getCachedDocument(docId);
    }
    if (!internalDoc) {
      const loadedDoc = await this.loadDocumentInternal(docId);
      if (!loadedDoc) {
        throw new DocumentNotFoundError(docId);
      }
      internalDoc = loadedDoc;
    }
    if (internalDoc.isDeleted) {
      throw new DocumentDeletedError(docId);
    }
    return internalDoc;
  }

  async applyJsonPatch(
    doc: MindooDoc,
    patch: MindooJsonPatch,
    options: PatchOptions = {},
  ): Promise<MindooJsonPatchResult> {
    this.assertWritable("applyJsonPatch");
    const changeMessage = encodeChangeAttribution(options.attribution);
    const docId = doc.getId();
    this.logger.debug(
      `===== applyJsonPatch called for document ${docId} =====`,
    );

    let internalDoc = this.getCachedDocument(docId);
    if (!internalDoc) {
      const loadedDoc = await this.loadDocumentInternal(docId);
      if (!loadedDoc) {
        throw new DocumentNotFoundError(docId);
      }
      internalDoc = loadedDoc;
    }

    if (internalDoc.isDeleted) {
      throw new DocumentDeletedError(docId);
    }

    this.validateJsonPatch(patch);
    const now = semanticNow();
    const headsBeforeChange = Automerge.getHeads(internalDoc.doc);
    const applyPatch = (automergeDoc: MindooDocPayload) => {
      this.applyJsonPatchOperations(automergeDoc, patch);
      automergeDoc._lastModified = now;
    };

    let newDoc: AutomergeTypes.Doc<MindooDocPayload>;
    try {
      newDoc = this.runChangeWithOutdatedDocRecovery(internalDoc, (doc) => {
        if (patch.baseHeads && patch.baseHeads.length > 0) {
          const result = Automerge.changeAt(
            doc,
            patch.baseHeads as AutomergeTypes.Heads,
            { message: changeMessage },
            applyPatch,
          );
          return result.newDoc as AutomergeTypes.Doc<MindooDocPayload>;
        }
        return Automerge.change(doc, { message: changeMessage }, applyPatch);
      });
      if (this.isDebugEnabled())
        this.logger.debug(
          `Successfully applied JSON patch, new document heads: ${JSON.stringify(Automerge.getHeads(newDoc))}`,
        );
    } catch (error) {
      this.logger.error(
        `Error applying JSON patch for document ${docId}:`,
        error,
      );
      throw error;
    }

    await this.persistDocumentChange({
      internalDoc,
      newDoc,
      now,
      headsBeforeChange,
      useCustomKey: false,
      successMessage: "JSON patched",
    });

    const wrapped = this.wrapDocument(internalDoc);
    return {
      doc: wrapped,
      heads: wrapped.getHeads(),
      data: wrapped.getData(),
    };
  }

  private async changeDocInternal(
    doc: MindooDoc,
    changeFunc: (doc: MindooDoc) => void | Promise<void>,
    signingKeyPair?: SigningKeyPair,
    signingKeyPassword?: string,
    bypassPrecheck?: boolean,
    restoredAttachments: AttachmentReference[] = [],
    internalMutation?: (automergeDoc: MindooDocPayload) => void,
    attribution?: ChangeAttributionInput,
    batch?: ChangeBatch,
  ): Promise<void> {
    this.assertDraftMayWrite(doc.getId());
    this.assertWritable("changeDoc");
    const changeMessage = encodeChangeAttribution(attribution);
    const docId = doc.getId();
    if ((signingKeyPair !== undefined) !== (signingKeyPassword !== undefined)) {
      throw new Error(
        "changeDoc: signingKeyPair and signingKeyPassword must be provided together",
      );
    }
    const useCustomKey =
      signingKeyPair !== undefined && signingKeyPassword !== undefined;
    this.logger.debug(
      `===== ${useCustomKey ? "changeDocWithSigningKey" : "changeDoc"} called for document ${docId} =====`,
    );

    // Get internal document from cache or load it
    let internalDoc = batch ? await this.forkForBatch(docId, batch) : this.getCachedDocument(docId);
    if (!internalDoc) {
      this.logger.debug(`Document ${docId} not in cache, loading from store`);
      const loadedDoc = await this.loadDocumentInternal(docId);
      if (!loadedDoc) {
        throw new DocumentNotFoundError(docId);
      }
      internalDoc = loadedDoc;
      this.logger.debug(
        `Successfully loaded document ${docId} from store for ${useCustomKey ? "changeDocWithSigningKey" : "changeDoc"}`,
      );
    } else {
      this.logger.debug(`Document ${docId} found in cache`);
    }

    if (internalDoc.isDeleted) {
      throw new DocumentDeletedError(docId);
    }

    if (!batch) await this.assertCurrentSealedAccess(internalDoc);

    // Apply the change function
    const now = semanticNow();
    this.logger.debug(`Applying change function to document ${docId}`);
    if (this.isDebugEnabled())
      this.logger.debug(
        `Document state before change: heads=${JSON.stringify(Automerge.getHeads(internalDoc.doc))}`,
      );

    // For async callbacks, we need to handle document modifications carefully.
    // Automerge.change() requires synchronous modifications, so we'll:
    // 1. Execute the async callback to do any async work (like signing)
    // 2. Apply document modifications synchronously within Automerge.change()
    //
    // We use a two-phase approach: the callback can do async work and collect
    // what needs to be changed, then we apply those changes in Automerge.change()

    // Track pending attachment operations
    const pendingAttachmentAdditions: AttachmentReference[] = [];
    const pendingAttachmentRemovals = new Set<string>();
    // Map of attachmentId -> {lastChunkId, sizeIncrease} for appends
    const pendingAttachmentAppends = new Map<
      string,
      { lastChunkId: string; sizeIncrease: number }
    >();
    // Map of attachmentId -> extraction result for setAttachmentExtractedText
    const pendingAttachmentTextUpdates = new Map<
      string,
      {
        text: string | null;
        status?: AttachmentExtractionStatus;
        engine?: string;
        extractedAt?: number;
      }
    >();

    // Reference to db for closures
    const db = this;

    // Guard flag to prevent operations after callback completes
    // This ensures changes can only be made during the callback execution
    let isCallbackActive = true;

    const throwIfCallbackInactive = (methodName: string) => {
      if (!isCallbackActive) {
        throw new Error(
          `${methodName}() cannot be called after changeDoc() callback has completed. Document changes can only be made within the callback.`,
        );
      }
    };

    // getData() edits a lazily built shadow copy and logs every edit, at any
    // depth, for replay inside Automerge.change() below.
    const draft = new ChangeDocDraft(internalDoc.doc as object, {
      scalarKind: (value) => db.automergeScalarKind(value),
      readScalar: (value) => db.readAutomergeScalar(value),
      makeCounter: (value) => new Automerge.Counter(value),
      isRichTextInBase: (path) => db.isRichTextAt(internalDoc.doc, path),
      assertActive: throwIfCallbackInactive,
    });

    // Create a document wrapper that collects changes
    const collectingDoc: MindooDoc = {
      getDatabase: () => this,
      getId: () => docId,
      getCreatedAt: () => internalDoc.createdAt,
      getLastModified: () => internalDoc.lastModified,
      getDecryptionKeyId: () => internalDoc.decryptionKeyId,
      isDeleted: () => false,
      isAccessible: () => true,
      isAwaitingWitness: () => internalDoc.awaitingWitness ?? false,
      isWitnessed: () => internalDoc.witnessed ?? false,
      isSealed: () =>
        isSealedKeyId(internalDoc.decryptionKeyId) &&
        groupKeyDocIdOf(internalDoc.decryptionKeyId, internalDoc.id) === undefined,
      getGroupKeyDocId: () => groupKeyDocIdOf(internalDoc.decryptionKeyId, internalDoc.id),
      getRecipients: () =>
        resolveRecipientsFromPayload(
          internalDoc.doc as unknown as MindooDocPayload,
          internalDoc.sealedRecipients,
        ),
      getRecipientEpoch: () => internalDoc.sealedRecipients?.epoch ?? 0,
      isEncryptedFor: (users: string | string[]) =>
        isSealedKeyId(internalDoc.decryptionKeyId) &&
        isPayloadEncryptedFor(
          internalDoc.doc as unknown as MindooDocPayload,
          internalDoc.sealedRecipients,
          Array.isArray(users) ? users : [users],
        ),
      getHeads: () => Automerge.getHeads(internalDoc.doc),
      getData: () => draft.getRoot<MindooDocPayload>(),

      // ========== Attachment Write Methods (work in changeDoc context) ==========

      addAttachment: async (
        fileData: Uint8Array,
        fileName: string,
        mimeType: string,
        keyId?: string,
      ): Promise<AttachmentReference> => {
        throwIfCallbackInactive("addAttachment");
        const decryptionKeyId = keyId || internalDoc.decryptionKeyId;
        const ref = await db.addAttachmentInternal(
          docId,
          fileData,
          fileName,
          mimeType,
          decryptionKeyId,
          now,
        );
        pendingAttachmentAdditions.push(ref);
        return ref;
      },

      addAttachmentStream: async (
        dataStream: AsyncIterable<Uint8Array>,
        fileName: string,
        mimeType: string,
        keyId?: string,
      ): Promise<AttachmentReference> => {
        throwIfCallbackInactive("addAttachmentStream");
        const decryptionKeyId = keyId || internalDoc.decryptionKeyId;
        const ref = await db.addAttachmentStreamInternal(
          docId,
          dataStream,
          fileName,
          mimeType,
          decryptionKeyId,
          now,
        );
        pendingAttachmentAdditions.push(ref);
        return ref;
      },

      removeAttachment: async (attachmentId: string): Promise<void> => {
        throwIfCallbackInactive("removeAttachment");
        // Check if attachment exists (either in current doc or pending additions)
        const payload = internalDoc.doc as unknown as MindooDocPayload;
        const existingAttachments =
          (payload._attachments as AttachmentReference[]) || [];
        const existsInDoc = existingAttachments.some(
          (a) => a.attachmentId === attachmentId,
        );
        const existsInPending = pendingAttachmentAdditions.some(
          (a) => a.attachmentId === attachmentId,
        );

        if (!existsInDoc && !existsInPending) {
          throw new Error(
            `Attachment ${attachmentId} not found in document ${docId}`,
          );
        }

        // If it was added in this same changeDoc call, just remove from pending
        const pendingIndex = pendingAttachmentAdditions.findIndex(
          (a) => a.attachmentId === attachmentId,
        );
        if (pendingIndex >= 0) {
          const [pendingRef] = pendingAttachmentAdditions.splice(
            pendingIndex,
            1,
          );
          await db.cleanupIncompleteAttachmentUpload(
            docId,
            pendingRef.attachmentId,
          );
        } else {
          // Mark for removal from existing attachments
          pendingAttachmentRemovals.add(attachmentId);
        }
      },

      /**
       * Store the result of an external text extraction (e.g. OCR) at the
       * attachment entry in `_attachments`. See the full contract on
       * {@link MindooDoc.setAttachmentExtractedText} in types.ts.
       *
       * Behavior inside this changeDoc draft:
       * - Only records a pending update here; the `_attachments` array is
       *   mutated once in the surrounding Automerge.change block when the
       *   callback completes, alongside pending adds/removals/appends.
       * - The target attachment must exist in the current document or among
       *   attachments added earlier in this same changeDoc call; attachments
       *   already marked for removal in this call don't count.
       * - `text` is capped at ATTACHMENT_EXTRACTED_TEXT_MAX_CHARS before
       *   being persisted. `text: null` clears a previous result including
       *   its status/engine/extractedAt metadata.
       * - Calling this repeatedly for the same attachmentId within one
       *   changeDoc keeps only the last result (map semantics).
       *
       * @param attachmentId ID of an attachment of this document.
       * @param result Extraction outcome; `status` defaults to "done" when
       *   text is provided (applied in the change block).
       * @throws Error if the attachment does not exist (or was removed in
       *   this changeDoc call), or when invoked after the callback finished.
       */
      setAttachmentExtractedText: (
        attachmentId: string,
        result: {
          text: string | null;
          status?: AttachmentExtractionStatus;
          engine?: string;
          extractedAt?: number;
        },
      ): void => {
        throwIfCallbackInactive("setAttachmentExtractedText");
        const payload = internalDoc.doc as unknown as MindooDocPayload;
        const existingAttachments =
          (payload._attachments as AttachmentReference[]) || [];
        const existsInDoc = existingAttachments.some(
          (a) =>
            a.attachmentId === attachmentId &&
            !pendingAttachmentRemovals.has(attachmentId),
        );
        const existsInPending = pendingAttachmentAdditions.some(
          (a) => a.attachmentId === attachmentId,
        );
        if (!existsInDoc && !existsInPending) {
          throw new Error(
            `Attachment ${attachmentId} not found in document ${docId}`,
          );
        }
        const cappedText =
          typeof result.text === "string" &&
          result.text.length > ATTACHMENT_EXTRACTED_TEXT_MAX_CHARS
            ? result.text.slice(0, ATTACHMENT_EXTRACTED_TEXT_MAX_CHARS)
            : result.text;
        pendingAttachmentTextUpdates.set(attachmentId, {
          ...result,
          text: cappedText,
        });
      },

      appendToAttachment: async (
        attachmentId: string,
        data: Uint8Array,
      ): Promise<void> => {
        throwIfCallbackInactive("appendToAttachment");
        // Find the attachment reference
        const payload = internalDoc.doc as unknown as MindooDocPayload;
        const existingAttachments =
          (payload._attachments as AttachmentReference[]) || [];
        let ref = existingAttachments.find(
          (a) => a.attachmentId === attachmentId,
        );

        // Also check pending additions
        if (!ref) {
          ref = pendingAttachmentAdditions.find(
            (a) => a.attachmentId === attachmentId,
          );
        }

        if (!ref) {
          throw new Error(
            `Attachment ${attachmentId} not found in document ${docId}`,
          );
        }

        // Determine the previous lastChunkId (might have been updated by previous append in this changeDoc)
        let prevLastChunkId = ref.lastChunkId;
        const prevAppend = pendingAttachmentAppends.get(attachmentId);
        if (prevAppend) {
          prevLastChunkId = prevAppend.lastChunkId;
        }

        // Append the data by creating new chunks
        const { lastChunkId, sizeIncrease } =
          await db.appendToAttachmentInternal(
            docId,
            attachmentId,
            ref.decryptionKeyId,
            prevLastChunkId,
            data,
            now,
          );

        // Track the append
        const existingAppend = pendingAttachmentAppends.get(attachmentId);
        if (existingAppend) {
          existingAppend.lastChunkId = lastChunkId;
          existingAppend.sizeIncrease += sizeIncrease;
        } else {
          pendingAttachmentAppends.set(attachmentId, {
            lastChunkId,
            sizeIncrease,
          });
        }
      },

      // ========== Counter Write Methods ==========

      updateText: (path: string | Array<string | number>, value: string) => {
        const segments = typeof path === "string" ? [path] : [...path];
        db.validateJsonPath(segments, "updateText");
        if (draft.getFieldType(segments) === "richText") {
          throw new Error(
            `updateText: '${segments.map(String).join(".")}' is rich text (marks or blocks); use applyRichTextPatch() or applyRichTextStepsPatch()`,
          );
        }
        draft.updateText(segments, value);
      },

      getFieldType: (path: string | Array<string | number>) => {
        const segments = typeof path === "string" ? [path] : [...path];
        db.validateJsonPath(segments, "getFieldType");
        return draft.getFieldType(segments);
      },

      incrementCounter: (
        path: string | Array<string | number>,
        delta: number,
      ) => {
        throwIfCallbackInactive("incrementCounter");
        const segments = typeof path === "string" ? [path] : [...path];
        db.validateJsonPath(segments, "incrementCounter");
        assertCounterAmount(delta, "incrementCounter delta");
        draft.incrementCounter(segments, delta);
      },


      // ========== Attachment Read Methods (also work in changeDoc context) ==========

      getAttachments: (): AttachmentReference[] => {
        const payload = internalDoc.doc as unknown as MindooDocPayload;
        const existing = (payload._attachments as AttachmentReference[]) || [];
        // Filter out removals and add pending additions
        const filtered = existing.filter(
          (a) => !pendingAttachmentRemovals.has(a.attachmentId),
        );
        return [...filtered, ...pendingAttachmentAdditions];
      },

      getAttachment: async (attachmentId: string): Promise<Uint8Array> => {
        return db.getAttachmentInternal(docId, attachmentId);
      },

      getAttachmentRange: async (
        attachmentId: string,
        startByte: number,
        endByte: number,
      ): Promise<Uint8Array> => {
        return db.getAttachmentRangeInternal(
          docId,
          attachmentId,
          startByte,
          endByte,
        );
      },

      streamAttachment: (
        attachmentId: string,
        startOffset: number = 0,
      ): AsyncGenerator<Uint8Array, void, unknown> => {
        return db.streamAttachmentInternal(docId, attachmentId, startOffset);
      },
    };

    // Execute the async callback (this may do async operations like signing)
    try {
      await changeFunc(collectingDoc);
    } catch (error) {
      await Promise.all(
        pendingAttachmentAdditions.map((ref) =>
          this.cleanupIncompleteAttachmentUpload(docId, ref.attachmentId),
        ),
      );
      throw error;
    }

    // Deactivate the callback guard - no more changes can be made via collectingDoc
    isCallbackActive = false;

    // Now apply the collected changes synchronously in Automerge.change()
    const headsBeforeChange = Automerge.getHeads(internalDoc.doc);
    let newDoc: AutomergeTypes.Doc<MindooDocPayload>;
    try {
      newDoc = this.runChangeWithOutdatedDocRecovery(internalDoc, (doc) =>
        Automerge.change(doc, { message: changeMessage }, (automergeDoc: MindooDocPayload) => {
          // Replay the callback's field edits and counter increments in the
          // order they were made: an assignment after an increment replaces
          // it, an increment after an assignment adds to the new counter, and
          // a list index means the element it meant at that moment.
          this.applyChangeDocDraftOps(automergeDoc, draft.ops);

          // Engine-internal edits that need the raw Automerge document, e.g.
          // restoreDocumentToEntry's rich-text spans.
          internalMutation?.(automergeDoc);


          // Apply pending attachment changes
          if (
            pendingAttachmentAdditions.length > 0 ||
            pendingAttachmentRemovals.size > 0 ||
            pendingAttachmentAppends.size > 0 ||
            pendingAttachmentTextUpdates.size > 0 ||
            restoredAttachments.length > 0
          ) {
            // Initialize _attachments array if needed
            if (!automergeDoc._attachments) {
              automergeDoc._attachments = [];
            }
            const attachments =
              automergeDoc._attachments as AttachmentReference[];

            // Remove attachments marked for removal
            for (const attachmentId of pendingAttachmentRemovals) {
              const index = attachments.findIndex(
                (a) => a.attachmentId === attachmentId,
              );
              if (index >= 0) {
                attachments.splice(index, 1);
              }
            }

            // Apply appends (update lastChunkId and size)
            for (const [
              attachmentId,
              { lastChunkId, sizeIncrease },
            ] of pendingAttachmentAppends) {
              const attachment = attachments.find(
                (a) => a.attachmentId === attachmentId,
              );
              if (attachment) {
                attachment.lastChunkId = lastChunkId;
                attachment.size += sizeIncrease;
              }
            }

            // Re-point at earlier attachment states whose chunks are already
            // stored (restoreDocumentToEntry). Kept out of the pending
            // additions on purpose: a failed change cleans up the pending
            // additions' chunks, and these chunks are part of the history.
            for (const ref of restoredAttachments) {
              const index = attachments.findIndex(
                (a) => a.attachmentId === ref.attachmentId,
              );
              if (index >= 0) {
                attachments.splice(index, 1);
              }
              attachments.push(JSON.parse(JSON.stringify(ref)));
            }

            // Add new attachments
            for (const ref of pendingAttachmentAdditions) {
              attachments.push(ref);
            }

            // Apply extraction results (setAttachmentExtractedText)
            for (const [attachmentId, update] of pendingAttachmentTextUpdates) {
              const attachment = attachments.find(
                (a) => a.attachmentId === attachmentId,
              );
              if (!attachment) {
                continue; // removed in the same changeDoc call
              }
              const isFullClear =
                update.text === null && update.status === undefined;
              if (isFullClear) {
                // `text: null` without a status resets the entry entirely
                // (e.g. before a re-extraction).
                delete attachment.extractedText;
                delete attachment.extractionStatus;
                delete attachment.extractionEngine;
                delete attachment.extractedAt;
                continue;
              }
              if (update.text === null) {
                delete attachment.extractedText;
              } else {
                attachment.extractedText = update.text;
              }
              attachment.extractionStatus = update.status ?? "done";
              if (update.engine !== undefined) {
                attachment.extractionEngine = update.engine;
              }
              attachment.extractedAt = update.extractedAt ?? now;
            }
          }

          // Update lastModified timestamp
          automergeDoc._lastModified = now;
        }),
      );
      if (this.isDebugEnabled())
        this.logger.debug(
          `Successfully applied change function, new document heads: ${JSON.stringify(Automerge.getHeads(newDoc))}`,
        );
    } catch (error) {
      this.logger.error(
        `Error in Automerge.change for document ${docId}:`,
        error,
      );
      await Promise.all(
        pendingAttachmentAdditions.map((ref) =>
          this.cleanupIncompleteAttachmentUpload(docId, ref.attachmentId),
        ),
      );
      throw error;
    }

    try {
      await this.persistDocumentChange({
        internalDoc,
        newDoc,
        now,
        headsBeforeChange,
        useCustomKey: Boolean(useCustomKey),
        signingKeyPair,
        signingKeyPassword,
        successMessage: useCustomKey
          ? "changed with custom signing key"
          : "changed",
        attachmentIds: pendingAttachmentAdditions.map(
          (ref) => ref.attachmentId,
        ),
        bypassPrecheck,
        recipients: internalDoc.sealedRecipients,
        batch,
      });
    } catch (error) {
      await Promise.all(
        pendingAttachmentAdditions.map((ref) =>
          this.cleanupIncompleteAttachmentUpload(docId, ref.attachmentId),
        ),
      );
      throw error;
    }

    if (batch) {
      for (const ref of pendingAttachmentAdditions) batch.uploads.push({ docId, attachmentId: ref.attachmentId });
      return;
    }

    await Promise.all(
      pendingAttachmentAdditions.map((ref) =>
        this.clearPendingAttachmentUploadLedger(ref.attachmentId),
      ),
    );
  }

  /** "counter" / "atomic" for the CRDT scalars that read as plain values, otherwise null. */
  private automergeScalarKind(value: unknown): "counter" | "atomic" | null {
    if (this.isAutomergeCounter(value)) return "counter";
    if (this.isAutomergeImmutableString(value)) return "atomic";
    return null;
  }

  /** Whether the text at `path` carries marks or block markers (rich text). */
  private isRichTextAt(automergeDoc: unknown, path: Array<string | number>): boolean {
    if (typeof this.readValueAtPath(automergeDoc as MindooDocPayload, path) !== "string") return false;
    const spans = (Automerge as any).spans(
      automergeDoc as AutomergeTypes.Doc<MindooDocPayload>,
      path as AutomergeTypes.Prop[],
    ) as Array<{ type: string; marks?: Record<string, unknown> }>;
    return spans.some(
      (span) => span.type === "block" || (span.marks !== undefined && Object.keys(span.marks).length > 0),
    );
  }

  private fieldTypeAt(automergeDoc: unknown, path: Array<string | number>): MindooFieldType | undefined {
    if (path.length === 0) return "map";
    let parent: any = automergeDoc;
    for (const segment of path.slice(0, -1)) {
      parent = parent?.[segment];
      if (parent === null || typeof parent !== "object" || this.automergeScalarKind(parent) !== null) return undefined;
    }
    const key = path[path.length - 1];
    if (!Object.prototype.hasOwnProperty.call(parent, key)) return undefined;
    const value = parent[key];
    if (typeof value === "string") return this.isRichTextAt(automergeDoc, path) ? "richText" : "text";
    return fieldTypeOf(value, { scalarKind: (v) => this.automergeScalarKind(v) });
  }

  async getFieldType(
    doc: MindooDoc,
    path: string | Array<string | number>,
  ): Promise<MindooFieldType | undefined> {
    const segments = typeof path === "string" ? [path] : [...path];
    this.validateJsonPath(segments, "getFieldType");
    const docId = doc.getId();
    let internalDoc = this.wrappedInternalDocs.get(doc) ?? this.getCachedDocument(docId);
    if (!internalDoc) {
      const loadedDoc = await this.loadDocumentInternal(docId);
      if (!loadedDoc) {
        throw new DocumentNotFoundError(docId);
      }
      internalDoc = loadedDoc;
    }
    return this.fieldTypeAt(internalDoc.doc, segments);
  }

  /** Replays the edits a changeDoc() callback made through getData(), see ChangeDocDraft. */
  private applyChangeDocDraftOps(automergeDoc: MindooDocPayload, ops: DraftOp[]): void {
    const containerAt = (path: Array<string | number>): any => {
      let current: any = automergeDoc;
      for (const segment of path) current = current[segment];
      return current;
    };
    for (const op of ops) {
      if (op.kind === "counter") {
        this.incrementCounterAtPath(automergeDoc, op.path, op.delta);
        continue;
      }
      if (op.kind === "splice") {
        const list = containerAt(op.path) as unknown[];
        const values = this.hydrateTypedValues(this.forField(op.path, op.items)) as unknown[];
        list.splice(op.index, op.deleteCount, ...(this.withoutNestedFloats(values) as unknown[]));
        values.forEach((value, offset) => {
          if (value instanceof Automerge.Float64) list[op.index + offset] = new Automerge.Float64(value.value);
          else this.restoreNestedFloats(list[op.index + offset], value);
        });
        continue;
      }
      const parent = containerAt(op.path.slice(0, -1));
      const key = op.path[op.path.length - 1];
      if (op.kind === "delete") {
        delete parent[key];
        continue;
      }
      const current = parent[key];
      if (op.kind === "text" && typeof current === "string") {
        // Splice only the changed middle, so the edit merges with concurrent
        // typing instead of replacing the whole text.
        const splice = diffTextSplice(current, op.value);
        if (splice) {
          Automerge.splice(
            automergeDoc as AutomergeTypes.Doc<MindooDocPayload>,
            op.path as AutomergeTypes.Prop[],
            splice.index,
            splice.deleteCount,
            splice.insert,
          );
        }
        continue;
      }
      this.assignValue(automergeDoc, parent, key, op.path, op.value);
    }
  }

  private validateTextPatch(patch: MindooTextPatch): void {
    if (!Array.isArray(patch.path) || patch.path.length === 0) {
      throw new Error("Text patch path must contain at least one segment");
    }
    for (const segment of patch.path) {
      if (typeof segment !== "string" && typeof segment !== "number") {
        throw new Error("Text patch path segments must be strings or numbers");
      }
    }
    if (!Array.isArray(patch.edits) || patch.edits.length === 0) {
      throw new Error("Text patch must include at least one edit");
    }
    for (const edit of patch.edits) {
      if (!Number.isInteger(edit.index) || edit.index < 0) {
        throw new Error("Text edit index must be a non-negative integer");
      }
      if (!Number.isInteger(edit.deleteCount) || edit.deleteCount < 0) {
        throw new Error("Text edit deleteCount must be a non-negative integer");
      }
      if (edit.insert !== undefined && typeof edit.insert !== "string") {
        throw new Error(
          "Text edit insert value must be a string when provided",
        );
      }
    }
  }

  private validateJsonPatch(patch: MindooJsonPatch): void {
    const operationCount =
      (patch.set?.length ?? 0) +
      (patch.unset?.length ?? 0) +
      (patch.listDelete?.length ?? 0) +
      (patch.listInsert?.length ?? 0) +
      (patch.textSplice?.length ?? 0) +
      (patch.textMark?.length ?? 0) +
      (patch.textUnmark?.length ?? 0) +
      (patch.counterIncrement?.length ?? 0);
    if (operationCount === 0) {
      throw new Error("JSON patch must include at least one operation");
    }
    for (const operation of patch.set ?? []) {
      this.validateJsonPath(operation.path, "JSON set");
      this.hydrateTypedValues(operation.value);
    }
    for (const operation of patch.unset ?? []) {
      this.validateJsonPath(operation.path, "JSON unset");
    }
    for (const operation of patch.listDelete ?? []) {
      this.validateJsonPath(operation.path, "JSON listDelete");
      if (!Number.isInteger(operation.index) || operation.index < 0) {
        throw new Error("JSON listDelete index must be a non-negative integer");
      }
      if (
        !Number.isInteger(operation.deleteCount) ||
        operation.deleteCount < 0
      ) {
        throw new Error(
          "JSON listDelete deleteCount must be a non-negative integer",
        );
      }
    }
    for (const operation of patch.listInsert ?? []) {
      this.validateJsonPath(operation.path, "JSON listInsert");
      if (!Number.isInteger(operation.index) || operation.index < 0) {
        throw new Error("JSON listInsert index must be a non-negative integer");
      }
      if (!Array.isArray(operation.values)) {
        throw new Error("JSON listInsert values must be an array");
      }
      this.hydrateTypedValues(operation.values);
    }
    for (const operation of patch.textSplice ?? []) {
      this.validateJsonPath(operation.path, "JSON textSplice");
      if (!Number.isInteger(operation.index) || operation.index < 0) {
        throw new Error("JSON textSplice index must be a non-negative integer");
      }
      if (
        !Number.isInteger(operation.deleteCount) ||
        operation.deleteCount < 0
      ) {
        throw new Error(
          "JSON textSplice deleteCount must be a non-negative integer",
        );
      }
      if (
        operation.insert !== undefined &&
        typeof operation.insert !== "string"
      ) {
        throw new Error("JSON textSplice insert must be a string");
      }
    }
    for (const operation of patch.textMark ?? []) {
      this.validateJsonPath(operation.path, "JSON textMark");
      if (!Number.isInteger(operation.index) || operation.index < 0) {
        throw new Error("JSON textMark index must be a non-negative integer");
      }
      if (!Number.isInteger(operation.length) || operation.length <= 0) {
        throw new Error("JSON textMark length must be a positive integer");
      }
      if (
        !operation.marks ||
        typeof operation.marks !== "object" ||
        Array.isArray(operation.marks)
      ) {
        throw new Error("JSON textMark marks must be an object");
      }
    }
    for (const operation of patch.textUnmark ?? []) {
      this.validateJsonPath(operation.path, "JSON textUnmark");
      if (!Number.isInteger(operation.index) || operation.index < 0) {
        throw new Error("JSON textUnmark index must be a non-negative integer");
      }
      if (!Number.isInteger(operation.length) || operation.length <= 0) {
        throw new Error("JSON textUnmark length must be a positive integer");
      }
      if (
        !Array.isArray(operation.names) ||
        operation.names.some((name) => typeof name !== "string" || !name)
      ) {
        throw new Error("JSON textUnmark names must be non-empty strings");
      }
    }
    for (const operation of patch.counterIncrement ?? []) {
      this.validateJsonPath(operation.path, "JSON counterIncrement");
      assertCounterAmount(operation.delta, "JSON counterIncrement delta");
    }
  }

  private isAutomergeCounter(value: unknown): value is AutomergeTypes.Counter {
    if (value === null || typeof value !== "object") return false;
    const automerge = Automerge as {
      isCounter?: (candidate: unknown) => boolean;
      Counter?: new (value?: number) => unknown;
    };
    if (typeof automerge.isCounter === "function") {
      return automerge.isCounter(value);
    }
    return (
      typeof automerge.Counter === "function" &&
      value instanceof automerge.Counter
    );
  }

  private isAutomergeImmutableString(value: unknown): boolean {
    if (value === null || typeof value !== "object") return false;
    const check = (Automerge as { isImmutableString?: (candidate: unknown) => boolean })
      .isImmutableString;
    return typeof check === "function" && check(value);
  }

  /**
   * Plain-JS read view of an Automerge scalar wrapper: counters become numbers
   * and immutable strings become strings. Everything else is returned as is.
   */
  private readAutomergeScalar(value: unknown): unknown {
    if (this.isAutomergeCounter(value)) return value.value;
    if (this.isAutomergeImmutableString(value)) return String(value);
    return value;
  }

  /**
   * Turns `MindooValue` typed values (tagged plain objects, see values.ts)
   * anywhere inside `value` into their CRDT representation, and copies plain
   * objects and arrays into fresh literals on the way. Values that already are
   * CRDT scalars, dates or bytes pass through. Throws for malformed tags, so
   * it doubles as validation.
   */
  /** What to write at `path`: hashes and encrypted values of the directory are atomic strings. */
  private forField(path: ReadonlyArray<string | number>, value: unknown): unknown {
    const isAtomic = this.store.getId() === DIRECTORY_DB_ID && isAtomicDirectoryField(String(path[0]));
    return isAtomic ? withAtomicStrings(value) : value;
  }

  /**
   * Assigns a hydrated value to an Automerge container. Automerge turns a
   * Float64 nested in an assigned object or list into a map, so those leaves
   * (integers beyond the safe range, see hydrateTypedValues) are assigned
   * once more on their own.
   */
  /**
   * Writes `raw` (a plain or `MindooValue`-tagged value) at `key` of `parent`.
   * A long string (see TEXT_ASSIGN_SPLICE_THRESHOLD) written over existing
   * collaborative text edits that text: only the changed part is stored as a
   * splice, so the field stays text, merges with concurrent typing, and is not
   * rewritten character by character. Any other value (a short string, an
   * atomic string, a number, an object, rich text) is assigned as before.
   */
  private assignValue(
    automergeDoc: unknown,
    parent: any,
    key: string | number,
    path: Array<string | number>,
    raw: unknown,
  ): void {
    raw = this.forField(path, raw);
    const current = parent?.[key];
    const textValue =
      typeof raw === "string"
        ? raw
        : raw !== null &&
            typeof raw === "object" &&
            !Array.isArray(raw) &&
            (raw as Record<string, unknown>)[MINDOO_VALUE_TAG] === "text"
          ? (parseTypedValue(raw as Record<string, unknown>).value as string)
          : null;
    if (
      textValue !== null &&
      typeof current === "string" &&
      Math.max(current.length, textValue.length) >= TEXT_ASSIGN_SPLICE_THRESHOLD &&
      !this.isRichTextAt(automergeDoc, path)
    ) {
      const splice = diffTextSplice(current, textValue);
      if (splice) {
        Automerge.splice(
          automergeDoc as AutomergeTypes.Doc<MindooDocPayload>,
          path as AutomergeTypes.Prop[],
          splice.index,
          splice.deleteCount,
          splice.insert,
        );
      }
      return;
    }
    this.assignHydrated(parent, key, this.hydrateTypedValues(raw));
  }

  private assignHydrated(container: any, key: string | number, hydrated: unknown): void {
    container[key] = this.withoutNestedFloats(hydrated);
    this.restoreNestedFloats(container[key], hydrated);
  }

  /** The value with nested Float64 leaves as null, so the first assignment writes no clamped integer. */
  private withoutNestedFloats(hydrated: unknown, depth = 0): unknown {
    if (depth > 0 && hydrated instanceof Automerge.Float64) return null;
    if (depth > 100 || hydrated === null || typeof hydrated !== "object") return hydrated;
    if (hydrated instanceof Automerge.Float64 || hydrated instanceof Uint8Array || hydrated instanceof Date) return hydrated;
    if (this.isAutomergeCounter(hydrated) || this.isAutomergeImmutableString(hydrated)) return hydrated;
    if (Array.isArray(hydrated)) return Array.from(hydrated, (entry) => this.withoutNestedFloats(entry, depth + 1));
    return Object.fromEntries(
      Object.entries(hydrated as Record<string, unknown>).map(([k, v]) => [k, this.withoutNestedFloats(v, depth + 1)]),
    );
  }

  private restoreNestedFloats(target: any, hydrated: unknown, depth = 0): void {
    if (depth > 100 || target === null || typeof target !== "object") return;
    if (hydrated === null || typeof hydrated !== "object") return;
    if (hydrated instanceof Automerge.Float64 || hydrated instanceof Uint8Array || hydrated instanceof Date) return;
    if (this.isAutomergeCounter(hydrated) || this.isAutomergeImmutableString(hydrated)) return;
    const entries: Array<[string | number, unknown]> = Array.isArray(hydrated)
      ? hydrated.map((entry, index) => [index, entry])
      : Object.entries(hydrated as Record<string, unknown>);
    for (const [key, entry] of entries) {
      if (entry instanceof Automerge.Float64) target[key] = new Automerge.Float64(entry.value);
      else this.restoreNestedFloats(target[key], entry, depth + 1);
    }
  }

  private hydrateTypedValues(
    value: unknown,
    depth = 0,
    options: { largeStringsAtomic?: boolean } = {},
  ): unknown {
    // Large plain strings are atomic: collaborative text costs one Automerge
    // operation per character (see LARGE_STRING_ATOMIC_THRESHOLD). Restores copy
    // values back with their original types and pass largeStringsAtomic: false.
    if (
      typeof value === "string" &&
      value.length >= LARGE_STRING_ATOMIC_THRESHOLD &&
      options.largeStringsAtomic !== false
    ) {
      return new ((Automerge as any).ImmutableString as new (value: string) => unknown)(value);
    }
    // Automerge stores a JS integer as int64, clamps larger ones (1e20 became
    // 9223372036854775807, which no reader can decode as a number) and reads
    // 2^53 − 1 and beyond back as BigInt: a 64-bit float holds what was written.
    if (typeof value === "number" && Number.isInteger(value) && Math.abs(value) >= Number.MAX_SAFE_INTEGER) {
      return new Automerge.Float64(value);
    }
    if (value === null || typeof value !== "object") return value;
    if (depth > 100) {
      throw new Error("Document value is nested too deeply");
    }
    if (
      value instanceof Uint8Array ||
      value instanceof Date ||
      this.isAutomergeCounter(value) ||
      this.isAutomergeImmutableString(value)
    ) {
      return value;
    }
    if (Array.isArray(value)) {
      // Array.from, not map: map keeps the realm of an array that came from
      // another realm (structuredClone in a VM context, another frame), and
      // Automerge only assigns arrays that pass `instanceof Array`.
      return Array.from(value, (entry) => this.hydrateTypedValues(entry, depth + 1, options));
    }
    const record = value as Record<string, unknown>;
    if (Object.prototype.hasOwnProperty.call(record, MINDOO_VALUE_TAG)) {
      const typed = parseTypedValue(record);
      switch (typed.$mindoo) {
        case "atomic":
          return new ((Automerge as any).ImmutableString as new (
            value: string,
          ) => unknown)(typed.value);
        case "counter":
          return new Automerge.Counter(typed.value);
        case "timestamp":
          return toTimestampDate(typed.value, 'Typed value "timestamp"');
        case "text":
          // Collaborative text whatever its length.
          return typed.value;
      }
    }
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(record)) {
      if (entry !== undefined) {
        result[key] = this.hydrateTypedValues(entry, depth + 1, options);
      }
    }
    return result;
  }

  /**
   * The plain read view of a value that may contain `MindooValue` tags, as
   * `getData()` would return it once written (used where a precheck needs the
   * "after" state before the value is in a document).
   */
  private readTypedValues(value: unknown): unknown {
    return this.normalizeAutomergeScalars(this.hydrateTypedValues(value));
  }

  /**
   * Replaces counters and atomic strings inside a materialized value with
   * plain numbers and strings, in place where possible. Reads (getData, the
   * query and summary indexes, write prechecks) then compare them like any
   * other JSON value.
   */
  private normalizeAutomergeScalars(value: unknown, depth = 0): unknown {
    if (value === null || typeof value !== "object") return value;
    if (this.isAutomergeCounter(value) || this.isAutomergeImmutableString(value)) {
      return this.readAutomergeScalar(value);
    }
    if (value instanceof Uint8Array || value instanceof Date || depth > 100) {
      return value;
    }
    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index += 1) {
        value[index] = this.normalizeAutomergeScalars(value[index], depth + 1);
      }
      return value;
    }
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      record[key] = this.normalizeAutomergeScalars(record[key], depth + 1);
    }
    return record;
  }

  /**
   * Must run inside an Automerge change callback. Initializes a missing field
   * as a counter holding `delta`; rejects existing non-counter values rather
   * than silently converting them (a plain number would lose its history and
   * any concurrent plain-number write would still win).
   */
  private incrementCounterAtPath(
    automergeDoc: MindooDocPayload,
    path: Array<string | number>,
    delta: number,
  ): void {
    const parent = this.ensureJsonParentAtPath(automergeDoc, path);
    const leaf = path[path.length - 1];
    const existing = parent[leaf];
    if (existing === undefined || existing === null) {
      parent[leaf] = new Automerge.Counter(delta);
      return;
    }
    if (!this.isAutomergeCounter(existing)) {
      throw new Error(
        `Cannot increment non-counter value at '${path.map(String).join(".")}'; create it with MindooValue.counter() first`,
      );
    }
    existing.increment(delta);
  }

  private validateRichTextPatch(patch: MindooRichTextPatch): void {
    this.validateJsonPath(patch.path, "Rich-text patch");
    const hasSpans = patch.spans !== undefined;
    const hasSpansSequence = patch.spansSequence !== undefined;
    if (hasSpans === hasSpansSequence) {
      throw new Error(
        "Rich-text patch must include exactly one of spans or spansSequence",
      );
    }
    if (hasSpans) {
      if (!Array.isArray(patch.spans)) {
        throw new Error("Rich-text patch spans must be an array");
      }
      this.validateRichTextSpans(patch.spans);
      return;
    }
    if (
      !Array.isArray(patch.spansSequence) ||
      patch.spansSequence.length === 0
    ) {
      throw new Error(
        "Rich-text patch spansSequence must be a non-empty array",
      );
    }
    for (const spans of patch.spansSequence) {
      if (!Array.isArray(spans)) {
        throw new Error("Rich-text patch spansSequence entries must be arrays");
      }
      this.validateRichTextSpans(spans);
    }
  }

  private validateRichTextSpans(spans: MindooRichTextSpan[]): void {
    for (const span of spans) {
      if (!span || typeof span !== "object") {
        throw new Error("Rich-text span must be an object");
      }
      if (span.type === "text") {
        if (typeof span.value !== "string") {
          throw new Error("Rich-text text span value must be a string");
        }
        continue;
      }
      if (span.type === "block") {
        if (
          !span.value ||
          typeof span.value !== "object" ||
          Array.isArray(span.value)
        ) {
          throw new Error("Rich-text block span value must be an object");
        }
        continue;
      }
      throw new Error("Rich-text span type must be 'text' or 'block'");
    }
  }

  private validateRichTextStepPatch(patch: MindooRichTextStepPatch): void {
    this.validateJsonPath(patch.path, "Rich-text steps patch");
    if (!Array.isArray(patch.steps) || patch.steps.length === 0) {
      throw new Error("Rich-text steps patch steps must be a non-empty array");
    }
    for (const step of patch.steps) {
      if (!step || typeof step !== "object") {
        throw new Error("Rich-text step must be an object");
      }
      if (step.type !== "splice") {
        throw new Error("Rich-text step type must be 'splice'");
      }
      if (!Number.isInteger(step.index) || step.index < 0) {
        throw new Error(
          "Rich-text splice step index must be a non-negative integer",
        );
      }
      if (!Number.isInteger(step.deleteCount) || step.deleteCount < 0) {
        throw new Error(
          "Rich-text splice step deleteCount must be a non-negative integer",
        );
      }
      if (step.insert !== undefined && typeof step.insert !== "string") {
        throw new Error("Rich-text splice step insert must be a string");
      }
      for (const markRange of step.marks ?? []) {
        if (!Number.isInteger(markRange.index) || markRange.index < 0) {
          throw new Error(
            "Rich-text mark range index must be a non-negative integer",
          );
        }
        if (!Number.isInteger(markRange.length) || markRange.length <= 0) {
          throw new Error(
            "Rich-text mark range length must be a positive integer",
          );
        }
        if (
          !markRange.marks ||
          typeof markRange.marks !== "object" ||
          Array.isArray(markRange.marks)
        ) {
          throw new Error("Rich-text mark range marks must be an object");
        }
      }
    }
  }

  private validateJsonPath(path: Array<string | number>, label: string): void {
    if (!Array.isArray(path) || path.length === 0) {
      throw new Error(`${label} path must contain at least one segment`);
    }
    for (const segment of path) {
      if (typeof segment !== "string" && typeof segment !== "number") {
        throw new Error(`${label} path segments must be strings or numbers`);
      }
    }
  }

  private reviveRichTextSpans(spans: MindooRichTextSpan[]): unknown[] {
    return spans.map((span) => {
      if (span.type === "text") {
        return {
          type: "text",
          value: span.value,
          marks: span.marks ? this.reviveRichTextValue(span.marks) : undefined,
        };
      }
      return {
        type: "block",
        value: this.reviveRichTextValue(span.value),
      };
    });
  }

  private reviveRichTextValue(value: unknown): unknown {
    if (Array.isArray(value)) {
      return value.map((entry) => this.reviveRichTextValue(entry));
    }
    if (!value || typeof value !== "object") {
      return value;
    }
    const record = value as Record<string, unknown>;
    if (record.type === "immutableString" && typeof record.value === "string") {
      return new (Automerge as any).ImmutableString(record.value);
    }
    return Object.fromEntries(
      Object.entries(record).map(([key, entry]) => [
        key,
        this.reviveRichTextValue(entry),
      ]),
    );
  }

  private dehydrateRichTextSpans(spans: unknown[]): MindooRichTextSpan[] {
    return spans.map((span) => {
      const record = span as {
        type?: unknown;
        value?: unknown;
        marks?: unknown;
      };
      if (record.type === "text") {
        return {
          type: "text",
          value: typeof record.value === "string" ? record.value : "",
          marks: record.marks
            ? (this.dehydrateRichTextValue(record.marks) as Record<string, any>)
            : undefined,
        };
      }
      return {
        type: "block",
        value: this.dehydrateRichTextValue(record.value) as Record<string, any>,
      };
    });
  }

  private dehydrateRichTextValue(value: unknown): unknown {
    if (Array.isArray(value)) {
      return value.map((entry) => this.dehydrateRichTextValue(entry));
    }
    if (!value || typeof value !== "object") {
      return value;
    }
    if ((Automerge as any).isImmutableString?.(value)) {
      return {
        type: "immutableString",
        value: String(value),
      };
    }
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.entries(record).map(([key, entry]) => [
        key,
        this.dehydrateRichTextValue(entry),
      ]),
    );
  }

  private applyJsonPatchOperations(
    automergeDoc: MindooDocPayload,
    patch: MindooJsonPatch,
  ): void {
    for (const operation of patch.set ?? []) {
      const parent = this.ensureJsonParentAtPath(automergeDoc, operation.path);
      this.assignValue(
        automergeDoc,
        parent,
        operation.path[operation.path.length - 1],
        operation.path,
        structuredClone(operation.value),
      );
    }
    for (const operation of patch.unset ?? []) {
      this.unsetJsonValueAtPath(automergeDoc, operation.path);
    }
    for (const operation of patch.listDelete ?? []) {
      const list = this.readJsonListAtPath(automergeDoc, operation.path);
      list.splice(operation.index, operation.deleteCount);
    }
    for (const operation of patch.listInsert ?? []) {
      const list = this.ensureJsonListAtPath(automergeDoc, operation.path);
      const values = this.hydrateTypedValues(
        this.forField(operation.path, structuredClone(operation.values)),
      ) as unknown[];
      list.splice(operation.index, 0, ...(this.withoutNestedFloats(values) as unknown[]));
      values.forEach((value, offset) => {
        if (value instanceof Automerge.Float64) list[operation.index + offset] = new Automerge.Float64(value.value);
        else this.restoreNestedFloats(list[operation.index + offset], value);
      });
    }
    for (const operation of patch.textSplice ?? []) {
      this.spliceJsonTextAtPath(
        automergeDoc,
        operation.path,
        operation.index,
        operation.deleteCount,
        operation.insert ?? "",
      );
    }
    for (const operation of patch.textMark ?? []) {
      for (const [name, value] of Object.entries(operation.marks)) {
        (Automerge as any).mark(
          automergeDoc as AutomergeTypes.Doc<MindooDocPayload>,
          operation.path as AutomergeTypes.Prop[],
          {
            start: operation.index,
            end: operation.index + operation.length,
            expand: "none",
          },
          name,
          this.reviveRichTextValue(value),
        );
      }
    }
    for (const operation of patch.textUnmark ?? []) {
      for (const name of operation.names) {
        this.unmarkJsonTextAtPath(
          automergeDoc,
          operation.path,
          operation.index,
          operation.length,
          name,
        );
      }
    }
    for (const operation of patch.counterIncrement ?? []) {
      this.incrementCounterAtPath(
        automergeDoc,
        operation.path,
        operation.delta,
      );
    }
  }

  private spliceJsonTextAtPath(
    automergeDoc: MindooDocPayload,
    path: Array<string | number>,
    index: number,
    deleteCount: number,
    insert: string,
  ): void {
    const value = this.readValueAtPath(automergeDoc, path);
    if (value === undefined || value === null) {
      this.setJsonValueAtPath(automergeDoc, path, "");
    } else if (typeof value !== "string") {
      throw new Error(
        `Cannot apply JSON textSplice to non-string value at '${path.map(String).join(".")}'`,
      );
    }
    const text = this.readValueAtPath(automergeDoc, path);
    const length = typeof text === "string" ? text.length : 0;
    Automerge.splice(
      automergeDoc as AutomergeTypes.Doc<MindooDocPayload>,
      path as AutomergeTypes.Prop[],
      this.clampIndex(index, length),
      Math.max(
        0,
        Math.min(deleteCount, length - this.clampIndex(index, length)),
      ),
      insert,
    );
  }

  private unmarkJsonTextAtPath(
    automergeDoc: MindooDocPayload,
    path: Array<string | number>,
    index: number,
    length: number,
    name: string,
  ): void {
    const range = {
      start: index,
      end: index + length,
      expand: "none",
    };
    if (typeof (Automerge as any).unmark === "function") {
      (Automerge as any).unmark(
        automergeDoc as AutomergeTypes.Doc<MindooDocPayload>,
        path as AutomergeTypes.Prop[],
        range,
        name,
      );
      return;
    }
    (Automerge as any).mark(
      automergeDoc as AutomergeTypes.Doc<MindooDocPayload>,
      path as AutomergeTypes.Prop[],
      range,
      name,
      null,
    );
  }

  private clampIndex(index: number, length: number): number {
    if (!Number.isFinite(index)) {
      return length;
    }
    return Math.max(0, Math.min(Math.trunc(index), length));
  }

  private setJsonValueAtPath(
    target: MindooDocPayload,
    path: Array<string | number>,
    value: unknown,
  ): void {
    const parent = this.ensureJsonParentAtPath(target, path);
    this.assignHydrated(parent, path[path.length - 1], value);
  }

  private unsetJsonValueAtPath(
    target: MindooDocPayload,
    path: Array<string | number>,
  ): void {
    // Idempotent: compacted attach→detach pairs (or concurrent deletes) may
    // request an unset for a parent map that was never written. Treat that as
    // already-absent rather than failing the whole patch.
    let parent: any = target;
    for (let index = 0; index < path.length - 1; index += 1) {
      parent = parent?.[path[index]];
      if (parent === null || typeof parent !== "object") {
        return;
      }
    }
    delete parent[path[path.length - 1]];
  }

  private readValueAtPath(
    target: MindooDocPayload,
    path: Array<string | number>,
  ): unknown {
    let value: any = target;
    for (const segment of path) {
      value = value?.[segment];
    }
    return value;
  }

  private readJsonListAtPath(
    target: MindooDocPayload,
    path: Array<string | number>,
  ): unknown[] {
    let value: any = target;
    for (const segment of path) {
      value = value?.[segment];
    }
    if (!Array.isArray(value)) {
      throw new Error(
        `Cannot apply JSON list operation to non-array value at '${path.map(String).join(".")}'`,
      );
    }
    return value;
  }

  /**
   * Like {@link readJsonListAtPath} but creates the array (and any missing
   * intermediate parents) when the path does not yet resolve to a list.
   *
   * Used by `listInsert` so an insert into a previously-unset field — e.g.
   * the first chart on a TeamGrid worksheet whose underlying Automerge
   * document predates the chart schema — initializes the list rather than
   * failing. Mirrors how `setJsonValueAtPath` already auto-creates missing
   * intermediate parents via `ensureJsonParentAtPath`.
   *
   * Existing non-array values still throw: silently overwriting a string
   * or object with `[]` would mask real schema bugs.
   */
  private ensureJsonListAtPath(
    target: MindooDocPayload,
    path: Array<string | number>,
  ): unknown[] {
    const parent = this.ensureJsonParentAtPath(target, path);
    const leaf = path[path.length - 1];
    const existing = parent[leaf];
    if (existing === undefined || existing === null) {
      // Assign through the proxy first so Automerge installs a tracked
      // list, then re-read it so the splice below mutates the
      // Automerge-managed array rather than the local literal (the local
      // literal would be detached and the change would be lost).
      parent[leaf] = [];
      const tracked = parent[leaf];
      if (!Array.isArray(tracked)) {
        throw new Error(
          `Failed to initialize JSON list at '${path.map(String).join(".")}'`,
        );
      }
      return tracked;
    }
    if (!Array.isArray(existing)) {
      throw new Error(
        `Cannot apply JSON list operation to non-array value at '${path.map(String).join(".")}'`,
      );
    }
    return existing;
  }

  private ensureJsonParentAtPath(
    target: MindooDocPayload,
    path: Array<string | number>,
  ): Record<string | number, unknown> {
    let parent: any = target;
    for (let index = 0; index < path.length - 1; index += 1) {
      const segment = path[index];
      const nextSegment = path[index + 1];
      if (parent[segment] === undefined || parent[segment] === null) {
        parent[segment] = typeof nextSegment === "number" ? [] : {};
      }
      parent = parent[segment];
      if (parent === null || typeof parent !== "object") {
        throw new Error(
          `Cannot apply JSON patch through non-object path segment '${String(segment)}'`,
        );
      }
    }
    return parent;
  }

  private readJsonParentAtPath(
    target: MindooDocPayload,
    path: Array<string | number>,
  ): Record<string | number, unknown> {
    let parent: any = target;
    for (let index = 0; index < path.length - 1; index += 1) {
      parent = parent?.[path[index]];
      if (parent === null || typeof parent !== "object") {
        throw new Error(
          `Cannot resolve JSON patch path '${path.map(String).join(".")}'`,
        );
      }
    }
    return parent;
  }

  private ensureTextPath(
    automergeDoc: MindooDocPayload,
    path: Array<string | number>,
  ): void {
    let target: any = automergeDoc;
    for (let i = 0; i < path.length - 1; i++) {
      const segment = path[i];
      const nextSegment = path[i + 1];
      if (target[segment] === undefined || target[segment] === null) {
        target[segment] = typeof nextSegment === "number" ? [] : {};
      }
      target = target[segment];
      if (target === null || typeof target !== "object") {
        throw new Error(
          `Cannot apply text patch through non-object path segment '${String(segment)}'`,
        );
      }
    }

    const leaf = path[path.length - 1];
    const currentValue = target[leaf];
    if (currentValue === undefined || currentValue === null) {
      target[leaf] = "";
      return;
    }
    if (typeof currentValue !== "string") {
      throw new Error(
        `Cannot apply text patch to non-string value at '${path.map(String).join(".")}'`,
      );
    }
  }

  /**
   * Run an Automerge change operation against `internalDoc.doc`, recovering
   * from the "outdated document" error by cloning the cached doc and
   * retrying once.
   *
   * Automerge marks a document as outdated whenever the JS reference has
   * already been passed to `Automerge.change` / `Automerge.applyChanges` /
   * `Automerge.changeAt` (the WASM handle's `state.heads` is set to a
   * non-null value, putting the doc into "view" mode). The mindoodb cache
   * normally avoids this by reassigning `internalDoc.doc = newDoc` after
   * every change, but a stale reference (left over from an aborted or
   * out-of-band Automerge operation) can still leak in. When that happens
   * the doc is still semantically up to date - it just can't be mutated -
   * and `Automerge.clone(...)` produces a fresh, writable copy at the same
   * heads. The same workaround already lives in
   * {@link applyNewEntriesToCachedDocument} (line ~6606) for the sync
   * pipeline; this helper centralizes it for the patch / changeDoc paths.
   */
  /**
   * `Automerge.changeAt(doc, baseHeads, apply)` for changes that call
   * `updateSpans`. Automerge 3.5's `updateSpans` inside `changeAt` diffs
   * against the text as of `baseHeads` but applies the resulting indexes to the
   * current text, so once a concurrent edit of that text is in the document it
   * throws "out of bounds" (and the reset-and-retry recovery would then drop
   * the concurrent edit) or edits the wrong characters. `splice`, `updateText`
   * and `mark` are not affected.
   *
   * The change is made on a fork that stands exactly at `baseHeads` and then
   * merged back: the same causal result `changeAt` would produce. The fork
   * writes as this replica's actor, unless that actor changed the document
   * after `baseHeads` (its next sequence number is taken then); in that case a
   * fresh actor writes the one change.
   */
  private changeOnForkAt(
    doc: AutomergeTypes.Doc<MindooDocPayload>,
    baseHeads: AutomergeTypes.Heads,
    apply: (doc: MindooDocPayload) => void,
    changeMessage?: string,
  ): AutomergeTypes.Doc<MindooDocPayload> {
    const current = Automerge.getHeads(doc);
    if (
      current.length === baseHeads.length &&
      current.every((head) => baseHeads.includes(head))
    ) {
      return Automerge.change(doc, { message: changeMessage }, apply);
    }
    const base = Automerge.view(doc, baseHeads);
    const actor = Automerge.getActorId(doc);
    const ownChangeSince = Automerge.getChanges(base, doc).some(
      (change) => Automerge.decodeChange(change).actor === actor,
    );
    const fork = Automerge.clone(base, ownChangeSince ? undefined : { actor });
    const changed = Automerge.change(fork, { message: changeMessage }, apply);
    return Automerge.merge(doc, changed) as AutomergeTypes.Doc<MindooDocPayload>;
  }

  private runChangeWithOutdatedDocRecovery<T>(
    internalDoc: InternalDoc,
    apply: (doc: AutomergeTypes.Doc<MindooDocPayload>) => T,
  ): T {
    try {
      return apply(internalDoc.doc);
    } catch (error) {
      if (!this.isOutdatedDocumentError(error)) {
        throw error;
      }
      this.logger.warn(
        `Cached document ${internalDoc.id} was outdated for Automerge; cloning to recover and retrying change`,
      );
      internalDoc.doc = Automerge.clone(
        internalDoc.doc,
      ) as AutomergeTypes.Doc<MindooDocPayload>;
      return apply(internalDoc.doc);
    }
  }

  /**
   * The document as it stood at `heads`, for the "before" side of a Tier 2
   * (`withfields`) write precheck.
   *
   * `internalDoc.doc` is normally the pre-change document (it is reassigned to
   * the new document after the store write), but it is shared mutable state and
   * is not guaranteed to still sit on the heads a change was computed from: an
   * out-of-band Automerge operation, the clone recovery in
   * {@link runChangeWithOutdatedDocRecovery}, or a concurrent op on the same
   * cached document can move it. A "before" that is really the "after" silently
   * flips every `when: "before"` verdict, so the caller passes the change's own
   * dependency hashes, which are fixed at the moment the change was produced,
   * and only falls back to the cache slot when it has none.
   *
   * `Automerge.clone` is load-bearing: a bare `Automerge.view` shares the source
   * document's WASM handle, and {@link convertAutomergeToJS} materializes through
   * that handle at ITS heads, not the view's — so materializing a view returns
   * the post-change state. Cloning gives the snapshot its own handle.
   */
  private docAtHeads(
    internalDoc: InternalDoc,
    doc: AutomergeTypes.Doc<MindooDocPayload>,
    heads: AutomergeTypes.Heads | undefined,
  ): AutomergeTypes.Doc<MindooDocPayload> {
    if (!heads || heads.length === 0) return internalDoc.doc;
    try {
      return Automerge.clone(
        Automerge.view(doc, heads),
      ) as AutomergeTypes.Doc<MindooDocPayload>;
    } catch (error) {
      // A snapshot we cannot build must not fail the write outright; the cache
      // slot is the same value this code used before the snapshot existed.
      this.logger.warn(
        `Could not snapshot document ${internalDoc.id} at its pre-change heads, using the cached state: ${error}`,
      );
      return internalDoc.doc;
    }
  }

  private isOutdatedDocumentError(error: unknown): boolean {
    if (!(error instanceof Error)) return false;
    return /outdated document/i.test(error.message);
  }

  private isRichTextUpdateSpansBoundsError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    return /Cannot updateSpans|out of bounds/i.test(message);
  }

  private ensureRichTextPath(
    automergeDoc: MindooDocPayload,
    path: Array<string | number>,
  ): void {
    let target: any = automergeDoc;
    for (let i = 0; i < path.length - 1; i++) {
      const segment = path[i];
      const nextSegment = path[i + 1];
      if (target[segment] === undefined || target[segment] === null) {
        target[segment] = typeof nextSegment === "number" ? [] : {};
      }
      target = target[segment];
      if (target === null || typeof target !== "object") {
        throw new Error(
          `Cannot apply rich-text patch through non-object path segment '${String(segment)}'`,
        );
      }
    }

    const leaf = path[path.length - 1];
    const currentValue = target[leaf];
    if (currentValue === undefined || currentValue === null) {
      target[leaf] = "";
      return;
    }
    if (typeof currentValue !== "string") {
      throw new Error(
        `Cannot apply rich-text patch to non-string value at '${path.map(String).join(".")}'`,
      );
    }
  }

  private async persistDocumentChange(options: {
    internalDoc: InternalDoc;
    newDoc: AutomergeTypes.Doc<MindooDocPayload>;
    now: number;
    headsBeforeChange?: string[];
    useCustomKey: boolean;
    signingKeyPair?: SigningKeyPair;
    signingKeyPassword?: string;
    successMessage: string;
    attachmentIds?: string[];
    bypassPrecheck?: boolean;
    recipients?: EntryRecipients;
    /** Write a snapshot right away (current state under the newest key). */
    forceSnapshot?: boolean;
    /** Leave the write to this part of a bulk change. */
    batch?: ChangeBatch;
  }): Promise<void> {
    const {
      internalDoc,
      newDoc,
      now,
      headsBeforeChange,
      useCustomKey,
      signingKeyPair,
      signingKeyPassword,
      successMessage,
      attachmentIds,
      bypassPrecheck,
      recipients,
    } = options;
    const docId = internalDoc.id;
    this.logger.debug(`Getting change bytes from document ${docId}`);
    const changesSincePreviousHeads = headsBeforeChange
      ? Automerge.getChangesSince(
          newDoc,
          headsBeforeChange as AutomergeTypes.Heads,
        )
      : [];
    if (changesSincePreviousHeads.length > 1) {
      throw new Error(
        `Expected one Automerge change, got ${changesSincePreviousHeads.length}`,
      );
    }
    const changeBytes =
      changesSincePreviousHeads[0] ?? Automerge.getLastLocalChange(newDoc);
    if (!changeBytes) {
      throw new Error("Failed to get change bytes from Automerge document");
    }

    try {
      await this.persistAutomergeDocumentChanges({
        internalDoc,
        newDoc,
        now,
        changeBytesList: [changeBytes],
        useCustomKey,
        signingKeyPair,
        signingKeyPassword,
        successMessage,
        attachmentIds,
        bypassPrecheck,
        recipients: options.recipients,
        forceSnapshot: options.forceSnapshot,
        batch: options.batch,
      });
    } catch (error) {
      // Automerge.change() outdated the cached document and moved its WASM
      // handle to `newDoc`, so reads of the cache slot would return the change
      // that was just refused (denied precheck, wrong signing password, failed
      // store write). Fork the cache back to the heads the change started from.
      if (internalDoc.doc !== newDoc && headsBeforeChange) {
        internalDoc.doc = Automerge.clone(
          Automerge.view(newDoc, headsBeforeChange as AutomergeTypes.Heads),
        ) as AutomergeTypes.Doc<MindooDocPayload>;
      }
      throw error;
    }
  }

  private async persistAutomergeDocumentChanges(options: {
    internalDoc: InternalDoc;
    newDoc: AutomergeTypes.Doc<MindooDocPayload>;
    now: number;
    changeBytesList?: Uint8Array[];
    headsBeforeChange?: string[];
    useCustomKey: boolean;
    signingKeyPair?: SigningKeyPair;
    signingKeyPassword?: string;
    successMessage: string;
    attachmentIds?: string[];
    bypassPrecheck?: boolean;
    recipients?: EntryRecipients;
    forceSnapshot?: boolean;
    batch?: ChangeBatch;
  }): Promise<void> {
    const {
      internalDoc,
      newDoc,
      now,
      changeBytesList,
      headsBeforeChange,
      useCustomKey,
      signingKeyPair,
      signingKeyPassword,
      successMessage,
      attachmentIds,
      bypassPrecheck,
      recipients,
    } = options;
    const docId = internalDoc.id;
    if (!options.batch) await this.assertCurrentSealedAccess(internalDoc);
    const resolvedChangeBytesList =
      changeBytesList ??
      (headsBeforeChange
        ? Automerge.getChangesSince(
            newDoc,
            headsBeforeChange as AutomergeTypes.Heads,
          )
        : []);
    if (resolvedChangeBytesList.length === 0) {
      throw new Error("No Automerge changes to persist");
    }

    const signerPublicKey = await this.resolveSignerPublicKey(
      useCustomKey ? signingKeyPair : undefined,
    );
    await this.assertBuiltinWriteAllowed(
      "doc_change",
      signerPublicKey,
      this.usernameHashFromInternalDoc(internalDoc),
      docId,
    );

    // Signed snapshot of the document's attachments after this change, computed
    // once from the resulting document state so EVERY change path (changeDoc,
    // text patches, merges, ...) carries it consistently on each produced entry.
    const attachmentRefs = this.collectAttachmentRefs(newDoc);

    const entries: StoreEntry[] = [];
    // The dependencies of the first change ARE the heads the change was computed
    // from, i.e. the document's "before" state for the write precheck below.
    let headsBeforeFirstChange: AutomergeTypes.Heads | undefined;
    for (let index = 0; index < resolvedChangeBytesList.length; index += 1) {
      const changeBytes = resolvedChangeBytesList[index];
      const entry = await this.buildDocChangeStoreEntry({
        internalDoc,
        changeBytes,
        now,
        useCustomKey,
        signingKeyPair,
        signingKeyPassword,
        attachmentIds: index === 0 ? attachmentIds : undefined,
        // The full attachment snapshot describes the document's resulting state,
        // so it goes on every produced entry (unlike the add-only attachmentIds).
        attachmentRefs,
        recipients: index === 0 ? recipients : undefined,
      });
      entries.push(entry);
      const decodedChange = Automerge.decodeChange(changeBytes);
      if (index === 0) {
        headsBeforeFirstChange = decodedChange.deps as AutomergeTypes.Heads;
      }
      this.registerAutomergeHashMapping(docId, decodedChange.hash, entry.id);
    }

    // Client-side write-policy precheck (docs/accesscontrol.md §9). Throws
    // AccessDeniedError when denied.
    {
      const signerKey = useCustomKey
        ? signingKeyPair!.publicKey
        : (await this.tenant.getCurrentUserId()).userSigningPublicKey;
      await this.assertWriteAllowed({
        op: "doc_change",
        signerKey,
        isAuthor: await this.resolveIsAuthor(
          docId,
          signerKey,
          Number.MAX_SAFE_INTEGER,
        ),
        bypass: bypassPrecheck,
        getBeforeDoc: () =>
          this.convertAutomergeToJS(
            this.docAtHeads(internalDoc, newDoc, headsBeforeFirstChange),
          ) as unknown as Record<string, unknown>,
        getAfterDoc: () =>
          this.convertAutomergeToJS(newDoc) as unknown as Record<
            string,
            unknown
          >,
      });
    }

    if (options.batch) {
      // A later change of the same document in this part builds on this one.
      internalDoc.doc = newDoc;
      options.batch.changes.push({
        fork: internalDoc,
        entries,
        changeBytes: resolvedChangeBytesList,
        now,
        recipients,
        signingKeyPair,
        signingKeyPassword,
      });
      for (const entry of entries) options.batch.bytes += entry.encryptedData.byteLength;
      return;
    }

    await this.putLocalEntries(entries);

    internalDoc.doc = newDoc;
    internalDoc.lastModified = now;
    this.noteOwnEntriesForWitness(internalDoc, entries);
    await this.storeCachedDocument(internalDoc);
    // Force the changeSeq bump: new change entries were just written, so the
    // changefeed must re-emit the doc even when `lastModified` collides with
    // the previous change in the same millisecond.
    this.updateIndex(
      docId,
      internalDoc.lastModified,
      internalDoc.isDeleted,
      internalDoc.decryptionKeyId,
      "visible",
      internalDoc.awaitingWitness,
      internalDoc.witnessed,
      true,
    );
    this.prepareSummaryEntry(internalDoc);
    if (recipients) {
      internalDoc.sealedRecipients = recipients;
    }
    this.markDocDirty(docId);

    this.logger.info(`Document ${docId} ${successMessage} successfully`);
    const createdByPublicKey = useCustomKey
      ? signingKeyPair?.publicKey
      : (await this.tenant.getCurrentUserId()).userSigningPublicKey;
    await this.maybeWriteSnapshotForDocument(
      internalDoc,
      useCustomKey
        ? {
            signingKeyPair,
            signingKeyPassword,
            createdByPublicKey: createdByPublicKey ?? "",
            force: options.forceSnapshot,
          }
        : { createdByPublicKey: createdByPublicKey ?? "", force: options.forceSnapshot },
    );
  }

  /** Witness flags of a document after `entries` were written for it here. */
  private noteOwnEntriesForWitness(internalDoc: InternalDoc, entries: StoreEntry[]): void {
    // The change entries just written are versioned and un-witnessed, so the
    // document is awaiting witness (until pushed + stamped with a receipt).
    internalDoc.awaitingWitness =
      entries.some(isProvisional) || (internalDoc.awaitingWitness ?? false);
    // `versioned` is sticky: any versioned entry (new or already reflected by a
    // prior awaiting/witnessed flag) keeps the doc in the witness-aware era.
    const versioned =
      entries.some(isVersioned) ||
      internalDoc.awaitingWitness ||
      (internalDoc.witnessed ?? false);
    internalDoc.witnessed = versioned && !internalDoc.awaitingWitness;
  }

  async changeDocs(
    docIds: string[],
    changeFunc: (doc: MindooDoc, index: number) => void | Promise<void>,
    options: BulkChangeOptions = {},
  ): Promise<BulkChangeResult> {
    return this.runBulkChange("changeDocs", docIds, options.batchSize, (docId, index, batch) =>
      this.changeDocInternal(
        { getId: () => docId } as MindooDoc,
        (doc) => changeFunc(doc, index),
        options.signingKeyPair,
        options.signingKeyPassword,
        options.bypassAccessControlPrecheck,
        undefined,
        undefined,
        options.attribution,
        batch,
      ),
    );
  }

  async undeleteDocuments(
    docIds: string[],
    options: BulkUndeleteOptions = {},
  ): Promise<BulkChangeResult> {
    const { signingKeyPair, signingKeyPassword } = options;
    const changeMessage = encodeChangeAttribution(options.attribution);
    return this.runBulkChange("undeleteDocuments", docIds, options.batchSize, async (docId, _index, batch) => {
      const fork = await this.forkForBatch(docId, batch);
      await this.assertLifecycleMutationAllowed(
        "doc_undelete",
        signingKeyPair,
        signingKeyPassword,
        this.usernameHashFromInternalDoc(fork),
        docId,
      );
      if (!fork.isDeleted) return false;
      const { newDoc, now, fullEntry, automergeHash, entryId } = await this.prepareLifecycleEntry(
        fork,
        "doc_undelete",
        signingKeyPair,
        signingKeyPassword,
        options.bypassAccessControlPrecheck,
        changeMessage,
      );
      this.registerAutomergeHashMapping(docId, automergeHash, entryId);
      fork.doc = newDoc;
      fork.isDeleted = false;
      batch.changes.push({
        fork,
        entries: [fullEntry],
        changeBytes: [Automerge.getLastLocalChange(newDoc)!],
        now,
        signingKeyPair,
        signingKeyPassword,
      });
      batch.bytes += fullEntry.encryptedData.byteLength;
    }, true);
  }

  /**
   * Runs `prepare` for every id and writes the prepared changes in parts, see
   * {@link MindooDB.changeDocs}. `prepare` returns false for a document that
   * needs no change.
   */
  private async runBulkChange(
    operation: string,
    docIds: string[],
    batchSize: number | undefined,
    prepare: (docId: string, index: number, batch: ChangeBatch) => Promise<void | false>,
    undelete = false,
  ): Promise<BulkChangeResult> {
    this.assertWritable(operation);
    for (const docId of docIds) this.assertDraftMayWrite(docId);
    const maxDocs = Math.max(1, Math.floor(batchSize ?? DEFAULT_BULK_CHANGE_DOCS));
    const changed = new Set<string>();
    const skipped = new Set<string>();
    const skippedIds = () => [...new Set(docIds.filter((docId) => skipped.has(docId) && !changed.has(docId)))];
    const position = new Map<string, number>();
    docIds.forEach((docId, index) => {
      if (!position.has(docId)) position.set(docId, index);
    });

    let next = 0;
    while (next < docIds.length) {
      const batch: ChangeBatch = { forks: new Map(), changes: [], bytes: 0, uploads: [], undelete };
      const end = Math.min(docIds.length, next + maxDocs);
      // An id that occurs again waits for its earlier change.
      const running = new Map<string, Promise<unknown>>();
      try {
        // Loading, encrypting and signing mostly wait, so several documents
        // are prepared at a time (as in deleteDocuments).
        let failed = false;
        const results = await Promise.allSettled(
          Array.from({ length: Math.min(BULK_CHANGE_CONCURRENCY, end - next) }, async () => {
            while (!failed && next < end && batch.bytes < BULK_CHANGE_BYTES) {
              const index = next++;
              const docId = docIds[index];
              const run = (running.get(docId) ?? Promise.resolve()).then(() => prepare(docId, index, batch));
              running.set(docId, run.catch(() => undefined));
              try {
                if ((await run) === false) skipped.add(docId);
              } catch (error) {
                if (this.isSkippedInBulk(error, docId)) {
                  skipped.add(docId);
                } else {
                  failed = true;
                  throw error;
                }
              }
            }
          }),
        );
        for (const result of results) {
          if (result.status === "rejected") throw result.reason;
        }
        // Prepared in any order, written in the given one.
        batch.changes.sort((a, b) => position.get(a.fork.id)! - position.get(b.fork.id)!);
        await this.commitChangeBatch(batch, changed, skipped);
      } catch (error) {
        await Promise.all(
          batch.uploads.map((upload) => this.cleanupIncompleteAttachmentUpload(upload.docId, upload.attachmentId)),
        );
        if (changed.size === 0) throw error;
        throw new BulkChangeError(error, [...changed], skippedIds());
      }
    }
    this.logger.info(`${operation}: changed ${changed.size} documents, skipped ${skipped.size}`);
    return { changed: [...changed], skipped: skippedIds() };
  }

  /** Whether `error` means that this very document is missing, deleted or not readable. */
  private isSkippedInBulk(error: unknown, docId: string): boolean {
    return isDocumentMissingError(error) && (error as { docId?: string }).docId === docId;
  }

  /** The working copy of a document for `batch`, after the checks a change starts with. */
  private async forkForBatch(docId: string, batch: ChangeBatch): Promise<InternalDoc> {
    const existing = batch.forks.get(docId);
    if (existing) return existing.doc;
    const seqBeforeLoad = this.index.get(docId)?.changeSeq;
    const loaded = await this.loadDocumentInternal(docId);
    if (!loaded) throw new DocumentNotFoundError(docId);
    if (loaded.isDeleted && !batch.undelete) throw new DocumentDeletedError(docId);
    await this.assertCurrentSealedAccess(loaded);
    // The number says which state was copied. Of a document that is not cached
    // any more only the one from before the load is certain.
    const cached = this.docCache.get(docId);
    const current = cached ?? loaded;
    if (current.isDeleted && !batch.undelete) throw new DocumentDeletedError(docId);
    const doc: InternalDoc = { ...current, doc: Automerge.clone(current.doc) };
    batch.forks.set(docId, { doc, changeSeq: cached ? this.index.get(docId)?.changeSeq : seqBeforeLoad });
    return doc;
  }

  /**
   * Writes the prepared changes with one store write and brings them into the
   * cached documents, the index and the summary.
   */
  private async commitChangeBatch(
    batch: ChangeBatch,
    changed: Set<string>,
    skipped: Set<string>,
  ): Promise<void> {
    // Deleted (or brought back by someone else), or no longer readable, while
    // the part was prepared.
    const gone = new Set<string>();
    for (const [docId, { doc }] of batch.forks) {
      const entry = this.index.get(docId);
      const readable = !entry || (entry.isDeleted === batch.undelete && entry.accessState === "visible");
      if (!readable || !(await this.tenant.hasDecryptionKey(doc.decryptionKeyId))) gone.add(docId);
    }
    const changes = batch.changes.filter((change) => !gone.has(change.fork.id));
    for (const docId of gone) skipped.add(docId);
    if (gone.size > 0) {
      await Promise.all(
        batch.uploads
          .filter((upload) => gone.has(upload.docId))
          .map((upload) => this.cleanupIncompleteAttachmentUpload(upload.docId, upload.attachmentId)),
      );
      batch.uploads = batch.uploads.filter((upload) => !gone.has(upload.docId));
    }
    if (changes.length === 0) return;

    await this.putLocalEntries(changes.flatMap((change) => change.entries));
    // Durable from here on: what follows must not undo the uploads.
    const uploads = batch.uploads;
    batch.uploads = [];

    const byDoc = new Map<string, PreparedDocChange[]>();
    for (const change of changes) {
      changed.add(change.fork.id);
      const own = byDoc.get(change.fork.id);
      if (own) own.push(change);
      else byDoc.set(change.fork.id, [change]);
    }

    // Without an await up to the last document: one change event, and no
    // reader sees half of the part.
    const written: Array<{ internalDoc: InternalDoc; last: PreparedDocChange }> = [];
    for (const [docId, own] of byDoc) {
      const last = own[own.length - 1];
      const fork = batch.forks.get(docId)!;
      let internalDoc = this.docCache.get(docId);
      if (internalDoc) {
        // The cached document may have changed since it was copied.
        const cached = internalDoc;
        const bytes = own.flatMap((change) => change.changeBytes);
        cached.doc = this.runChangeWithOutdatedDocRecovery(
          cached,
          (doc) => Automerge.applyChanges(doc, bytes)[0],
        );
        cached.lastModified = Math.max(cached.lastModified, last.now);
        if (batch.undelete) cached.isDeleted = false;
      } else if (this.index.get(docId)?.changeSeq === fork.changeSeq) {
        internalDoc = fork.doc;
        internalDoc.lastModified = last.now;
      } else {
        // Changed and evicted meanwhile. The store has both changes, and the
        // new number makes the next read apply this one to its L2 record.
        const entry = this.index.get(docId)!;
        this.updateIndex(
          docId, Math.max(entry.lastModified, last.now), entry.isDeleted && !batch.undelete, entry.decryptionKeyId,
          "visible", entry.awaitingWitness, entry.witnessed, true,
        );
        continue;
      }
      this.noteOwnEntriesForWitness(internalDoc, own.flatMap((change) => change.entries));
      if (last.recipients) internalDoc.sealedRecipients = last.recipients;
      this.touchCachedDocument(docId, internalDoc);
      this.updateIndex(
        docId,
        internalDoc.lastModified,
        internalDoc.isDeleted,
        internalDoc.decryptionKeyId,
        "visible",
        internalDoc.awaitingWitness,
        internalDoc.witnessed,
        true,
      );
      this.prepareSummaryEntry(internalDoc);
      this.markDocDirty(docId);
      written.push({ internalDoc, last });
    }

    const user = (await this.tenant.getCurrentUserId()).userSigningPublicKey;
    // Like undeleteDocument, a bulk undelete writes no snapshots.
    for (const { internalDoc, last } of batch.undelete ? [] : written) {
      await this.maybeWriteSnapshotForDocument(internalDoc, {
        signingKeyPair: last.signingKeyPair,
        signingKeyPassword: last.signingKeyPassword,
        createdByPublicKey: last.signingKeyPair?.publicKey ?? user,
      });
    }
    await this.evictCachedDocsIfNeeded();
    await Promise.all(uploads.map((upload) => this.clearPendingAttachmentUploadLedger(upload.attachmentId)));
  }

  private async buildDocChangeStoreEntry(options: {
    internalDoc: InternalDoc;
    changeBytes: Uint8Array;
    now: number;
    useCustomKey: boolean;
    signingKeyPair?: SigningKeyPair;
    signingKeyPassword?: string;
    attachmentIds?: string[];
    attachmentRefs?: StoreEntryAttachmentRef[];
    recipients?: EntryRecipients;
  }): Promise<StoreEntry> {
    const {
      internalDoc,
      changeBytes,
      now,
      useCustomKey,
      signingKeyPair,
      signingKeyPassword,
      attachmentIds,
      attachmentRefs,
      recipients,
    } = options;
    const docId = internalDoc.id;
    this.logger.debug(`Got change bytes: ${changeBytes.length} bytes`);

    const decodedChange = Automerge.decodeChange(changeBytes);
    const automergeHash = decodedChange.hash;
    const automergeDepHashes = decodedChange.deps || [];
    const encryptedPayload = await this.tenant.encryptPayload(
      changeBytes,
      internalDoc.decryptionKeyId,
    );
    const contentHash = await computeContentHash(
      encryptedPayload,
      this.getSubtle(),
    );
    const entryId = await generateDocEntryId(
      docId,
      automergeHash,
      automergeDepHashes,
      this.getSubtle(),
    );
    this.logger.debug(`Generated entry ID for change: ${entryId}`);
    const dependencyIds = await this.ensureAutomergeDepsResolved(
      docId,
      automergeDepHashes,
    );

    let signature: Uint8Array;
    let createdByPublicKey: string;
    if (useCustomKey) {
      if (!signingKeyPair || !signingKeyPassword) {
        throw new Error(
          "Custom signing requires both signingKeyPair and signingKeyPassword",
        );
      }
      signature = await this.tenant.signPayloadWithKey(
        encryptedPayload,
        signingKeyPair,
        signingKeyPassword,
      );
      createdByPublicKey = signingKeyPair.publicKey;
    } else {
      const currentUser = await this.tenant.getCurrentUserId();
      signature = await this.tenant.signPayload(encryptedPayload);
      createdByPublicKey = currentUser.userSigningPublicKey;
    }

    const entryMetadata: StoreEntryMetadata = {
      entryType: "doc_change",
      id: entryId,
      contentHash,
      docId,
      dependencyIds,
      createdAt: now,
      createdByPublicKey,
      decryptionKeyId: internalDoc.decryptionKeyId,
      signature,
      originalSize: changeBytes.length,
      encryptedSize: encryptedPayload.length,
      attachmentIds:
        attachmentIds && attachmentIds.length > 0 ? attachmentIds : undefined,
      attachmentRefs:
        attachmentRefs && attachmentRefs.length > 0
          ? attachmentRefs
          : undefined,
      recipients,
      entryVersion: CURRENT_STORE_ENTRY_VERSION,
    };
    // Bind the metadata with the author signature (audit finding #5).
    entryMetadata.metadataSignature = await this.computeEntryMetadataSignature(
      entryMetadata,
      useCustomKey ? { signingKeyPair, signingKeyPassword } : undefined,
    );
    return {
      ...entryMetadata,
      encryptedData: encryptedPayload,
    };
  }

  /**
   * Best-effort snapshot scheduling and writing.
   * A snapshot is written only when enough replay history has accumulated and
   * a cooldown window has elapsed, to avoid snapshot churn on hot documents.
   */
  private async maybeWriteSnapshotForDocument(
    internalDoc: InternalDoc,
    options: {
      signingKeyPair?: SigningKeyPair;
      signingKeyPassword?: string;
      createdByPublicKey: string;
      /** Skip the change-count and cooldown thresholds. */
      force?: boolean;
    },
  ): Promise<void> {
    const docId = internalDoc.id;
    try {
      // Cheap pre-filter: while the in-memory write counter says the doc is
      // still below the snapshot threshold, skip the metadata scan entirely.
      // An absent counter (first write this session) forces one scan to learn
      // the real backlog, after which the counter tracks it incrementally.
      const knownWrites = this.writesSinceSnapshotCheck.get(docId);
      if (knownWrites !== undefined && !options.force) {
        const writes = knownWrites + 1;
        if (writes < this.snapshotMinChanges) {
          this.writesSinceSnapshotCheck.set(docId, writes);
          return;
        }
      }

      if (knownWrites === undefined && !options.force && typeof Automerge.stats === "function") {
        // No more entries than changes: a short history needs no scan either.
        const { numChanges } = Automerge.stats(internalDoc.doc);
        if (numChanges < this.snapshotMinChanges) {
          this.writesSinceSnapshotCheck.set(docId, numChanges);
          return;
        }
      }

      const allMetadata = await this.scanAllMetadata(this.store, { docId });
      const replayEntries = allMetadata.filter((em) =>
        this.isDocumentReplayEntry(em),
      );
      const snapshots = allMetadata
        .filter((em) => em.entryType === "doc_snapshot")
        .sort((a, b) => b.createdAt - a.createdAt);
      const latestSnapshot = snapshots[0] || null;
      const latestSnapshotAt = latestSnapshot?.createdAt ?? 0;
      const changesSinceSnapshot = replayEntries.filter(
        (em) => em.createdAt > latestSnapshotAt,
      ).length;
      this.writesSinceSnapshotCheck.set(docId, changesSinceSnapshot);
      if (changesSinceSnapshot < this.snapshotMinChanges && !options.force) {
        return;
      }
      if (
        !options.force &&
        latestSnapshot &&
        Date.now() - latestSnapshot.createdAt < this.snapshotCooldownMs
      ) {
        return;
      }

      const headHashes = Automerge.getHeads(internalDoc.doc);
      const headEntryIds = await this.ensureAutomergeDepsResolved(
        docId,
        headHashes,
      );
      const snapshotBytes = Automerge.save(internalDoc.doc);
      const encryptedPayload = await this.tenant.encryptPayload(
        snapshotBytes,
        internalDoc.decryptionKeyId,
      );
      const contentHash = await computeContentHash(
        encryptedPayload,
        this.getSubtle(),
      );
      const pseudoSnapshotHash = `snapshot-${generateRandomUuid()}`;
      const entryId = await generateDocEntryId(
        docId,
        pseudoSnapshotHash,
        headHashes,
        this.getSubtle(),
      );

      let signature: Uint8Array;
      if (options.signingKeyPair && options.signingKeyPassword) {
        signature = await this.tenant.signPayloadWithKey(
          encryptedPayload,
          options.signingKeyPair,
          options.signingKeyPassword,
        );
      } else {
        signature = await this.tenant.signPayload(encryptedPayload);
      }

      // Carry the live attachment snapshot so the referenced set survives history
      // compaction (a snapshot may be the only entry a peer retains for the doc).
      const snapshotAttachmentRefs = this.collectAttachmentRefs(
        internalDoc.doc,
      );

      const snapshotEntry: StoreEntry = {
        entryType: "doc_snapshot",
        id: entryId,
        contentHash,
        docId,
        dependencyIds: headEntryIds,
        createdAt: semanticNow(),
        createdByPublicKey: options.createdByPublicKey,
        decryptionKeyId: internalDoc.decryptionKeyId,
        snapshotHeadHashes: headHashes,
        snapshotHeadEntryIds: headEntryIds,
        signature,
        originalSize: snapshotBytes.length,
        encryptedSize: encryptedPayload.length,
        attachmentRefs:
          snapshotAttachmentRefs.length > 0
            ? snapshotAttachmentRefs
            : undefined,
        encryptedData: encryptedPayload,
      };
      // Bind the metadata with the author signature (audit finding #5).
      snapshotEntry.metadataSignature =
        await this.computeEntryMetadataSignature(
          snapshotEntry,
          options.signingKeyPair && options.signingKeyPassword
            ? {
                signingKeyPair: options.signingKeyPair,
                signingKeyPassword: options.signingKeyPassword,
              }
            : undefined,
        );

      await this.putLocalEntries([snapshotEntry]);
      this.writesSinceSnapshotCheck.set(docId, 0);
      this.logger.debug(
        `Created snapshot for document ${docId} with ${headHashes.length} heads and ${changesSinceSnapshot} changes since previous snapshot`,
      );
    } catch (error) {
      this.logger.warn(
        `Failed to create snapshot for document ${docId}, continuing without snapshot`,
        error,
      );
    }
  }

  /**
   * Load entries for a materialization, serving whatever
   * {@link materializationEntryBuffer} already holds and fetching the rest.
   * Results keep the requested id order.
   */
  private async fetchEntries(ids: string[]): Promise<StoreEntry[]> {
    const buffer = this.materializationEntryBuffer;
    if (!buffer || buffer.size === 0 || ids.length === 0) {
      return this.store.getEntries(ids);
    }
    const missingIds = ids.filter((id) => !buffer.has(id));
    const fetched =
      missingIds.length > 0 ? await this.store.getEntries(missingIds) : [];
    const fetchedById = new Map(fetched.map((entry) => [entry.id, entry]));
    const result: StoreEntry[] = [];
    for (const id of ids) {
      const entry = buffer.get(id) ?? fetchedById.get(id);
      if (entry) {
        result.push(entry);
      }
    }
    return result;
  }

  /**
   * Fetch one page of a batched prefetch: waits out a rate limit, and splits
   * the page when the server rejects it as too large. The estimate that built
   * the page comes from `encryptedSize` metadata, so it can be wrong about
   * the framing overhead — halving is cheaper than guessing conservatively.
   */
  private async fetchEntryPage(ids: string[]): Promise<StoreEntry[]> {
    try {
      return await this.withRateLimitBackoff("entry prefetch", () =>
        this.store.getEntries(ids),
      );
    } catch (error) {
      if (
        networkErrorType(error) !== NetworkErrorType.PAYLOAD_TOO_LARGE ||
        ids.length <= 1
      ) {
        throw error;
      }
      const half = Math.ceil(ids.length / 2);
      this.logger.debug(
        `Entry prefetch page of ${ids.length} rejected as too large; splitting`,
      );
      return [
        ...(await this.fetchEntryPage(ids.slice(0, half))),
        ...(await this.fetchEntryPage(ids.slice(half))),
      ];
    }
  }

  /**
   * Fetch the entries a window of documents will need in a few large calls
   * instead of two or three per document. On a network-backed store that is
   * the difference between tens of requests and tens of thousands for a cold
   * pass over the changefeed.
   *
   * Plans locally from the metadata the sync walk retained
   * ({@link scannedEntryMetadata}); documents without retained metadata are
   * left out of the batch and materialize on their own. Pages are bounded by
   * encrypted payload bytes so peak memory stays predictable.
   *
   * Returns the buffer instead of installing it, so the caller controls its
   * lifetime.
   */
  private async prefetchEntriesForDocuments(
    docIds: string[],
  ): Promise<Map<string, StoreEntry> | null> {
    const wantedSizes = new Map<string, number>();
    for (const docId of docIds) {
      const metadata = this.peekScannedEntryMetadata(docId);
      if (!metadata) {
        continue;
      }
      const plan = computeDocumentMaterializationPlan(docId, metadata);
      const sizeById = new Map(
        metadata.map((entry) => [entry.id, entry.encryptedSize ?? 0]),
      );
      const planned = plan.snapshotEntryId
        ? [plan.snapshotEntryId, ...plan.entryIdsToApply]
        : plan.entryIdsToApply;
      for (const id of planned) {
        if (!wantedSizes.has(id)) {
          wantedSizes.set(id, sizeById.get(id) ?? 0);
        }
      }
    }
    if (wantedSizes.size === 0) {
      return null;
    }

    const buffer = new Map<string, StoreEntry>();
    let page: string[] = [];
    let pageBytes = 0;
    const flushPage = async (): Promise<void> => {
      if (page.length === 0) {
        return;
      }
      for (const entry of await this.fetchEntryPage(page)) {
        buffer.set(entry.id, entry);
      }
      page = [];
      pageBytes = 0;
    };
    for (const [id, size] of wantedSizes) {
      // A single oversized entry still gets its own page: the budget bounds
      // a batch, never one document.
      if (
        page.length > 0 &&
        (pageBytes + size > MATERIALIZATION_PREFETCH_PAGE_BYTES ||
          page.length >= MATERIALIZATION_PREFETCH_MAX_IDS)
      ) {
        await flushPage();
      }
      page.push(id);
      pageBytes += size;
    }
    await flushPage();
    return buffer;
  }

  /**
   * Fetch the L2 records of a prefetch window in one batched read instead
   * of one cache-store round trip per document. Only documents that may
   * have a record are asked for (see {@link l2RecordsTracked}); the results
   * are consumed by {@link tryLoadFromL2}. Best effort: on failure the
   * loads fall back to their own reads.
   */
  private async prefetchL2Records(docIds: string[]): Promise<string[]> {
    const store = this.cacheManager?.getStore() ?? null;
    if (!store) {
      return [];
    }
    const wanted = docIds.filter(
      (docId) =>
        !this.l2Prefetched.has(docId) &&
        (!this.l2RecordsTracked || this.l2RecordChangeSeqs.has(docId)),
    );
    if (wanted.length === 0) {
      return [];
    }
    const prefix = this.getCachePrefix();
    try {
      const records = await store.getMany(
        "doc",
        wanted.map((docId) => `${prefix}/${docId}`),
      );
      wanted.forEach((docId, i) => this.l2Prefetched.set(docId, records[i] ?? null));
      return wanted;
    } catch (err) {
      this.logger.warn(`Batched L2 read for a prefetch window failed:`, err);
      return [];
    }
  }

  /**
   * Materialize a window of upcoming documents so iteration reads them from
   * the cache instead of the store.
   *
   * Called after every yielded document, so it must be cheap when the runway
   * ahead is still full: `lookahead.reader` is a second reader walking ahead
   * of the iteration, and a call that still has half a window of runway left
   * returns without touching the store. Without that check the
   * pass issues a fetch per yielded document, and — because each call would
   * scan past the cached documents to find a full window of uncached ones —
   * it also runs unboundedly ahead of the cursor, materializing the whole
   * changefeed tail and evicting it from L1 before iteration arrives.
   *
   * Returns the number of documents prefetched.
   */
  /** Bulk passes may materialize in workers outside the builtin databases (their load rules need the directory). */
  private bulkMaterializationAllowed(): boolean {
    const dbId = this.store.getId();
    return (
      !this._isAdminOnlyDb &&
      dbId !== DIRECTORY_DB_ID &&
      dbId !== USER_DIRECTORY_DB_ID &&
      dbId !== JOIN_REQUESTS_DB_ID
    );
  }

  /**
   * The worker task for one document of a bulk pass, or `null` when it has
   * to be loaded the usual way: cached already, sealed without a key, an
   * author the directory does not trust (yet), an entry the builtin rules
   * would skip, missing entries. Decides in this thread everything that
   * needs the store, the directory or the KeyBag, like the fast path of
   * loadDocumentUncoalesced.
   */
  private async buildMaterializeTask(
    docId: string,
    bulk: BulkExtraction,
    trustedAuthors: Map<string, boolean>,
  ): Promise<{ task: MaterializeTask; entries: StoreEntry[]; snapshot: StoreEntry | null } | null> {
    if (this.docCache.has(docId) || this.l2Prefetched.get(docId)) return null;
    const allEntryMetadata = this.peekScannedEntryMetadata(docId) ?? (await this.scanAllMetadata(this.store, { docId }));
    if (allEntryMetadata.length === 0) return null;
    const loadKeyId =
      allEntryMetadata.find((em) => em.entryType === "doc_create")?.decryptionKeyId ?? allEntryMetadata[0].decryptionKeyId;
    await this.ingestSealed(loadKeyId, allEntryMetadata);
    if (isSealedKeyId(loadKeyId) && !(await this.tenant.hasDecryptionKey(loadKeyId))) return null;

    const plan = computeDocumentMaterializationPlan(docId, allEntryMetadata);
    const ids = [...(plan.snapshotEntryId ? [plan.snapshotEntryId] : []), ...plan.entryIdsToApply];
    const stored = await this.fetchEntries(ids);
    const byId = new Map(stored.map((entry) => [entry.id, entry]));
    const snapshot = plan.snapshotEntryId ? byId.get(plan.snapshotEntryId) ?? null : null;
    if (plan.snapshotEntryId && !snapshot) return null;
    const entries: StoreEntry[] = [];
    for (const id of plan.entryIdsToApply) {
      const entry = byId.get(id);
      if (!entry) return null;
      entries.push(entry);
    }

    const toInput = async (entry: StoreEntry): Promise<MaterializeEntry | null> => {
      if (await this.shouldSkipLoadedEntryForBuiltin(entry)) return null;
      let trusted = trustedAuthors.get(entry.createdByPublicKey);
      if (trusted === undefined) {
        trusted = (await this.getOrImportPublicKey(entry.createdByPublicKey)) !== null;
        trustedAuthors.set(entry.createdByPublicKey, trusted);
      }
      if (!trusted) return null;
      const { encryptedData, ...meta } = entry;
      return { meta, data: encryptedData, requireMetadataSignature: await this.requiresMetadataSignature(entry) };
    };
    const snapshotInput = snapshot ? await toInput(snapshot) : undefined;
    if (snapshot && !snapshotInput) return null;
    const entryInputs: MaterializeEntry[] = [];
    for (const entry of entries) {
      const input = await toInput(entry);
      if (!input) return null;
      entryInputs.push(input);
    }

    const keys: Record<string, Uint8Array[]> = {};
    for (const keyId of new Set([...(snapshot ? [snapshot] : []), ...entries].map((e) => e.decryptionKeyId))) {
      const versions = await this.tenant.getDecryptionKeyVersions(keyId);
      if (versions.length === 0) return null;
      keys[keyId] = versions;
    }
    return {
      task: {
        docId,
        ...(snapshotInput ? { snapshot: snapshotInput } : {}),
        entries: entryInputs,
        keys,
        ...(bulk.summary ? { summary: bulk.summary } : {}),
        ...(bulk.fulltext ? { fulltext: bulk.fulltext } : {}),
        loadBudget: getDocumentLoadBudget(),
      },
      entries,
      snapshot,
    };
  }

  /**
   * Materializes a prefetch window of a bulk pass in the tenant's
   * materialization pool: the summary fields come back, the documents are
   * not loaded in this thread (and not cached, like the scan loads of an index
   * build). Returns the documents that still have to be loaded here.
   */
  private async materializeWindowInPool(
    docIds: string[],
    changeSeqs: Map<string, number>,
    bulk: BulkExtraction,
  ): Promise<string[]> {
    const pool = this.tenant.getMaterializationPool();
    if (!pool || docIds.length < BULK_MATERIALIZE_MIN_DOCS || (await this.isAclEnforced())) return docIds;
    const trustedAuthors = new Map<string, boolean>();
    const built: Array<{ docId: string; task: MaterializeTask; entries: StoreEntry[]; snapshot: StoreEntry | null }> = [];
    const rest: string[] = [];
    // All documents of the window at once: with an asynchronous store
    // (IndexedDB) the per-document reads would otherwise wait one after the
    // other, and the workers with them.
    const prepared: Array<Awaited<ReturnType<BaseMindooDB["buildMaterializeTask"]>>> = new Array(docIds.length).fill(null);
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(BULK_PREPARE_CONCURRENCY, docIds.length) }, async () => {
        while (next < docIds.length) {
          const index = next++;
          const docId = docIds[index];
          if (docId === DB_SETUP_DOC_ID) continue;
          prepared[index] = await this.buildMaterializeTask(docId, bulk, trustedAuthors).catch(() => null);
        }
      }),
    );
    docIds.forEach((docId, index) => {
      const task = prepared[index];
      if (task) built.push({ docId, ...task });
      else rest.push(docId);
    });
    if (built.length === 0) return rest;
    // Not awaited: the iteration goes on with the documents before this
    // window while the workers run, and waits per document (bulk.pending).
    // Documents the pool cannot do are loaded on demand when it gets there.
    const running = pool
      .run(built.map((item) => item.task))
      .then((results) => this.applyPoolResults(built, results, changeSeqs, bulk))
      .catch((err) => {
        this.logger.warn(`Materialization pool failed for a window:`, err);
      });
    for (const item of built) bulk.pending.set(item.docId, running);
    return rest;
  }

  private applyPoolResults(
    built: Array<{ docId: string; entries: StoreEntry[]; snapshot: StoreEntry | null }>,
    results: MaterializeResult[],
    changeSeqs: Map<string, number>,
    bulk: BulkExtraction,
  ): void {
    results.forEach((result, index) => {
      const item = built[index];
      if (!result || !result.ok || result.fulltextNeedsDocument) {
        return;
      }
      for (const id of result.invalidEntryIds) {
        this.logger.warn(`Invalid signature for entry ${id}, skipping`);
      }
      if (item.snapshot) this.registerSnapshotHeadHashMappings(item.snapshot);
      for (const id of result.appliedEntryIds) {
        const parsed = parseDocEntryId(id);
        if (parsed) this.registerAutomergeHashMapping(item.docId, parsed.automergeHash, id);
      }
      this.takeScannedEntryMetadata(item.docId);
      const lastEntry = item.entries.length > 0 ? item.entries[item.entries.length - 1] : null;
      const allMeta = [...(item.snapshot ? [item.snapshot] : []), ...item.entries];
      const createEntry = allMeta.find((entry) => entry.entryType === "doc_create");
      const changeSeq = changeSeqs.get(item.docId) ?? 0;
      if (bulk.fulltext) {
        bulk.results.set(item.docId, {
          changeSeq,
          value: { fields: result.fulltextFields ?? {}, attachmentText: result.attachmentText ?? null, vectors: result.vectors ?? [] },
        });
        return;
      }
      bulk.results.set(item.docId, {
        changeSeq,
        value: {
          changeSeq,
          fields: result.summaryFields ?? {},
          lastModified: result.payloadLastModified || (lastEntry ? lastEntry.createdAt : semanticNow()),
          decryptionKeyId: createEntry ? createEntry.decryptionKeyId : this.index.get(item.docId)?.decryptionKeyId ?? "default",
        },
      });
    });
  }

  private async prefetchIterationWindow(
    iteration: ChangefeedReader<DocumentIndexEntry>,
    lookahead: { reader: ChangefeedReader<DocumentIndexEntry> | null },
    idPrefix?: readonly string[],
    persist: boolean = true,
    preparedDocument?: (docId: string, changeSeq: number) => unknown,
    bulk?: BulkExtraction,
    docFilter?: (docId: string) => boolean,
  ): Promise<number> {
    const windowSize =
      bulk && this.iteratePrefetchWindowDocs > 0
        ? Math.max(this.iteratePrefetchWindowDocs, BULK_PREFETCH_WINDOW_DOCS)
        : this.iteratePrefetchWindowDocs;
    if (windowSize <= 0) {
      return 0;
    }

    let ahead = lookahead.reader;
    if (!ahead || ahead.consumed < iteration.consumed) {
      ahead = lookahead.reader = iteration.fork();
    }
    if (ahead.consumed - iteration.consumed >= Math.ceil(windowSize / 2)) {
      // Enough runway left; refilling now would trade one batched fetch per
      // window for one per document.
      return 0;
    }

    const docIds: string[] = [];
    const changeSeqs = new Map<string, number>();
    const seen = new Set<string>();
    // Look ahead a bounded number of uncached docs so iteration does not
    // materialize the entire remaining changefeed tail up front.
    while (docIds.length < windowSize) {
      const entry = ahead.next();
      if (!entry) {
        break;
      }
      // Skip docs that iterateChangesSince will emit as lightweight
      // tombstones anyway: inaccessible docs are never materialized, and
      // deleted docs are yielded without body materialization.
      if (entry.accessState === "inaccessible" || entry.isDeleted) {
        continue;
      }
      // Don't prefetch bodies the prefix-filtered iteration will never yield.
      if (idPrefix && !matchesAnyDocIdPrefix(entry.docId, idPrefix)) {
        continue;
      }
      if (docFilter && !docFilter(entry.docId)) {
        continue;
      }
      const docId = entry.docId;
      if (seen.has(docId) || this.docCache.has(docId) || bulk?.pending.has(docId) || bulk?.results.has(docId)) {
        continue;
      }
      // The iteration will not load documents its caller already prepared.
      if (preparedDocument?.(docId, entry.changeSeq) !== undefined) {
        continue;
      }
      seen.add(docId);
      docIds.push(docId);
      changeSeqs.set(docId, entry.changeSeq);
    }

    if (docIds.length === 0) {
      return 0;
    }

    // Prefetch is opportunistic: iteration can still fall back to on-demand
    // loads, so individual prefetch failures are logged and ignored here.
    // The same holds for the batched entry fetch — a failure there just means
    // the loads below go to the store themselves.
    try {
      // Documents the sync walk did not process have no retained metadata, so
      // they would each scan the store on their own and the batch below would
      // have nothing to plan from. A window full of them means a bulk pass is
      // under way (a warm open with a cold document cache); one store-wide
      // scan covers all of it.
      const uncoveredDocs = docIds.filter(
        (docId) => !this.peekScannedEntryMetadata(docId),
      ).length;
      if (uncoveredDocs >= METADATA_WARMUP_MIN_UNCOVERED_DOCS) {
        await this.warmScannedEntryMetadataFromStore();
      }
      this.materializationEntryBuffer =
        await this.prefetchEntriesForDocuments(docIds);
    } catch (err) {
      this.logger.warn(
        `Failed to batch-fetch entries for prefetch window:`,
        err,
      );
      this.materializationEntryBuffer = null;
    }
    const prefetchedL2 = await this.prefetchL2Records(docIds);
    let toLoad = docIds;
    if (bulk) {
      try {
        toLoad = await this.materializeWindowInPool(docIds, changeSeqs, bulk);
      } catch (err) {
        this.logger.warn(`Materializing a prefetch window in workers failed:`, err);
      }
    }
    try {
      await Promise.all(
        toLoad.map((docId) =>
          this.loadDocumentInternal(docId, persist).catch((err) => {
            this.logger.warn(`Failed to prefetch document ${docId}:`, err);
            return null;
          }),
        ),
      );
    } finally {
      this.materializationEntryBuffer = null;
      // Records a load did not consume (shared or failed load) must not be
      // used by a later read: they may be outdated by then.
      for (const docId of prefetchedL2) {
        this.l2Prefetched.delete(docId);
      }
    }

    return docIds.length;
  }

  /**
   * The changefeed position a cursor continues after, or `null` to start at
   * the beginning.
   */
  private changefeedPositionForCursor(
    actualCursor: ProcessChangesCursor,
  ): { docId: string; changeSeq: number } | null {
    const cursorSeq =
      typeof actualCursor.changeSeq === "number" ? actualCursor.changeSeq : 0;
    // A cursor of another numbering, or one past every number this feed ever
    // handed out, cannot be placed: start over rather than skip documents.
    if (
      (actualCursor.feedEpoch !== undefined && actualCursor.feedEpoch !== this.changeFeedEpoch) ||
      cursorSeq >= this.nextChangeSeq ||
      cursorSeq <= 0
    ) {
      return null;
    }
    return { docId: actualCursor.docId ?? "", changeSeq: cursorSeq };
  }

  private resolveDagTimestamp(timestamp: DocumentDagAnalysisTimestamp): number {
    return timestamp === "now" ? semanticNow() : timestamp;
  }

  private previewChangeValue(value: unknown): string | null {
    if (value === undefined) {
      return null;
    }
    if (typeof value === "string") {
      return value.length > 80 ? `${value.slice(0, 77)}...` : value;
    }
    if (typeof value === "number" || typeof value === "boolean") {
      return String(value);
    }
    if (value === null) {
      return "null";
    }
    try {
      const serialized = JSON.stringify(value);
      if (!serialized) {
        return null;
      }
      return serialized.length > 80
        ? `${serialized.slice(0, 77)}...`
        : serialized;
    } catch {
      return String(value);
    }
  }

  /**
   * Materializes a single branch-local document state for a specific DAG head.
   *
   * This is the internal building block used by DAG inspection helpers when they
   * need the document exactly as that branch would have looked at `headEntryId`.
   */
  private async materializeBranchInternalDoc(
    docId: string,
    allEntryMetadata: StoreEntryMetadata[],
    headEntryId: string,
  ): Promise<InternalDoc | null> {
    const plan = computeBranchMaterializationPlan(
      docId,
      allEntryMetadata,
      headEntryId,
    );
    if (!plan) {
      return null;
    }
    const metadataById = new Map(
      allEntryMetadata.map((entry) => [entry.id, entry]),
    );
    const branchEntries = plan.branchEntryIds
      .map((entryId) => metadataById.get(entryId))
      .filter((entry): entry is StoreEntryMetadata => entry !== undefined);
    return this.materializeDocumentFromPlan(
      docId,
      allEntryMetadata,
      branchEntries,
      plan.snapshotEntryId,
      plan.entryIdsToApply,
      plan.headCreatedAt,
    );
  }

  /**
   * Converts an internal doc into a plain JS value that is safe to diff for UI summaries.
   *
   * Deleted or missing docs are normalized to `undefined` so the diff code can treat
   * creation/deletion as ordinary before/after transitions.
   */
  private getReadableDiffValueForDoc(internalDoc: InternalDoc | null): unknown {
    if (!internalDoc || internalDoc.isDeleted) {
      return undefined;
    }
    return this.wrapDocument(internalDoc).getData();
  }

  /**
   * Walks two plain JS values and records the changed field paths.
   *
   * Arrays are tracked by index first and later normalized to `[]` for display,
   * which keeps attachment-style changes readable in the DAG explorer.
   */
  private collectReadableDiffPaths(
    beforeValue: unknown,
    afterValue: unknown,
    basePath: string,
    results: Set<string>,
  ): void {
    if (Object.is(beforeValue, afterValue)) {
      return;
    }

    if (Array.isArray(beforeValue) || Array.isArray(afterValue)) {
      const beforeArray = Array.isArray(beforeValue) ? beforeValue : [];
      const afterArray = Array.isArray(afterValue) ? afterValue : [];
      const maxLength = Math.max(beforeArray.length, afterArray.length);
      if (maxLength === 0 && basePath) {
        results.add(basePath);
        return;
      }
      for (let index = 0; index < maxLength; index++) {
        this.collectReadableDiffPaths(
          beforeArray[index],
          afterArray[index],
          `${basePath}[${index}]`,
          results,
        );
      }
      return;
    }

    if (
      this.isPlainDiffObject(beforeValue) ||
      this.isPlainDiffObject(afterValue)
    ) {
      const beforeObject = this.isPlainDiffObject(beforeValue)
        ? beforeValue
        : {};
      const afterObject = this.isPlainDiffObject(afterValue) ? afterValue : {};
      const childKeys = new Set([
        ...Object.keys(beforeObject),
        ...Object.keys(afterObject),
      ]);
      if (childKeys.size === 0 && basePath) {
        results.add(basePath);
        return;
      }
      for (const key of childKeys) {
        const nextPath = basePath ? `${basePath}.${key}` : key;
        this.collectReadableDiffPaths(
          beforeObject[key],
          afterObject[key],
          nextPath,
          results,
        );
      }
      return;
    }

    if (basePath) {
      results.add(basePath);
    }
  }

  /**
   * Returns true for diffable object literals and false for arrays/binary payloads.
   */
  private isPlainDiffObject(value: unknown): value is Record<string, unknown> {
    return (
      value !== null &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      !(value instanceof Uint8Array)
    );
  }

  /**
   * Extracts the terminal field name from a normalized path for loose key/path matching.
   */
  private extractLeafPathSegment(path: string): string {
    const normalizedPath = path.replace(/\[\]/g, "");
    const segments = normalizedPath.split(".");
    return segments[segments.length - 1] ?? normalizedPath;
  }

  /**
   * Produces a compact, UI-oriented summary of a decoded Automerge change.
   *
   * The raw Automerge ops are reduced to counts, touched keys, and a short list of
   * previewable operations so Haven can show useful change context without dumping
   * the full decoded structure.
   */
  private summarizeDecodedChange(
    decodedChange: Record<string, unknown>,
  ): DocumentDagDecodedChangeSummary {
    const operations = Array.isArray(decodedChange.ops)
      ? decodedChange.ops
      : [];
    const actionCounts: Record<string, number> = {};
    const touchedKeys = new Set<string>();
    const summarizedOperations = operations.slice(0, 12).map((operation) => {
      const op = operation as Record<string, unknown>;
      const action = typeof op.action === "string" ? op.action : "unknown";
      actionCounts[action] = (actionCounts[action] ?? 0) + 1;
      const key =
        typeof op.key === "string"
          ? op.key
          : typeof op.elemId === "string"
            ? op.elemId
            : null;
      if (typeof op.key === "string") {
        touchedKeys.add(op.key);
      }
      return {
        action,
        key,
        obj: typeof op.obj === "string" ? op.obj : null,
        insert: typeof op.insert === "boolean" ? op.insert : undefined,
        valuePreview: this.previewChangeValue(op.value),
      };
    });
    for (const operation of operations.slice(12)) {
      const op = operation as Record<string, unknown>;
      const action = typeof op.action === "string" ? op.action : "unknown";
      actionCounts[action] = (actionCounts[action] ?? 0) + 1;
      if (typeof op.key === "string") {
        touchedKeys.add(op.key);
      }
    }
    return {
      actorId:
        typeof decodedChange.actor === "string" ? decodedChange.actor : null,
      hash: typeof decodedChange.hash === "string" ? decodedChange.hash : null,
      seq: typeof decodedChange.seq === "number" ? decodedChange.seq : null,
      message:
        typeof decodedChange.message === "string"
          ? decodedChange.message
          : null,
      attribution: decodeChangeAttribution(
        typeof decodedChange.message === "string" ? decodedChange.message : null,
      ),
      dependencyHashes: Array.isArray(decodedChange.deps)
        ? decodedChange.deps.filter(
            (dep): dep is string => typeof dep === "string",
          )
        : [],
      opCount: operations.length,
      actionCounts,
      touchedKeys: Array.from(touchedKeys).sort(),
      touchedPaths: [],
      operations: summarizedOperations,
    };
  }

  /**
   * Rebuilds a document from a materialization plan produced by the DAG/history planners.
   *
   * The plan may start from a compatible snapshot and then replay incremental changes,
   * or fall back to a full replay if no usable snapshot is available.
   */
  private async materializeDocumentFromPlan(
    docId: string,
    allEntryMetadata: StoreEntryMetadata[],
    replayEntriesForState: StoreEntryMetadata[],
    snapshotEntryId: string | null,
    entryIdsToApply: string[],
    fallbackTimestamp: number,
  ): Promise<InternalDoc | null> {
    if (replayEntriesForState.length === 0 && !snapshotEntryId) {
      return null;
    }
    if (allEntryMetadata.length > 0) {
      await this.ingestSealedKeyFromEntries(allEntryMetadata);
    }
    const metadataById = new Map(
      allEntryMetadata.map((entry) => [entry.id, entry]),
    );
    let startFromSnapshot = snapshotEntryId !== null;
    const snapshotMeta = snapshotEntryId
      ? metadataById.get(snapshotEntryId) || null
      : null;
    if (startFromSnapshot && !snapshotMeta) {
      this.logger.warn(
        `Materialization referenced snapshot ${snapshotEntryId} not found in metadata for ${docId}; falling back to replay without snapshot`,
      );
      startFromSnapshot = false;
    }

    let doc: AutomergeTypes.Doc<MindooDocPayload> | undefined = undefined;
    if (startFromSnapshot && snapshotMeta) {
      const snapshotEntries = await this.store.getEntries([snapshotMeta.id]);
      if (snapshotEntries.length > 0) {
        const snapshotData = snapshotEntries[0];
        let isValid = false;
        if (await this.shouldSkipLoadedEntryForBuiltin(snapshotData)) {
          this.logger.warn(
            `Admin-only DB: skipping snapshot ${snapshotData.id} not signed by admin key`,
          );
        } else {
          isValid = await this.verifyEntrySignatureForDb(
            snapshotData,
            snapshotData.encryptedData,
          );
        }
        if (!isValid) {
          this.logger.warn(
            `Invalid signature for snapshot ${snapshotData.id}, falling back to replay without snapshot`,
          );
          startFromSnapshot = false;
        } else {
          const decryptedSnapshot = await this.tenant.decryptPayload(
            snapshotData.encryptedData,
            snapshotData.decryptionKeyId,
          );
          doc = Automerge.load<MindooDocPayload>(decryptedSnapshot);
          // Snapshot-head verification (docs/accesscontrol.md §10).
          if (
            !snapshotHeadsMatch(
              Automerge.getHeads(doc),
              snapshotData.snapshotHeadHashes,
            )
          ) {
            this.logger.warn(
              `Snapshot ${snapshotData.id} heads do not match declared snapshotHeadHashes, falling back to replay without snapshot`,
            );
            doc = undefined;
            startFromSnapshot = false;
          } else {
            const parsed = parseDocEntryId(snapshotData.id);
            if (parsed) {
              this.registerAutomergeHashMapping(
                docId,
                parsed.automergeHash,
                snapshotData.id,
              );
            }
            this.registerSnapshotHeadHashMappings(snapshotData);
          }
        }
      }
    }

    if (!doc) {
      doc = Automerge.init<MindooDocPayload>();
    }

    const entriesToApply = entryIdsToApply
      .map((id) => metadataById.get(id))
      .filter((entry): entry is StoreEntryMetadata => entry !== undefined);
    const loadedEntries =
      entriesToApply.length > 0
        ? await this.store.getEntries(entriesToApply.map((entry) => entry.id))
        : [];
    const entryById = new Map(loadedEntries.map((entry) => [entry.id, entry]));
    for (const entryMeta of entriesToApply) {
      const entryData = entryById.get(entryMeta.id);
      if (!entryData) {
        this.logger.warn(`Entry ${entryMeta.id} not found in store, skipping`);
        continue;
      }
      if (await this.shouldSkipLoadedEntryForBuiltin(entryData)) {
        this.logger.warn(
          `Admin-only DB: skipping entry ${entryData.id} not signed by admin key`,
        );
        continue;
      }
      const isValid = await this.verifyEntrySignatureForDb(
        entryData,
        entryData.encryptedData,
      );
      if (!isValid) {
        this.logger.warn(
          `Invalid signature for entry ${entryData.id}, skipping`,
        );
        continue;
      }
      const decryptedPayload = await this.tenant.decryptPayload(
        entryData.encryptedData,
        entryData.decryptionKeyId,
      );
      doc = Automerge.loadIncremental(doc, decryptedPayload);
      const parsed = parseDocEntryId(entryData.id);
      if (parsed) {
        this.registerAutomergeHashMapping(
          docId,
          parsed.automergeHash,
          entryData.id,
        );
      }
    }

    const orderedReplayEntries = [...replayEntriesForState].sort(
      (left, right) =>
        left.createdAt !== right.createdAt
          ? left.createdAt - right.createdAt
          : left.id.localeCompare(right.id),
    );
    const firstReplayEntry = orderedReplayEntries[0] ?? null;
    const lastReplayEntry =
      orderedReplayEntries[orderedReplayEntries.length - 1] ?? null;
    const witnessState = metadataWitnessState(replayEntriesForState);
    return {
      id: docId,
      doc,
      createdAt:
        firstReplayEntry?.createdAt ??
        snapshotMeta?.createdAt ??
        fallbackTimestamp,
      lastModified:
        lastReplayEntry?.createdAt ??
        snapshotMeta?.createdAt ??
        fallbackTimestamp,
      decryptionKeyId:
        firstReplayEntry?.decryptionKeyId ??
        snapshotMeta?.decryptionKeyId ??
        "default",
      isDeleted: this.computeIsDeletedFromMetadata(replayEntriesForState),
      awaitingWitness: witnessState.awaitingWitness,
      witnessed: witnessState.witnessed,
    };
  }

  async *iterateChangeMetadataSince(
    cursor: ProcessChangesCursor | null,
    options?: IterateChangesOptions,
  ): AsyncGenerator<ProcessChangeSummaryResult, void, unknown> {
    const startedAt = Date.now();
    const actualCursor: ProcessChangesCursor = cursor ?? {
      changeSeq: 0,
      lastModified: 0,
      docId: "",
    };
    const idPrefix = this.normalizeIdPrefixFilter(options?.idPrefix);
    // The reader sees the index as it is now, without copying it (see
    // ChangefeedIndex): changes made while the caller iterates are left for
    // the next pass.
    const startPosition = this.changefeedPositionForCursor(actualCursor);
    const reader = this.index.reader(startPosition);
    let yieldedDocuments = 0;

    try {
      for (let entry = reader.next(); entry; entry = reader.next()) {
        if (idPrefix && !matchesAnyDocIdPrefix(entry.docId, idPrefix)) continue;
        const currentCursor: ProcessChangesCursor = {
          changeSeq: entry.changeSeq,
          lastModified: entry.lastModified,
          docId: entry.docId,
          feedEpoch: this.changeFeedEpoch,
        };
        yieldedDocuments++;
        yield {
          docId: entry.docId,
          lastModified: entry.lastModified,
          isDeleted: entry.isDeleted,
          cursor: currentCursor,
        };
      }
    } finally {
      this.performanceCallback?.onSyncOperation?.({
        operation: "iterateChangeMetadataSince",
        time: Date.now() - startedAt,
        details: {
          yieldedDocuments,
          startChangeSeq: startPosition?.changeSeq ?? 0,
        },
      });
    }
  }

  getLatestChangeCursor(): ProcessChangesCursor | null {
    const latestEntry = this.index.last();
    if (!latestEntry) {
      return null;
    }
    return {
      changeSeq: latestEntry.changeSeq,
      lastModified: latestEntry.lastModified,
      docId: latestEntry.docId,
      feedEpoch: this.changeFeedEpoch,
    };
  }

  /**
   * Count the changefeed entries after the given cursor without iterating
   * them. O(log n) binary search on the internal `(changeSeq, docId)` index —
   * used for progress reporting around {@link iterateChangesSince}.
   */
  countChangesSince(
    cursor: ProcessChangesCursor | null,
    options?: IterateChangesOptions,
  ): number {
    const actualCursor: ProcessChangesCursor = cursor ?? {
      changeSeq: 0,
      lastModified: 0,
      docId: "",
    };
    const startPosition = this.changefeedPositionForCursor(actualCursor);
    const idPrefix = this.normalizeIdPrefixFilter(options?.idPrefix);
    const docFilter = options?.docFilter;
    if (!idPrefix && !docFilter) {
      return this.index.countAfter(startPosition);
    }
    // Prefix-filtered count must walk the tail: the index is ordered by
    // (changeSeq, docId), not by docId, so matches are not contiguous.
    let count = 0;
    const reader = this.index.reader(startPosition);
    for (let entry = reader.next(); entry; entry = reader.next()) {
      if ((!idPrefix || matchesAnyDocIdPrefix(entry.docId, idPrefix)) && (!docFilter || docFilter(entry.docId))) count++;
    }
    return count;
  }

  async *iterateChangesSince(
    cursor: ProcessChangesCursor | null,
    options?: IterateChangesOptions,
  ): AsyncGenerator<ProcessChangesResult, void, unknown> {
    const startedAt = Date.now();
    // Default to initial cursor if null is provided.
    // Prefer deterministic sequence-based cursoring; keep legacy fallback compatibility.
    const actualCursor: ProcessChangesCursor = cursor ?? {
      changeSeq: 0,
      lastModified: 0,
      docId: "",
    };
    const idPrefix = this.normalizeIdPrefixFilter(options?.idPrefix);
    const docFilter = options?.docFilter;
    const persistLoaded = options?.persistLoadedDocuments !== false;
    const preparedDocument = options?.preparedDocument;
    const pool = this.tenant.getMaterializationPool();
    const bulk: BulkExtraction | undefined =
      pool && (options?.bulkSummary || options?.bulkFulltext) && this.bulkMaterializationAllowed()
        ? {
            ...(options.bulkSummary ? { summary: options.bulkSummary as ResolvedSummaryConfig } : {}),
            ...(!options.bulkSummary && options.bulkFulltext
              ? { fulltext: options.bulkFulltext as BulkExtraction["fulltext"] }
              : {}),
            results: new Map(),
            pending: new Map(),
          }
        : undefined;
    this.logger.debug(
      `Starting iteration from cursor ${JSON.stringify(actualCursor)}`,
    );

    // Read the index as it is now, without copying it (see ChangefeedIndex),
    // so concurrent updates do not reorder or skip entries while iterating.
    // Starts right after the cursor position.
    const startPosition = this.changefeedPositionForCursor(actualCursor);
    const reader = this.index.reader(startPosition);
    if (startPosition === null && !this.scannedEntryMetadataOversized) {
      // A pass over the whole changefeed: allow one store-wide metadata scan
      // again (see scannedEntryMetadataWarmed). It only runs if a prefetch
      // window finds documents without retained metadata.
      this.scannedEntryMetadataWarmed = false;
    }

    let prefetchedDocuments = 0;
    // The prefetch windows walk ahead with their own reader. Kept per
    // generator run so concurrent iterations do not share a runway.
    const lookahead: { reader: ChangefeedReader<DocumentIndexEntry> | null } = {
      reader: null,
    };
    const prefetchAhead = async (): Promise<void> => {
      prefetchedDocuments += await this.prefetchIterationWindow(
        reader,
        lookahead,
        idPrefix,
        persistLoaded,
        preparedDocument,
        bulk,
        docFilter,
      );
    };
    await prefetchAhead();
    let yieldedDocuments = 0;
    let loadedDocuments = 0;

    try {
      // Iterate through the index and yield documents one at a time.
      for (let entry = reader.next(); entry; entry = reader.next()) {
        // Skip entries outside the requested id prefix before any body load,
        // so prefix-filtered iteration never decrypts/materializes unrelated docs.
        if (idPrefix && !matchesAnyDocIdPrefix(entry.docId, idPrefix)) continue;
        if (docFilter && !docFilter(entry.docId)) continue;
        if (entry.accessState !== "visible") {
          // The document was readable before but the current KeyBag can no
          // longer decrypt it (e.g. a revoked key, §13). Emit a tombstone so
          // incremental consumers get a removal signal — distinguishable from a
          // genuine deletion via isAccessible() === false (parity with
          // iterateChangeMetadataSince, which already emits isDeleted: true for
          // these). The body is never materialized.
          const inaccessibleCursor: ProcessChangesCursor = {
            changeSeq: entry.changeSeq,
            lastModified: entry.lastModified,
            docId: entry.docId,
            feedEpoch: this.changeFeedEpoch,
          };
          yieldedDocuments++;
          yield {
            doc: this.buildInaccessibleDoc(entry),
            cursor: inaccessibleCursor,
          };
          await prefetchAhead();
          continue;
        }

        if (entry.isDeleted) {
          // Deleted documents are emitted as lightweight tombstones without
          // materializing the body — consistent with the inaccessible case
          // above (isDeleted() === true, getData() === {}), distinguishable
          // via isAccessible() === true. Consumers that need the last state
          // of a deleted doc can use iterateDocumentHistory /
          // getDocumentAtTimestamp.
          const deletedCursor: ProcessChangesCursor = {
            changeSeq: entry.changeSeq,
            lastModified: entry.lastModified,
            docId: entry.docId,
            feedEpoch: this.changeFeedEpoch,
          };
          yieldedDocuments++;
          yield { doc: this.buildDeletedDoc(entry), cursor: deletedCursor };
          await prefetchAhead();
          continue;
        }

        let prepared = preparedDocument?.(entry.docId, entry.changeSeq);
        const waiting = bulk?.pending.get(entry.docId);
        if (waiting) {
          await waiting;
          bulk!.pending.delete(entry.docId);
        }
        const extracted = bulk?.results.get(entry.docId);
        if (extracted) {
          bulk!.results.delete(entry.docId);
          if (prepared === undefined && extracted.changeSeq === entry.changeSeq) prepared = extracted.value;
        }
        if (prepared !== undefined) {
          // The caller extracted this state when it was written: no load.
          yieldedDocuments++;
          yield {
            doc: this.buildPreparedDoc(entry),
            cursor: {
              changeSeq: entry.changeSeq,
              lastModified: entry.lastModified,
              docId: entry.docId,
              feedEpoch: this.changeFeedEpoch,
            },
            prepared,
          };
          await prefetchAhead();
          continue;
        }

        try {
          this.logger.debug(
            `Yielding document ${entry.docId} from index (lastModified: ${entry.lastModified}, isDeleted: ${entry.isDeleted})`,
          );

          let internalDoc: InternalDoc | null = this.getCachedDocument(
            entry.docId,
          );

          if (!internalDoc) {
            this.logger.debug(
              `Document ${entry.docId} not in cache, loading from store`,
            );
            internalDoc = await this.loadDocumentInternal(entry.docId, persistLoaded);
            if (internalDoc) {
              loadedDocuments++;
            }
          }

          if (!internalDoc) {
            this.logger.warn(`Document ${entry.docId} not found, skipping`);
            continue;
          }

          // Wrap the document (works for both deleted and non-deleted documents)
          const doc = this.wrapDocument(internalDoc);
          this.logger.debug(
            `Successfully loaded document ${entry.docId} (isDeleted: ${doc.isDeleted()})`,
          );

          // Create cursor for current document
          const currentCursor: ProcessChangesCursor = {
            changeSeq: entry.changeSeq,
            lastModified: entry.lastModified,
            docId: entry.docId,
            feedEpoch: this.changeFeedEpoch,
          };

          // Yield immediately - this allows the caller to break early after each document
          // Deleted documents are included so external indexes can handle deletions
          yieldedDocuments++;
          yield { doc, cursor: currentCursor };
          await prefetchAhead();
        } catch (error) {
          if (isDocumentTooLargeError(error)) {
            // Too large to load in this process (setDocumentLoadBudget): emit
            // it like an inaccessible document, so consumers (the summary
            // update behind every query) drop it and go on instead of failing
            // for every other document of the database.
            this.logger.warn(`Skipping document ${entry.docId}: ${(error as Error).message}`);
            yieldedDocuments++;
            yield {
              doc: this.buildInaccessibleDoc(entry),
              cursor: {
                changeSeq: entry.changeSeq,
                lastModified: entry.lastModified,
                docId: entry.docId,
                feedEpoch: this.changeFeedEpoch,
              },
            };
            await prefetchAhead();
            continue;
          }
          if (isSymmetricKeyNotFound(error)) {
            // The index holds the document as readable, but a key it needs is
            // not here (delegation per account: one group of the database is
            // shared with this user, another is not; a key series that arrives
            // only partly). Treat it like the missing-key case of the sync:
            // drop any plaintext, mark the entry inaccessible, so a key that
            // arrives later reveals it again, and emit an inaccessible
            // tombstone, so the summary, full-text and view updates go on with
            // the other documents instead of failing every query.
            this.logger.warn(`Skipping document ${entry.docId}: ${(error as Error).message}`);
            await this.markUndecryptableDocument(entry);
            yieldedDocuments++;
            yield {
              doc: this.buildInaccessibleDoc(entry),
              cursor: {
                changeSeq: entry.changeSeq,
                lastModified: entry.lastModified,
                docId: entry.docId,
                feedEpoch: this.changeFeedEpoch,
              },
            };
            await prefetchAhead();
            continue;
          }
          this.logger.error(`Error processing document ${entry.docId}:`, error);
          // Stop processing on error
          throw error;
        }
      }
    } finally {
      this.logger.debug(`Iteration completed`);
      this.performanceCallback?.onSyncOperation?.({
        operation: "iterateChangesSince",
        time: Date.now() - startedAt,
        details: {
          yieldedDocuments,
          prefetchedDocuments,
          loadedDocuments,
          startChangeSeq: startPosition?.changeSeq ?? 0,
        },
      });
    }
  }

  /**
   * Incrementally update a cached document with new entries.
   * Returns the updated document, or null if document wasn't actually changed.
   */
  private async applyNewEntriesToCachedDocument(
    cachedDoc: InternalDoc,
    newEntryMetadata: StoreEntryMetadata[],
  ): Promise<InternalDoc | null> {
    const docId = cachedDoc.id;

    if (newEntryMetadata.length === 0) {
      this.logger.debug(`No new entries for cached document ${docId}`);
      return null; // No changes
    }

    this.logger.debug(
      `Applying ${newEntryMetadata.length} new entries to cached document ${docId}`,
    );

    // Get current document heads to check if it changes
    const headsBefore = Automerge.getHeads(cachedDoc.doc);

    // Filter entries to only include change entries (exclude snapshots)
    const entriesToApply = newEntryMetadata.filter((em) =>
      this.isDocumentReplayEntry(em),
    );

    if (entriesToApply.length === 0) {
      this.logger.debug(`No change entries to apply for document ${docId}`);
      return null; // No changes
    }

    const entriesById = new Map(
      entriesToApply.map((entry) => [entry.id, entry]),
    );
    const orderedEntryIds = topologicalByDependencies(
      new Set(entriesToApply.map((entry) => entry.id)),
      entriesById,
    );

    // Load entries from store
    const entries = await this.store.getEntries(orderedEntryIds);

    // Filter entries for admin-only mode first
    const validEntries: StoreEntry[] = [];
    for (const entryData of entries) {
      if (await this.shouldSkipLoadedEntryForBuiltin(entryData)) {
        this.logger.warn(
          `Admin-only DB: skipping entry ${entryData.id} not signed by admin key`,
        );
        continue;
      }
      validEntries.push(entryData);
    }

    if (validEntries.length === 0) {
      this.logger.debug(
        `No valid entries to process for cached document ${docId}`,
      );
      return null;
    }

    // Batch signature verification with key caching
    // Group entries by public key to import each key only once
    const entriesByPublicKey = new Map<string, StoreEntry[]>();
    for (const entryData of validEntries) {
      if (!entriesByPublicKey.has(entryData.createdByPublicKey)) {
        entriesByPublicKey.set(entryData.createdByPublicKey, []);
      }
      entriesByPublicKey.get(entryData.createdByPublicKey)!.push(entryData);
    }

    // Import all unique public keys in parallel (with caching)
    const keyImportResults = await Promise.all(
      Array.from(entriesByPublicKey.keys()).map(async (publicKey) => {
        const cryptoKey = await this.getOrImportPublicKey(publicKey);
        return { publicKey, cryptoKey };
      }),
    );

    // Create a map of public key -> CryptoKey for quick lookup
    const keyMap = new Map<string, CryptoKey>();
    for (const { publicKey, cryptoKey } of keyImportResults) {
      if (cryptoKey) {
        keyMap.set(publicKey, cryptoKey);
      } else {
        // Author key not (yet) trusted by the directory: the entries below
        // will be skipped. Record the author so a later grantaccess sync
        // can re-materialize this document (reconcileAuthorTrust).
        this.recordPendingUntrustedAuthor(publicKey, docId);
      }
    }

    // Verify all signatures in parallel using cached keys
    const signatureVerificationResults = await Promise.all(
      validEntries.map(async (entryData) => {
        const cryptoKey = keyMap.get(entryData.createdByPublicKey);
        if (!cryptoKey) {
          // Not trusted now. A device whose certificate was withdrawn later
          // still counts for what it signed while certified (judged per
          // entry at its witness time, docs/userkeys.md §9.6).
          return {
            entryData,
            isValid: await this.verifyEntrySignatureForDb(entryData, entryData.encryptedData),
          };
        }

        const isValid = await this.verifyEntrySignatureWithKey(
          cryptoKey,
          entryData,
        );
        return { entryData, isValid };
      }),
    );

    // Filter out entries with invalid signatures
    const verifiedEntries = signatureVerificationResults
      .filter(({ isValid }) => isValid)
      .map(({ entryData }) => entryData);

    if (verifiedEntries.length === 0) {
      this.logger.debug(
        `No entries with valid signatures for cached document ${docId}`,
      );
      return null;
    }

    // Parallel decryption - decrypt all entries concurrently
    const decryptionResults = await Promise.all(
      verifiedEntries.map(async (entryData) => {
        const decryptedPayload = await this.tenant.decryptPayload(
          entryData.encryptedData,
          entryData.decryptionKeyId,
        );
        return { entryData, decryptedPayload };
      }),
    );

    // Collect change bytes and register automerge hash mappings
    const changeBytes: Uint8Array[] = [];
    for (const { entryData, decryptedPayload } of decryptionResults) {
      changeBytes.push(decryptedPayload);

      // Register automerge hash -> entry ID mapping
      const parsed = parseDocEntryId(entryData.id);
      if (parsed) {
        this.registerAutomergeHashMapping(
          docId,
          parsed.automergeHash,
          entryData.id,
        );
      }
    }

    if (changeBytes.length === 0) {
      this.logger.debug(`No valid change bytes to apply for document ${docId}`);
      return null; // No changes
    }

    // Clone the cached document to avoid "outdated document" error
    // This happens when the document has been wrapped and returned to the user
    // Automerge marks documents as outdated when they're accessed, preventing direct mutation
    const clonedDoc = Automerge.clone(cachedDoc.doc);

    // Apply in bounded slices (Automerge handles dependency ordering)
    const updatedDoc = applyChangesInSlices<MindooDocPayload>(
      clonedDoc,
      changeBytes,
    );

    // Check if document actually changed
    const headsAfter = Automerge.getHeads(updatedDoc);
    const headsChanged =
      JSON.stringify(headsBefore) !== JSON.stringify(headsAfter);

    // A witness receipt changes only an entry's `receivedAt` (metadata), not the
    // Automerge content, so a freshly-witnessed entry re-delivered by the cursor
    // scan leaves the heads UNCHANGED. We must still recompute the per-doc
    // "awaiting witness" flag and refresh the index/cache so the doc is
    // re-delivered on the metadata feed and re-evaluated by VirtualViews;
    // otherwise the flag would never clear. So we compute it up front (reusing
    // the metadata scan we need anyway) and only bail when NOTHING observable
    // changed — neither the content nor the witness status.
    const allDocMetadata = await this.scanAllMetadata(this.store, { docId });
    const { awaitingWitness, witnessed } = metadataWitnessState(allDocMetadata);
    const awaitingWitnessChanged =
      awaitingWitness !== (cachedDoc.awaitingWitness ?? false);
    const witnessedChanged = witnessed !== (cachedDoc.witnessed ?? false);

    if (!headsChanged && !awaitingWitnessChanged && !witnessedChanged) {
      this.logger.debug(
        `Document ${docId} heads and witness status unchanged after applying new entries`,
      );
      return null; // Document didn't actually change
    }

    if (this.isDebugEnabled())
      this.logger.debug(
        `Document ${docId} changed: heads before=${JSON.stringify(headsBefore)}, after=${JSON.stringify(headsAfter)}, awaitingWitness=${awaitingWitness}`,
      );

    // Update metadata
    const payload = updatedDoc as unknown as MindooDocPayload;
    const lastEntryCreatedAt = entries.reduce(
      (maxCreatedAt, entry) => Math.max(maxCreatedAt, entry.createdAt),
      cachedDoc.lastModified,
    );
    const lastModified =
      (payload._lastModified as number) || lastEntryCreatedAt;

    const isDeleted = this.computeIsDeletedFromMetadata(allDocMetadata);

    const updatedInternalDoc: InternalDoc = {
      id: docId,
      doc: updatedDoc,
      createdAt: cachedDoc.createdAt,
      lastModified,
      decryptionKeyId: cachedDoc.decryptionKeyId,
      isDeleted,
      awaitingWitness,
      witnessed,
    };
    // Update cache
    await this.storeCachedDocument(updatedInternalDoc);
    this.markDocDirty(docId);

    return updatedInternalDoc;
  }

  /**
   * Whether this replica holds the key of a cached document. The key of a sealed
   * series (`$sealed:<docId>`) lives only in the session and is known once its
   * wraps were read: right after a start it is missing for documents this user
   * can read very well. The wraps decide then, not the empty session cache;
   * otherwise the caller drops the cached copy together with the document's
   * summary and full-text entries, and as the document did not change, nothing
   * would bring those back.
   */
  private async keyForCachedDocument(cached: InternalDoc): Promise<boolean> {
    if (await this.tenant.hasDecryptionKey(cached.decryptionKeyId)) return true;
    if (!isSealedKeyId(cached.decryptionKeyId)) return false;
    const entries = await this.scanAllMetadata(this.store, { docId: cached.id });
    await this.ingestSealed(cached.decryptionKeyId, entries);
    return this.tenant.hasDecryptionKey(cached.decryptionKeyId);
  }

  /**
   * Try to satisfy a document load from the persisted L2 cache without
   * going through the full signature-verify + decrypt + Automerge replay
   * pipeline.
   *
   * Three outcomes:
   *
   * 1. **L2 miss / unusable** (no record, legacy v1 record, deserialize
   *    failure, no `cacheManager`, etc.): returns `null`. The caller
   *    falls through to the existing full-materialization path.
   *
   * 2. **L2 fresh hit** (the record is of the state the index has):
   *    promote the deserialized doc to L1 and return it. No store
   *    traffic, no crypto, no Automerge replay. This is the common case
   *    for warm databases and is what makes view rebuilds fast.
   *
   * 3. **L2 stale hit** (the record is of another state, see
   *    {@link matchesIndex}): scan
   *    the doc's store metadata, identify entries whose `automergeHash`
   *    is *not* already in the persisted doc's history, and re-use the
   *    existing {@link applyNewEntriesToCachedDocument} pipeline to
   *    verify+decrypt+apply only those deltas. Pre-filtering by hash
   *    means we never pay signature/decrypt cost for changes already
   *    captured in the persisted Automerge state.
   *
   * Any unexpected error degrades gracefully to the full path - the L2
   * read path is purely an optimization and must never lose data.
   */
  private async tryLoadFromL2(docId: string): Promise<InternalDoc | null> {
    const store = this.cacheManager?.getStore() ?? null;
    if (!store) return null;

    const prefix = this.getCachePrefix();
    const key = `${prefix}/${docId}`;

    let bytes: Uint8Array | null;
    if (this.l2Prefetched.has(docId)) {
      bytes = this.l2Prefetched.get(docId) ?? null;
      this.l2Prefetched.delete(docId);
    } else if (this.l2RecordsTracked && !this.l2RecordChangeSeqs.has(docId)) {
      // Known to have no L2 record: skip the store round trip.
      return null;
    } else {
      try {
        bytes = await store.get("doc", key);
      } catch (e) {
        this.logger.warn(
          `L2 read failed for ${docId}; falling back to full materialization: ${e}`,
        );
        return null;
      }
    }
    if (!bytes) return null;

    let deserialized: DeserializedCachedDoc | null;
    try {
      const [deltas] = await this.readL2Deltas(store, [docId]);
      deserialized = this.deserializeDoc(bytes, deltas);
    } catch (e) {
      this.logger.warn(
        `L2 deserialize failed for ${docId}, evicting stale record: ${e}`,
      );
      try {
        await this.deleteL2Record(store, docId);
        this.forgetL2Record(docId);
      } catch (deleteError) {
        this.logger.warn(
          `Failed to evict corrupt L2 record for ${docId}: ${deleteError}`,
        );
      }
      return null;
    }
    if (deserialized === null) {
      // Legacy v1 record - fall through; the full path will rewrite a v3 record.
      return null;
    }

    const { internal, persistedChangeSeq } = deserialized;
    // L2 records persist the decrypted Automerge state. If the current
    // KeyBag cannot resolve the doc's key, scrub the cached copy and
    // refuse to surface it instead of returning plaintext for which the
    // caller no longer has authorization.
    if (!(await this.keyForCachedDocument(internal))) {
      await this.purgeMaterializedDocument(docId);
      return null;
    }

    const indexEntry = this.index.get(docId);
    if (indexEntry === undefined) {
      // Doc isn't in the in-memory changefeed index. Either the cache is
      // ahead of the index (very rare race during initial restore) or the
      // L2 record is orphaned. Drop and fall through.
      try {
        await this.deleteL2Record(store, docId);
        this.forgetL2Record(docId);
      } catch (deleteError) {
        this.logger.warn(
          `Failed to evict orphaned L2 record for ${docId}: ${deleteError}`,
        );
      }
      return null;
    }

    // Later flushes of this document append to the record chain just read.
    this.adoptL2Chain(deserialized);

    // Fresh hit: index agrees with the persisted state.
    if (this.matchesIndex(deserialized)) {
      // Seed the flush-skip fingerprint with the state just read from L2 so
      // the next periodic flush doesn't rewrite an identical record.
      this.rememberL2Record(
        docId,
        persistedChangeSeq,
        `${persistedChangeSeq}:${Automerge.getHeads(internal.doc).join(",")}`,
      );
      await this.storeCachedDocument(internal);
      return internal;
    }

    // Another state than the index has: an older one, or one that another
    // object of this tenant wrote (possibly with a higher number). Identify
    // the entries the persisted doc is missing and apply only those via the
    // standard incremental path.
    let allMetadata: StoreEntryMetadata[];
    try {
      allMetadata = await this.scanAllMetadata(this.store, { docId });
    } catch (e) {
      this.logger.warn(`L2 stale-doc metadata scan failed for ${docId}: ${e}`);
      return null;
    }

    // Enumerate Automerge change hashes already in the persisted doc.
    const persistedHashes = new Set<string>();
    try {
      for (const ch of Automerge.getAllChanges(internal.doc)) {
        const decoded = Automerge.decodeChange(ch);
        persistedHashes.add(decoded.hash);
      }
    } catch (e) {
      this.logger.warn(
        `Failed to enumerate persisted changes for ${docId}: ${e}`,
      );
      return null;
    }

    const missingMetadata = allMetadata.filter((em) => {
      const parsed = parseDocEntryId(em.id);
      if (!parsed) return true;
      return !persistedHashes.has(parsed.automergeHash);
    });

    if (missingMetadata.length === 0 && internal.isDeleted !== indexEntry.isDeleted) {
      // The record has every change but not the lifecycle state they lead to
      // (bulk deletes of earlier versions could leave such records).
      return null;
    }
    if (missingMetadata.length === 0) {
      // No real deltas (changeSeq pointer drift only). Promote and return,
      // marked dirty so the record is rewritten under the current changeSeq:
      // otherwise every later read (and every warmer pass) would repeat
      // this metadata scan + hash comparison for a record that is current.
      await this.storeCachedDocument(internal);
      this.markDocDirty(docId);
      return internal;
    }

    let updated: InternalDoc | null;
    try {
      updated = await this.applyNewEntriesToCachedDocument(
        internal,
        missingMetadata,
      );
    } catch (e) {
      this.logger.warn(`L2 incremental apply failed for ${docId}: ${e}`);
      return null;
    }

    if (updated === null) {
      // applyNewEntriesToCachedDocument returns null when no signed entries
      // produced a head change. Treat the persisted doc as authoritative
      // and put it in L1 ourselves (the helper only caches when it
      // actually applied work). Dirty for the same reason as above.
      await this.storeCachedDocument(internal);
      this.markDocDirty(docId);
      return internal;
    }

    return updated;
  }

  // ---------------------------------------------------------------------------
  // Background L2 warmer (Phase 4)
  // ---------------------------------------------------------------------------

  /**
   * Returns whether a background warmer pass is currently running.
   *
   * @see startBackgroundWarmer
   * @see stopBackgroundWarmer
   */
  isWarmerRunning(): boolean {
    return this.warmerPromise !== null;
  }

  /**
   * Start the L2 background warmer.
   *
   * First waits until the changefeed consumers (summary buffer, an
   * enabled full-text index) have caught up: they materialize every
   * changed document anyway, so running next to them would do the same
   * work twice. Then walks the visible documents whose L2 record is not
   * known to be at the current changeSeq (see {@link l2RecordChangeSeqs},
   * persisted across restarts, so a pass after a small sync only visits
   * what changed). It skips every doc that is in L1 or turns out current
   * (record header check for docs with unknown state, no deserialization).
   * For the rest it calls {@link tryLoadFromL2}. That path either:
   *
   *  - hits L2 fresh and just promotes the doc to L1, or
   *  - hits L2 stale and applies missing deltas (re-flushed via the
   *    next CacheManager flush), or
   *  - falls through to full materialization for L2 misses, which then
   *    flushes a fresh L2 record via flush-before-evict.
   *
   * In all cases, after the warmer has visited every doc, every L2
   * record has the current `changeSeq + automergeHeads`. Subsequent
   * read-heavy workloads (most importantly virtual view rebuilds) can
   * then satisfy every doc lookup via the cheap L2 read path.
   *
   * Single-flight: if a warmer is already running, the existing promise
   * is returned. Yields to {@link warmerScheduler} between batches of
   * `warmerBatchSize` docs so the foreground stays responsive.
   *
   * Cancellable via {@link stopBackgroundWarmer} or by passing an
   * external {@link AbortSignal}. Cancellation is observed at batch
   * boundaries; the in-flight doc is allowed to complete.
   */
  startBackgroundWarmer(options?: StartBackgroundWarmerOptions): Promise<void> {
    if (this.warmerPromise) {
      // Single-flight: return the in-flight promise. We deliberately do
      // not honor a new external signal in this case - the caller can
      // either stopBackgroundWarmer() to kill the existing run and
      // re-start, or wait for the in-flight pass to finish.
      return this.warmerPromise;
    }

    const internalAbort = new AbortController();
    this.warmerAbort = internalAbort;

    // If the caller passed an external signal, propagate aborts.
    const externalSignal = options?.signal;
    let externalListener: (() => void) | null = null;
    if (externalSignal) {
      if (externalSignal.aborted) {
        internalAbort.abort();
      } else {
        externalListener = () => internalAbort.abort();
        externalSignal.addEventListener("abort", externalListener);
      }
    }

    const run = this.runBackgroundWarmer(
      internalAbort.signal,
      options?.onProgress,
    ).finally(() => {
      this.warmerPromise = null;
      this.warmerAbort = null;
      if (externalSignal && externalListener) {
        externalSignal.removeEventListener("abort", externalListener);
      }
    });
    this.warmerPromise = run;
    return run;
  }

  /**
   * Returns a snapshot of the most recent background warmer pass's
   * progress, or `null` if no warmer has ever run on this instance.
   *
   * The returned object is the live snapshot used internally by
   * {@link runBackgroundWarmer}; callers MUST NOT mutate it. The snapshot
   * is replaced (not mutated in place) on the next
   * {@link startBackgroundWarmer} call, so consumers polling this
   * method see consistent integer readings.
   *
   * @see startBackgroundWarmer
   */
  getBackgroundWarmerProgress(): BackgroundWarmerProgress | null {
    return this.warmerProgress;
  }

  /**
   * Cancel the in-flight warmer (if any) and wait for it to settle.
   * Safe to call when no warmer is running - returns a resolved
   * promise immediately.
   */
  async stopBackgroundWarmer(): Promise<void> {
    const inFlight = this.warmerPromise;
    if (!inFlight) return;
    this.warmerAbort?.abort();
    try {
      await inFlight;
    } catch {
      // Errors are already logged inside the warmer body. Swallow here
      // so callers waiting only for "warmer is no longer running" do
      // not have to wrap stopBackgroundWarmer in try/catch.
    }
  }

  /**
   * Body of one warmer pass. Pulled out so {@link startBackgroundWarmer}
   * can wrap it in single-flight + abort plumbing without nesting.
   *
   * Maintains `this.warmerProgress` as a fresh snapshot for
   * {@link getBackgroundWarmerProgress} consumers and invokes
   * `onProgress` once per scheduler yield (per `warmerBatchSize` docs)
   * plus once at the end of the pass with the terminal phase.
   */
  private async runBackgroundWarmer(
    signal: AbortSignal,
    onProgress?: (progress: BackgroundWarmerProgress) => void,
  ): Promise<void> {
    if (!this.cacheManager) {
      this.logger.debug(
        "Warmer skipped: no cacheManager attached, no L2 to warm.",
      );
      return;
    }

    // Changefeed consumers (summary buffer, full-text index) materialize
    // every changed document anyway, and those loads persist to L2 through
    // flush-before-evict / the periodic flush. Running the warmer next to
    // them (it is typically started right after a sync, while their
    // catch-up is still going) materialized the same documents twice. Let
    // them finish first; the pass below then only has to pick up what they
    // did not cover.
    const emitProgress = (progress: BackgroundWarmerProgress) => {
      this.warmerProgress = progress;
      if (!onProgress) return;
      try {
        onProgress(progress);
      } catch (e) {
        // A buggy progress consumer must not break the warmer.
        this.logger.warn(`Warmer onProgress callback threw: ${e}`);
      }
    };
    this.warmerProgress = {
      processed: 0,
      // Unknown until the consumers caught up and the pass is planned.
      total: 0,
      phase: "warming",
    };
    await this.awaitChangefeedConsumersForWarmer(signal);
    if (signal.aborted) {
      emitProgress({ processed: 0, total: 0, phase: "cancelled" });
      return;
    }

    // Snapshot the docs that may need work, so concurrent index updates
    // don't shift our iteration mid-pass. Docs whose L2 record is known to
    // be at the current changeSeq are left out up front: after a small sync
    // the pass (and its progress total) covers only what actually changed
    // instead of the whole database. Docs held in L1 are left out as well:
    // loads and changes mark them dirty, so the next flush (or
    // flush-before-evict) persists them anyway. Unknown docs (legacy
    // checkpoint) stay in and are checked against their record header below.
    const docIds: string[] = [];
    for (const entry of this.index.values()) {
      if (
        entry.accessState === "visible" &&
        this.l2RecordChangeSeqs.get(entry.docId) !== entry.changeSeq &&
        !this.docCache.has(entry.docId)
      ) {
        docIds.push(entry.docId);
      }
    }
    const total = docIds.length;

    // Progress snapshot is replaced (not mutated in place) so polled
    // readers see consistent values. We initialize even when total=0
    // so the UI can display a "done" terminal state.
    this.warmerProgress = { processed: 0, total, phase: "warming" };

    if (total === 0) {
      this.logger.debug("Warmer: nothing to warm, every L2 record is current.");
      emitProgress({ processed: 0, total: 0, phase: "done" });
      return;
    }

    const startedAt = Date.now();
    let processed = 0;
    let warmed = 0;
    let skippedAlreadyHot = 0;
    let skippedFreshInL2 = 0;
    let errored = 0;

    try {
      for (const docId of docIds) {
        if (signal.aborted) {
          this.logger.info(
            `Warmer: aborted after ${processed}/${total} docs (warmed=${warmed}, skipped=${skippedAlreadyHot})`,
          );
          emitProgress({ processed, total, phase: "cancelled" });
          return;
        }

        processed++;

        if (this.docCache.has(docId)) {
          skippedAlreadyHot++;
        } else if (await this.isL2RecordCurrent(docId)) {
          // Nothing to do: loading it would only deserialize the doc into
          // L1 and evict it again (L1 is far smaller than a large DB).
          skippedFreshInL2++;
        } else {
          try {
            const fromL2 = await this.tryLoadFromL2(docId);
            if (fromL2 === null) {
              // L2 miss -> full materialization. flush-before-evict on
              // the next L1 churn will turn this into an L2 record so
              // future reads are fast.
              await this.loadDocumentInternal(docId);
            }
            warmed++;
          } catch (e) {
            errored++;
            this.logger.warn(`Warmer: failed to warm doc ${docId}: ${e}`);
          }
        }

        if (processed % this.warmerBatchSize === 0) {
          // Emit progress BEFORE yielding so the UI updates while we
          // are off the critical path. Use the still-warming phase
          // since the loop may still have docs left.
          emitProgress({ processed, total, phase: "warming" });
          await this.warmerScheduler.yield();
        }
      }

      this.logger.info(
        `Warmer finished in ${Date.now() - startedAt}ms: processed=${processed}, ` +
          `warmed=${warmed}, alreadyHot=${skippedAlreadyHot}, freshInL2=${skippedFreshInL2}, errored=${errored}`,
      );
      emitProgress({ processed, total, phase: "done" });
    } catch (e) {
      // Defensive: any unexpected error is logged and swallowed - the
      // warmer is purely an optimization. Surface the partial progress
      // as `cancelled` since the pass did not complete normally.
      this.logger.warn(`Warmer crashed: ${e}`);
      emitProgress({ processed, total, phase: "cancelled" });
    }
  }

  /**
   * Wait until the summary buffer and an enabled full-text index have
   * consumed the changefeed (joining a running auto-follow run or starting
   * a catch-up). Failures are logged: the warmer then simply does the
   * remaining work itself.
   */
  private async awaitChangefeedConsumersForWarmer(
    signal: AbortSignal,
  ): Promise<void> {
    const startedAt = Date.now();
    const catchUp = (async () => {
      await this.summaryStore?.update({ signal });
      if (!signal.aborted && this.fulltextIndex?.isActive()) {
        await this.fulltextIndex.update({ signal });
      }
    })();
    // Joining an already running auto-follow run does not honor our signal,
    // so a stop must not wait for it: the run just continues on its own.
    let onAbort: () => void = () => {};
    const aborted = new Promise<void>((resolve) => {
      onAbort = () => resolve();
      if (signal.aborted) resolve();
      else signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      await Promise.race([catchUp, aborted]);
    } catch (e) {
      this.logger.warn(`Warmer: changefeed consumer catch-up failed: ${e}`);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
    catchUp.catch(() => {});
    this.logger.debug(
      `Warmer: changefeed consumers caught up in ${Date.now() - startedAt}ms`,
    );
  }

  /**
   * Whether L2 already holds this document at its current changeSeq, so
   * the warmer can skip it without deserializing. Answered from the
   * persisted {@link l2RecordChangeSeqs}; only when that has no entry for
   * the doc (legacy checkpoint) from the record header (no Automerge load).
   */
  private async isL2RecordCurrent(docId: string): Promise<boolean> {
    const entry = this.index.get(docId);
    const store = this.cacheManager?.getStore() ?? null;
    if (entry === undefined || !store) {
      return false;
    }
    if (entry.accessState !== "visible") {
      return false;
    }
    const currentChangeSeq = entry.changeSeq;
    const knownChangeSeq = this.l2RecordChangeSeqs.get(docId);
    if (knownChangeSeq !== undefined) {
      return knownChangeSeq === currentChangeSeq;
    }
    // Unknown (checkpoint from before the per-doc state was persisted):
    // read the record header once and remember the answer.
    try {
      const bytes = await store.get("doc", `${this.getCachePrefix()}/${docId}`);
      if (!bytes) {
        return false;
      }
      const { header } = this.parseDocCacheRecord(bytes);
      if (
        !READABLE_DOC_CACHE_HEADER_VERSIONS.has(header.version) ||
        // With deltas the base header is older than the record.
        (this.l2DeltaCounts.get(docId) ?? 0) > 0 ||
        header.changeSeq !== currentChangeSeq ||
        !Array.isArray(header.automergeHeads)
      ) {
        return false;
      }
      this.rememberL2Record(
        docId,
        currentChangeSeq,
        `${currentChangeSeq}:${header.automergeHeads.join(",")}`,
      );
      return true;
    } catch {
      // Unreadable record: let the regular L2 path evict/rebuild it.
      return false;
    }
  }

  /**
   * The per-tenant quarantine/audit log: entries rejected during
   * materialization by the access-control layer (docs/accesscontrol.md §10).
   * Exposed for audit views (e.g. Haven). Entries remain in the append-only
   * store but are excluded from materialized state and queries.
   */
  getQuarantineLog(): readonly QuarantineRecord[] {
    const flat: QuarantineRecord[] = [];
    for (const records of this.quarantineLog.values()) {
      pushAll(flat, records);
    }
    return flat;
  }

  /**
   * Whether access control is active for this tenant and should gate
   * materialization. Admin-only databases (incl. the directory itself) are
   * always exempt — admin is the root of trust, and exempting the directory DB
   * also avoids re-entrancy. Not cached by wall-clock time: a policy change must
   * take effect on the very next write or load, independent of machine speed.
   */
  private async isAclEnforced(): Promise<boolean> {
    if (this._isAdminOnlyDb) return false;
    try {
      const directory = await this.tenant.openDirectory();
      let value = false;
      if (typeof directory.isAccessControlActive === "function") {
        value = await directory.isAccessControlActive();
      }
      this.aclActiveLastKnown = value;
      return value;
    } catch (error) {
      // Fail closed (audit finding #2): a transient directory error must never
      // silently DISABLE access control (which would bypass the fail-closed
      // materialization gate entirely). Reuse the last known verdict if we have
      // one; otherwise assume enforced so the materialization path governs the
      // load and retries once the directory is reachable again.
      if (this.aclActiveLastKnown !== null) {
        this.logger.debug(
          `[ACL] active-check failed, reusing last known verdict (${this.aclActiveLastKnown}): ${error}`,
        );
        return this.aclActiveLastKnown;
      }
      this.logger.warn(
        `[ACL] active-check failed with no prior verdict, assuming enforced (fail closed): ${error}`,
      );
      return true;
    }
  }

  /**
   * Synchronous client-side write-policy precheck (docs/accesscontrol.md §9).
   * Evaluates the full Tier 1 + Tier 2 ruleset for the candidate write and
   * throws {@link AccessDeniedError} when it is denied, so applications get
   * immediate, meaningful feedback at the call site instead of an optimistic
   * local write that is later rejected by the server witness or quarantined on
   * materialization.
   *
   * Fails CLOSED on any directory/infra error while access control is enforced
   * (audit finding #2): the precheck denies the write rather than letting it
   * through optimistically. The server witness (Tier 1) and
   * quarantine-on-materialization (Tier 2) remain the authoritative enforcers,
   * and the user can retry once the directory is reachable again.
   *
   * `getBeforeDoc`/`getAfterDoc` are lazy so the (potentially costly) Automerge
   * -> JS materialization is skipped entirely when the active policy has no
   * Tier 2 (`withfields`) content rule for this operation/database.
   */
  private async assertWriteAllowed(input: {
    op: RuleType;
    signerKey: string;
    isAuthor: boolean;
    bypass?: boolean;
    getBeforeDoc?: () => Record<string, unknown> | null;
    getAfterDoc?: () => Record<string, unknown> | null;
  }): Promise<void> {
    if (input.bypass) return;
    const decision = await this.evaluateClientWriteAccess(input);
    if (decision && !decision.allowed) {
      throw new AccessDeniedError(input.op, this.store.getId(), decision);
    }
  }

  /**
   * Resolve the `decryptionKeyId` for a `doc_create`: the caller's explicit key
   * when given, else the policy-configured default for this database (see
   * `getEffectiveDefaultCreateKeyId` on the directory), else the legacy
   * `"default"`. The policy default is a create-time convenience only; read/write
   * access is governed by key possession (distribution + rotation, §13), not the
   * server. Directory ACL writes always pass an explicit key, so this never
   * re-enters the directory for them.
   */
  private async resolveCreateKeyId(
    options: CreateOptions,
    docId?: string,
  ): Promise<string> {
    if (
      options.recipients !== undefined &&
      options.decryptionKeyId !== undefined
    ) {
      throw new Error(
        "createDocument: recipients and decryptionKeyId are mutually exclusive",
      );
    }
    if (options.groupKeyDocId !== undefined) {
      if (options.recipients !== undefined || options.decryptionKeyId !== undefined) {
        throw new Error(
          "createDocument: groupKeyDocId is mutually exclusive with recipients and decryptionKeyId",
        );
      }
      return await this.requireGroupKey(options.groupKeyDocId);
    }
    if (options.recipients !== undefined) {
      return sealedKeyId(docId ?? options.id ?? "pending");
    }
    if (options.decryptionKeyId !== undefined) return options.decryptionKeyId;
    try {
      const directory = await this.tenant.openDirectory();
      const getEffectiveDefaultCreateKeyId =
        directory.getEffectiveDefaultCreateKeyId?.bind(directory);
      if (getEffectiveDefaultCreateKeyId) {
        const fromPolicy = await getEffectiveDefaultCreateKeyId(
          this.store.getId(),
        );
        if (fromPolicy !== undefined) return fromPolicy;
      }
    } catch (error) {
      this.logger.debug(
        `[ACL] default create-key lookup skipped (directory error): ${error}`,
      );
    }
    return "default";
  }

  /**
   * The key id of a group document's key series, after checking that the group
   * document is a sealed document of this database and that the caller is a member.
   */
  private async requireGroupKey(groupKeyDocId: string): Promise<string> {
    if (!CUSTOM_DOC_ID_REGEX.test(groupKeyDocId) && !/^[a-z0-9_]+$/.test(groupKeyDocId)) {
      throw new Error(`createDocument: invalid groupKeyDocId "${groupKeyDocId}"`);
    }
    const keyId = sealedKeyId(groupKeyDocId);
    const groupEntries = await this.scanAllMetadata(this.store, { docId: groupKeyDocId });
    const groupCreate = groupEntries.find((entry) => entry.entryType === "doc_create");
    if (!groupCreate || groupCreate.decryptionKeyId !== keyId) {
      throw new Error(
        `createDocument: group document "${groupKeyDocId}" does not exist in this database or was not created with recipients`,
      );
    }
    this.groupKeyMisses.delete(keyId);
    await this.ingestSealed(keyId, groupEntries);
    if (!(await this.tenant.hasDecryptionKey(keyId))) {
      throw new Error(
        `createDocument: you are not a member of group document "${groupKeyDocId}"`,
      );
    }
    return keyId;
  }

  private async prepareSealedCreate(
    options: CreateOptions,
    docId: string,
    keyId: string,
    now: number,
    signerPublicKey: string,
  ): Promise<
    | {
        encryptFor: Record<
          string,
          import("./userkeys/sealedTypes").EncryptForEntry
        >;
        recipients: EntryRecipients;
      }
    | undefined
  > {
    if (options.recipients === undefined) return undefined;
    const tenant = this.tenant as BaseMindooTenant;
    const resolved = await resolveRecipientSpecs({
      tenant,
      specs: options.recipients,
      options: options.recipientOptions,
      addedBy: signerPublicKey,
      now,
    });
    const dek = tenant.getCryptoAdapter().getRandomValues(new Uint8Array(32));
    // Once per sealed create (a mail gateway logs one per delivered message).
    this.logger.debug("[sealed] prepareSealedCreate", {
      docId,
      keyId,
      includeSelf: options.recipientOptions?.includeSelf !== false,
      userTargets: resolved.targets.map((target) => ({
        kind: target.kind,
        id: target.id,
      })),
      skipped: resolved.skipped,
    });
    const recipients = await sealToTargets({
      tenant,
      generations: [dek],
      targets: resolved.targets,
      epoch: 1,
    });
    tenant.rememberSealedGenerations(keyId, [dek]);
    return { encryptFor: resolved.encryptFor, recipients };
  }

  /**
   * Evaluate the full client-side (Tier 1 + Tier 2) write ruleset for a
   * candidate write, returning the {@link AccessDecision}. Returns `null` only
   * when access control is not enforced for this database (callers treat `null`
   * as "allowed"). When access control IS enforced but the directory cannot be
   * consulted, it returns a DENY decision (fail closed, audit finding #2). The
   * `getBeforeDoc`/`getAfterDoc` materializers are only invoked when the active
   * policy has a Tier 2 (`withfields`) content rule for this op/db.
   */
  private async evaluateClientWriteAccess(input: {
    op: RuleType;
    signerKey: string;
    isAuthor: boolean;
    getBeforeDoc?: () => Record<string, unknown> | null;
    getAfterDoc?: () => Record<string, unknown> | null;
  }): Promise<AccessDecision | null> {
    if (!(await this.isAclEnforced())) return null;
    const dbid = this.store.getId();
    try {
      const directory = await this.tenant.openDirectory();
      const evaluateClientAccess =
        directory.evaluateClientAccess?.bind(directory);
      if (!evaluateClientAccess) return null;
      // Only materialize the before/after documents when a content rule needs
      // them; pure Tier 1 (identity/op) checks never read the doc.
      let needContent = true;
      if (typeof directory.hasWriteContentRules === "function") {
        needContent = await directory.hasWriteContentRules(input.op, dbid);
      }
      const beforeDoc =
        needContent && input.getBeforeDoc ? input.getBeforeDoc() : null;
      const afterDoc =
        needContent && input.getAfterDoc ? input.getAfterDoc() : null;
      return await evaluateClientAccess({
        op: input.op,
        dbid,
        signingKey: input.signerKey,
        // Head selector, NOT Date.now(): un-witnessed directory revisions get a
        // provisional trusted time stamped at fold time, which can land AFTER a
        // wall clock captured here; an at-`now` node would then miss just-written
        // policy docs. Same rationale as the provisional-entry judgment below.
        trustedTime: Number.MAX_SAFE_INTEGER,
        isAuthor: input.isAuthor,
        beforeDoc,
        afterDoc,
      });
    } catch (error) {
      // Fail closed (audit finding #2): access control IS enforced here (checked
      // above), so a directory error during the write precheck must not let the
      // write through optimistically. Deny now; the user can retry once the
      // directory is reachable again. The server witness remains the
      // authoritative backstop.
      this.logger.warn(
        `[ACL] write precheck failed, denying (fail closed): ${error}`,
      );
      return {
        allowed: false,
        reason: "directory unavailable during write precheck; failing closed",
        tier: "tier1",
      };
    }
  }

  /** The "access control not enforced" allow decision returned by the
   * non-throwing `canCreate`/`canChange`/`canDelete` prediction helpers. */
  private static readonly ACL_NOT_ENFORCED_DECISION: AccessDecision = {
    allowed: true,
    reason: "access control not enforced",
    tier: "tier1",
  };

  /**
   * Predict whether a `createDocument` would be allowed by the active write
   * policy, without writing anything (docs/accesscontrol.md §9). Lets a UI
   * disable a Save action and surface `decision.reason` up front. The returned
   * decision mirrors what {@link createDocument} would enforce.
   */
  async canCreate(options: CreateOptions = {}): Promise<AccessDecision> {
    const keyId = await this.resolveCreateKeyId(options);
    const useCustomSigningKey =
      options.signingKeyPair !== undefined &&
      options.signingKeyPassword !== undefined;
    const signerKey = useCustomSigningKey
      ? options.signingKeyPair!.publicKey
      : (await this.tenant.getCurrentUserId()).userSigningPublicKey;
    const afterValues: Record<string, unknown> = { _attachments: [] };
    if (options.initialValues) {
      for (const [k, v] of Object.entries(options.initialValues)) {
        if (!k.startsWith("_") && v !== undefined) {
          afterValues[k] = this.readTypedValues(v);
        }
      }
    }
    const decision = await this.evaluateClientWriteAccess({
      op: "doc_create",
      signerKey,
      isAuthor: true,
      getAfterDoc: () => afterValues,
    });
    return decision ?? BaseMindooDB.ACL_NOT_ENFORCED_DECISION;
  }

  /**
   * Predict whether applying `candidateAfter` as the document's next state via
   * {@link changeDoc} would be allowed by the active write policy, without
   * writing anything. `candidateAfter` is the intended full "after" document
   * (e.g. the edited JSON in a database-browser editor).
   */
  async canChange(
    doc: MindooDoc,
    candidateAfter: Record<string, unknown>,
    signingKeyPair?: SigningKeyPair,
  ): Promise<AccessDecision> {
    const docId = doc.getId();
    const signerKey = signingKeyPair
      ? signingKeyPair.publicKey
      : (await this.tenant.getCurrentUserId()).userSigningPublicKey;
    const before = doc.getData() as unknown as Record<string, unknown>;
    const decision = await this.evaluateClientWriteAccess({
      op: "doc_change",
      signerKey,
      isAuthor: await this.resolveIsAuthor(
        docId,
        signerKey,
        Number.MAX_SAFE_INTEGER,
      ),
      getBeforeDoc: () => before,
      getAfterDoc: () => candidateAfter,
    });
    return decision ?? BaseMindooDB.ACL_NOT_ENFORCED_DECISION;
  }

  async addRecipients(
    doc: MindooDoc,
    recipients: RecipientSpec[],
    options?: RecipientChangeOptions,
  ): Promise<RecipientChangeResult> {
    this.assertNotDraft("addRecipients");
    return this.mutateRecipients(doc, "add", recipients, options);
  }

  async removeRecipients(
    doc: MindooDoc,
    recipients: RecipientSpec[],
    options?: RecipientChangeOptions,
  ): Promise<RecipientChangeResult> {
    this.assertNotDraft("removeRecipients");
    return this.mutateRecipients(doc, "remove", recipients, options);
  }

  async setRecipients(
    doc: MindooDoc,
    recipients: RecipientSpec[],
    options?: RecipientChangeOptions,
  ): Promise<RecipientChangeResult> {
    this.assertNotDraft("setRecipients");
    return this.mutateRecipients(doc, "set", recipients, options);
  }

  async createDepositKey(groupDocId: string): Promise<DepositKeyInfo> {
    this.assertNotDraft("createDepositKey");
    const { info, fields } = await generateDepositKey(this.tenant.getCryptoAdapter(), groupDocId, Date.now());
    await this.createDocument({
      id: info.docId,
      assumeUniqueId: true,
      groupKeyDocId: groupDocId,
      initialValues: fields,
    });
    const imported = await importDepositPrivateKey(this.tenant.getCryptoAdapter(), info.docId, fields);
    if (imported) {
      this.tenant.registerDepositUnwrapKey(info.fingerprint, imported.privateKey);
      this.depositKeysRegistered.set(info.fingerprint, sealedKeyId(groupDocId));
    }
    return info;
  }

  async listDepositKeys(groupDocId?: string): Promise<DepositKeyInfo[]> {
    await this.syncStoreChanges();
    const keys: DepositKeyInfo[] = [];
    for (const docId of await this.getAllDocumentIds()) {
      if (!docId.startsWith(DEPOSIT_KEY_DOC_PREFIX)) continue;
      try {
        const doc = await this.getDocument(docId);
        const info = depositKeyInfoOf(docId, doc.getData() as Record<string, unknown>);
        if (!info || (groupDocId && info.groupDocId !== groupDocId)) continue;
        if (doc.getDecryptionKeyId() !== sealedKeyId(info.groupDocId)) continue;
        const actual = await fingerprintPublicKeyPem(info.publicKeyPem, this.tenant.getCryptoAdapter().getSubtle());
        if (actual !== info.fingerprint) continue;
        keys.push(info);
      } catch {
        // not readable
      }
    }
    return keys.sort((left, right) => right.createdAt - left.createdAt || left.docId.localeCompare(right.docId));
  }

  async revealHistory(
    doc: MindooDoc,
    recipients: RecipientSpec[],
    options?: RecipientChangeOptions,
  ): Promise<RecipientChangeResult> {
    this.assertNotDraft("revealHistory");
    return this.mutateRecipients(doc, "reveal", recipients, options);
  }

  async recipientsNeedRepair(doc: MindooDoc): Promise<RecipientRepairNeed | null> {
    const keyId = doc.getDecryptionKeyId();
    if (!isSealedKeyId(keyId) || groupKeyDocIdOf(keyId, doc.getId()) !== undefined) return null;
    const tenant = this.tenant as BaseMindooTenant;
    if (tenant.getSealedGenerations(keyId).length === 0) return null;
    const internalDoc = this.getCachedDocument(doc.getId()) ?? (await this.loadDocumentInternal(doc.getId()));
    if (!internalDoc || internalDoc.isDeleted) return null;
    const blocks = (await this.scanAllMetadata(this.store, { docId: doc.getId() }))
      .map((entry) => entry.recipients)
      .filter((block): block is EntryRecipients => !!block && hasRecipientWraps(block));
    const newest = newestRecipientBlock(await this.scanAllMetadata(this.store, { docId: doc.getId() }));
    if (!newest) return null;
    const topBundles = new Set(blocks.filter((block) => block.epoch === newest.epoch).map((block) => block.bundle));
    const wrapped = new Set(allRecipientWraps(newest).map((wrap) => wrap.keyFingerprint));
    const map = readEncryptFor(internalDoc.doc as unknown as MindooDocPayload);
    const missing: string[] = [];
    const stale: string[] = [];
    const activeSpecs: RecipientSpec[] = [];
    const activeLabels: string[] = [];
    // A member removed and added again keeps the removed entry with the same key:
    // that key is wrapped for the active entry, not stale.
    const activeFingerprints = new Set(
      Object.values(map)
        .filter((entry) => !entry.removedAt && entry.keyFingerprint)
        .map((entry) => entry.keyFingerprint as string),
    );
    for (const [id, entry] of Object.entries(map)) {
      const label = entry.label ?? id;
      if (entry.removedAt) {
        if (entry.keyFingerprint && wrapped.has(entry.keyFingerprint) && !activeFingerprints.has(entry.keyFingerprint)) {
          stale.push(label);
        }
        continue;
      }
      if (entry.keyFingerprint && wrapped.has(entry.keyFingerprint)) continue;
      activeSpecs.push(entry.kind === "device" ? { device: entry.keyFingerprint ?? id, label: entry.label } : label);
      activeLabels.push(label);
    }
    if (activeSpecs.length) {
      // The stored fingerprint may be an older User-Key generation: count the
      // reader as wrapped when the newest block wraps their current key.
      const resolved = await resolveRecipientSpecs({
        tenant,
        specs: activeSpecs,
        options: { includeSelf: false, strict: false },
        addedBy: "",
        now: semanticNow(),
      });
      const current = new Set(resolved.targets.filter((target) => wrapped.has(target.keyFingerprint)).map((target) => target.id));
      for (const [index, label] of activeLabels.entries()) {
        const target = resolved.targets.find(
          (candidate) => candidate.id === label || candidate.label === label || candidate.stableId === label,
        );
        if (!target || !current.has(target.id)) missing.push(activeLabels[index]);
      }
    }
    const need = { forked: topBundles.size > 1, missing, stale };
    return need.forked || missing.length || stale.length ? need : null;
  }

  async repairRecipients(doc: MindooDoc, options?: RecipientChangeOptions): Promise<RecipientChangeResult> {
    this.assertNotDraft("repairRecipients");
    return this.mutateRecipients(doc, "repair", [], options);
  }

  async canChangeRecipients(
    doc: MindooDoc,
    next: RecipientSpec[],
  ): Promise<AccessDecision> {
    const after = { ...(doc.getData() as unknown as Record<string, unknown>) };
    after[ENCRYPT_FOR_FIELD] = {
      ...(readEncryptFor(after) as Record<string, unknown>),
    };
    return this.canChange(doc, after);
  }

  private async mutateRecipients(
    doc: MindooDoc,
    mode: "add" | "remove" | "set" | "reveal" | "repair",
    specs: RecipientSpec[],
    options?: RecipientChangeOptions,
  ): Promise<RecipientChangeResult> {
    this.assertWritable("changeDoc");
    const changeMessage = encodeChangeAttribution(options?.attribution);
    if (!isSealedKeyId(doc.getDecryptionKeyId())) {
      throw new Error(
        "Recipient mutators require a document created with `recipients`",
      );
    }
    const groupDocId = groupKeyDocIdOf(doc.getDecryptionKeyId(), doc.getId());
    if (groupDocId !== undefined) {
      throw new Error(
        `Document ${doc.getId()} uses the key series of group document ${groupDocId}; change the recipients there`,
      );
    }
    const tenant = this.tenant as BaseMindooTenant;
    const docId = doc.getId();
    let internalDoc =
      this.getCachedDocument(docId) ?? (await this.loadDocumentInternal(docId));
    if (!internalDoc || internalDoc.isDeleted) {
      throw new DocumentNotFoundError(docId);
    }
    const now = semanticNow();
    const signer =
      options?.signingKeyPair?.publicKey ??
      (await this.tenant.getCurrentUserId()).userSigningPublicKey;
    // A repair names nobody: it re-seals for the readers already on the list.
    const resolved =
      mode === "repair"
        ? { targets: [] as ResolvedWrapTarget[], skipped: [] as Awaited<ReturnType<typeof resolveRecipientSpecs>>["skipped"] }
        : await resolveRecipientSpecs({
            tenant,
            specs,
            options: {
              includeSelf: mode === "set" ? options?.includeSelf !== false : false,
              strict: options?.strict,
            },
            addedBy: signer,
            now,
          });
    const currentMap = readEncryptFor(
      internalDoc.doc as unknown as MindooDocPayload,
    );
    const activeIds = new Set(
      Object.entries(currentMap)
        .filter(([, e]) => !e.removedAt)
        .map(([id]) => id.split("#")[0]),
    );
    const addedTargets: ResolvedWrapTarget[] = [];
    const removedStableIds: string[] = [];
    const matchesTarget = (
      id: string,
      entry: { label?: string; keyFingerprint?: string },
      target: ResolvedWrapTarget,
    ): boolean => {
      const base = id.split("#")[0];
      return (
        target.stableId === base ||
        target.id === base ||
        (!!entry.label && target.id === entry.label) ||
        (!!entry.keyFingerprint &&
          target.keyFingerprint === entry.keyFingerprint)
      );
    };
    if (mode === "add" || mode === "set") {
      for (const target of resolved.targets) {
        if (!activeIds.has(target.stableId) && !activeIds.has(target.id))
          addedTargets.push(target);
      }
    }
    const revealedIds: string[] = [];
    if (mode === "reveal") {
      for (const [id, entry] of Object.entries(currentMap)) {
        if (entry.removedAt || !entry.historyFrom) continue;
        if (resolved.targets.some((target) => matchesTarget(id, entry, target))) {
          revealedIds.push(id);
        }
      }
    }
    if (mode === "remove") {
      for (const [id, entry] of Object.entries(currentMap)) {
        if (entry.removedAt) continue;
        if (
          resolved.targets.some((target) => matchesTarget(id, entry, target))
        ) {
          removedStableIds.push(id.split("#")[0]);
        }
      }
    } else if (mode === "set") {
      const nextIds = new Set(
        resolved.targets.flatMap((t) => [t.stableId, t.id]),
      );
      for (const [id, entry] of Object.entries(currentMap)) {
        if (entry.removedAt) continue;
        const base = id.split("#")[0];
        const keep = resolved.targets.some((target) =>
          matchesTarget(id, entry, target),
        );
        if (!keep && !nextIds.has(base)) removedStableIds.push(base);
      }
    }
    const withoutHistory =
      (mode === "add" || mode === "set") &&
      addedTargets.length > 0 &&
      (options?.history ?? DEFAULT_RECIPIENT_HISTORY) === "none";
    // A repair (after concurrent recipient changes) always seals a new
    // generation for exactly the current readers.
    const rotate = removedStableIds.length > 0 || withoutHistory || mode === "repair";
    const heldSeries = tenant.getSealedSeries
      ? tenant.getSealedSeries(internalDoc.decryptionKeyId)
      : tenant
          .getSealedGenerations(internalDoc.decryptionKeyId)
          .map((key, index, all) => ({ epoch: all.length - index, key }));
    if (heldSeries.length === 0) {
      throw new Error(
        "Cannot change recipients: the current document key is not in this session",
      );
    }
    // The epoch comes from the store, not from the cached document.
    const newestBlock =
      newestRecipientBlock(await this.scanAllMetadata(this.store, { docId })) ??
      internalDoc.sealedRecipients;
    let epoch = Math.max(newestBlock?.epoch ?? 0, heldSeries[0].epoch);
    if (heldSeries[0].epoch < epoch) {
      throw new Error(
        "Cannot change recipients: this replica does not hold the current document key yet; sync first",
      );
    }
    // What this replica can seal: the contiguous run of generations that ends at
    // the current epoch. A member who joined without the earlier history holds a
    // shorter run; readers entitled to more keep taking the older generations
    // from the earlier recipient blocks (see ingestSealedFromEntries).
    let series = heldSeries;
    let run: Array<{ epoch: number; key: Uint8Array }> = [];
    for (const entry of heldSeries) {
      if (run.length > 0 && entry.epoch !== run[run.length - 1].epoch - 1) break;
      run.push(entry);
    }
    if (rotate) {
      const nextDek = tenant
        .getCryptoAdapter()
        .getRandomValues(new Uint8Array(32));
      epoch += 1;
      run = [{ epoch, key: nextDek }, ...run];
      series = [{ epoch, key: nextDek }, ...heldSeries];
    }
    /** Oldest epoch this replica can hand to anyone. */
    const sealFrom = run[run.length - 1].epoch;
    const generations = run.map((entry) => entry.key);
    const addedHistoryFrom = withoutHistory
      ? epoch
      : sealFrom > 1
        ? sealFrom
        : undefined;
    // Revealing reaches as far back as the caller's own history.
    const revealTo = sealFrom > 1 ? sealFrom : undefined;
    for (const id of [...revealedIds]) {
      if ((currentMap[id]?.historyFrom ?? 1) <= sealFrom) {
        revealedIds.splice(revealedIds.indexOf(id), 1);
      }
    }

    const historyFromByStable = new Map<string, number>();
    for (const [id, entry] of Object.entries(currentMap)) {
      if (entry.removedAt || !entry.historyFrom) continue;
      const from = revealedIds.includes(id) ? revealTo : entry.historyFrom;
      if (!from) continue;
      historyFromByStable.set(id.split("#")[0], from);
      if (entry.keyFingerprint) historyFromByStable.set(entry.keyFingerprint, from);
    }
    const remainingByStable = new Map<string, ResolvedWrapTarget>();
    const existingSpecs = Object.entries(currentMap)
      .filter(([, e]) => !e.removedAt)
      .map(([id, e]) =>
        e.kind === "device"
          ? { device: e.keyFingerprint ?? id, label: e.label }
          : (e.label ?? id),
      );
    if (existingSpecs.length > 0) {
      const existingResolved = await resolveRecipientSpecs({
        tenant,
        specs: existingSpecs,
        options: { includeSelf: false, strict: false },
        addedBy: signer,
        now,
      });
      for (const target of existingResolved.targets)
        remainingByStable.set(target.stableId, target);
    }
    for (const [stableId, target] of remainingByStable) {
      const from =
        historyFromByStable.get(stableId) ??
        historyFromByStable.get(target.keyFingerprint);
      if (from) remainingByStable.set(stableId, { ...target, historyFrom: from });
    }
    for (const target of addedTargets)
      remainingByStable.set(
        target.stableId,
        addedHistoryFrom ? { ...target, historyFrom: addedHistoryFrom } : target,
      );
    for (const id of removedStableIds) {
      remainingByStable.delete(id);
      for (const [stableId, target] of [...remainingByStable.entries()]) {
        if (
          target.id === id ||
          target.stableId === id ||
          target.keyFingerprint === id
        ) {
          remainingByStable.delete(stableId);
        }
      }
    }
    const remaining = [...remainingByStable.values()];
    if (remaining.length === 0) {
      throw new Error("Refusing to leave a sealed document with no recipients");
    }
    const recipientsBlock = await sealToTargets({
      tenant,
      generations,
      targets: remaining,
      epoch,
      // Keys of concurrent branches travel along, for readers added later.
      extra: tenant.getSealedForkKeys(internalDoc.decryptionKeyId),
    });
    tenant.rememberSealedGenerations(
      internalDoc.decryptionKeyId,
      series.map((entry) => entry.key),
      recipientsBlock,
      series.map((entry) => entry.epoch),
    );

    const headsBeforeChange = Automerge.getHeads(internalDoc.doc);
    // Another change of this document may have made the cached Automerge document
    // outdated while this one awaited the recipients (two parts of an app adding people at
    // once): recover the way every other mutator does instead of failing.
    const newDoc = this.runChangeWithOutdatedDocRecovery(internalDoc, (current) => Automerge.change(
      current,
      { message: changeMessage },
      (draft: MindooDocPayload) => {
        if (addedTargets.length > 0) {
          const addMap: Record<
            string,
            import("./userkeys/sealedTypes").EncryptForEntry
          > = {};
          for (const target of addedTargets) {
            addMap[target.stableId] = {
              kind: target.kind,
              addedAt: now,
              addedBy: signer,
              keyFingerprint: target.keyFingerprint,
              ...(target.label ? { label: target.label } : {}),
              ...(addedHistoryFrom ? { historyFrom: addedHistoryFrom } : {}),
            };
          }
          applyEncryptForAdds(draft, addMap, epoch);
        }
        if (revealedIds.length > 0) {
          const map = draft[ENCRYPT_FOR_FIELD] as Record<
            string,
            import("./userkeys/sealedTypes").EncryptForEntry
          >;
          for (const id of revealedIds) {
            if (!map[id]) continue;
            if (revealTo) map[id].historyFrom = revealTo;
            else delete map[id].historyFrom;
          }
        }
        if (removedStableIds.length > 0) {
          applyEncryptForRemoves(draft, removedStableIds, now, signer);
        }
        if (options?.change) {
          // Content edits from the caller happen in a follow-up changeDoc; the
          // recipient field itself is the carrier entry.
        }
        draft._lastModified = now;
      },
    ));
    await this.persistDocumentChange({
      internalDoc,
      newDoc,
      now,
      headsBeforeChange,
      useCustomKey: !!(options?.signingKeyPair && options.signingKeyPassword),
      signingKeyPair: options?.signingKeyPair,
      signingKeyPassword: options?.signingKeyPassword,
      successMessage: "recipients updated",
      bypassPrecheck: options?.bypassAccessControlPrecheck,
      recipients: recipientsBlock,
      // Readers added without history cannot decrypt the older entries of this
      // document itself: a snapshot under the new key gives them its current state.
      forceSnapshot: withoutHistory,
    });
    if (options?.change) {
      await this.changeDoc(this.wrapDocument(internalDoc), options.change, {
        signingKeyPair: options.signingKeyPair,
        signingKeyPassword: options.signingKeyPassword,
        bypassAccessControlPrecheck: options.bypassAccessControlPrecheck,
        attribution: options.attribution,
      });
    }
    const wrapped = this.wrapDocument(internalDoc);
    return {
      epoch,
      rotated: rotate,
      added: wrapped
        .getRecipients()
        .filter((r) =>
          addedTargets.some((t) => t.keyFingerprint === r.keyFingerprint),
        ),
      removed: Object.entries(
        readEncryptFor(internalDoc.doc as unknown as MindooDocPayload),
      )
        .filter(
          ([id, e]) =>
            e.removedAt && removedStableIds.includes(id.split("#")[0]),
        )
        .map(([id, e]) => ({
          kind: e.kind === "device" ? ("device" as const) : ("user" as const),
          id: e.kind === "device" ? (e.keyFingerprint ?? id) : id,
          keyFingerprint: e.keyFingerprint ?? "",
          label: e.label,
          addedInEpoch: epoch,
          sealed: false,
        })),
      skipped: resolved.skipped,
      entryId: "",
    };
  }

  /**
   * Predict whether deleting `doc` via {@link deleteDocument} would be allowed
   * by the active write policy, without writing anything.
   */
  async canDelete(
    doc: MindooDoc,
    signingKeyPair?: SigningKeyPair,
  ): Promise<AccessDecision> {
    const docId = doc.getId();
    const signerKey = signingKeyPair
      ? signingKeyPair.publicKey
      : (await this.tenant.getCurrentUserId()).userSigningPublicKey;
    const current = doc.getData() as unknown as Record<string, unknown>;
    const decision = await this.evaluateClientWriteAccess({
      op: "doc_delete",
      signerKey,
      isAuthor: await this.resolveIsAuthor(
        docId,
        signerKey,
        Number.MAX_SAFE_INTEGER,
      ),
      getBeforeDoc: () => current,
      getAfterDoc: () => current,
    });
    return decision ?? BaseMindooDB.ACL_NOT_ENFORCED_DECISION;
  }

  /**
   * Predict whether undeleting `doc` via {@link undeleteDocument} would be
   * allowed by the active write policy, without writing anything.
   */
  async canUndelete(
    doc: MindooDoc,
    signingKeyPair?: SigningKeyPair,
  ): Promise<AccessDecision> {
    const docId = doc.getId();
    const signerKey = signingKeyPair
      ? signingKeyPair.publicKey
      : (await this.tenant.getCurrentUserId()).userSigningPublicKey;
    const current = doc.getData() as unknown as Record<string, unknown>;
    const decision = await this.evaluateClientWriteAccess({
      op: "doc_undelete",
      signerKey,
      isAuthor: await this.resolveIsAuthor(
        docId,
        signerKey,
        Number.MAX_SAFE_INTEGER,
      ),
      getBeforeDoc: () => current,
      getAfterDoc: () => current,
    });
    return decision ?? BaseMindooDB.ACL_NOT_ENFORCED_DECISION;
  }

  /**
   * Resolve the signing public key of the document's original creator and the
   * trusted time of the `doc_create` entry, used to set `$author` (`isAuthor`)
   * at grant level. Cached per document; returns `null` if the create entry
   * isn't present yet (in which case `isAuthor` is treated as false).
   */
  private async resolveCreatorInfo(
    docId: string,
  ): Promise<{ signingKey: string; trustedTime: number } | null> {
    const cached = this.creatorInfoCache.get(docId);
    if (cached) return cached;
    try {
      const metas = await this.scanAllMetadata(this.store, { docId });
      const createMeta = metas.find((m) => m.entryType === "doc_create");
      const createKey = createMeta?.createdByPublicKey ?? null;
      if (!createMeta || !createKey) return null;
      const trustedTime = createMeta.receivedAt ?? createMeta.createdAt;
      const info = { signingKey: createKey, trustedTime };
      this.creatorInfoCache.set(docId, info);
      return info;
    } catch (error) {
      this.logger.debug(
        `[ACL] creator-key resolution failed for ${docId}: ${error}`,
      );
      return null;
    }
  }

  /**
   * Whether `signerKey` is the document author at grant level: the creator is
   * resolved at the `doc_create` trusted time, the signer at `signerTrustedTime`.
   */
  private async resolveIsAuthor(
    docId: string,
    signerKey: string,
    signerTrustedTime: number,
  ): Promise<boolean> {
    const creator = await this.resolveCreatorInfo(docId);
    if (!creator) return false;
    try {
      const directory = await this.tenant.openDirectory();
      if (typeof directory.isSamePerson === "function") {
        return directory.isSamePerson({
          creatorSigningKey: creator.signingKey,
          signerSigningKey: signerKey,
          creatorTrustedTime: creator.trustedTime,
          signerTrustedTime,
        });
      }
    } catch (error) {
      this.logger.debug(
        `[ACL] grant-level $author resolution failed for ${docId}: ${error}`,
      );
    }
    return creator.signingKey === signerKey;
  }

  /** @deprecated kept as a thin wrapper for any remaining device-key callers. */
  private async resolveCreatorSigningKey(
    docId: string,
  ): Promise<string | null> {
    const info = await this.resolveCreatorInfo(docId);
    return info?.signingKey ?? null;
  }

  /**
   * Replace one document's quarantine records with the verdict of the pass that
   * just ended.
   *
   * Whole-group replacement rather than appending, because a pass re-derives the
   * complete verdict for the document: appending would duplicate every record
   * on every re-materialization, and would never drop the record of an entry
   * that has since become acceptable.
   *
   * Writes nothing when the verdict is unchanged. That is not just thrift — the
   * checkpoint is rewritten whenever this marks it dirty, and a document is
   * re-materialized often, so marking dirty on an unchanged verdict would turn
   * every read of a quarantined document into a checkpoint write.
   */
  private commitQuarantineForDoc(
    docId: string,
    records: QuarantineRecord[],
  ): void {
    const previous = this.quarantineLog.get(docId);
    if (records.length === 0) {
      if (previous) {
        this.quarantineLog.delete(docId);
        this.cacheMetaDirty = true;
      }
      return;
    }

    const kept =
      records.length > MAX_QUARANTINE_RECORDS_PER_DOC
        ? records.slice(0, MAX_QUARANTINE_RECORDS_PER_DOC)
        : records;

    // Compare the verdict, not the record objects: `recordedAt` is a wall-clock
    // stamp that differs on every pass and would make every verdict look new.
    const verdictOf = (list: readonly QuarantineRecord[]): string =>
      list.map((rec) => `${rec.entryId}\u0000${rec.reason}`).join("\u0001");
    if (previous && verdictOf(previous) === verdictOf(kept)) {
      return;
    }

    this.quarantineLog.set(docId, kept);
    if (!previous) {
      while (this.quarantineLog.size > MAX_QUARANTINE_DOCS) {
        // Map iteration is insertion-ordered, so this is the oldest document.
        const oldest = this.quarantineLog.keys().next();
        if (oldest.done || oldest.value === docId) break;
        this.quarantineLog.delete(oldest.value);
      }
    }
    this.cacheMetaDirty = true;

    for (const rec of kept) {
      console.log(
        `[MindooDB][ACL] Quarantined entry ${rec.entryId} (doc ${rec.docId}): ${rec.reason} — ${rec.detail}`,
      );
    }
  }

  /**
   * Materialize a document through the access-control (Tier 2) path
   * (docs/accesscontrol.md §10). Entries are evaluated deterministically in
   * trusted-time order; an entry is quarantined if it violates a rule, fails
   * op-type re-derivation, or causally depends on a quarantined entry
   * (cascade). The accepted set is therefore a causally-closed prefix identical
   * across replicas, which is what makes "quarantine on receipt" safe under
   * eventual consistency.
   *
   * Snapshots are intentionally bypassed here and the document is rebuilt from
   * individually-verified lifecycle entries (the spec's fallback), so a snapshot
   * can never smuggle content past Tier 2.
   *
   * @returns the materialized {@link InternalDoc} (or `null` if nothing is
   *   accepted / the document is absent), or `undefined` when access control is
   *   not enforced (caller uses the optimized fast path).
   */
  private maybeMaterializeWithAccessControl(
    docId: string,
    allEntryMetadata: StoreEntryMetadata[],
  ): Promise<{ doc: InternalDoc | null; cacheable: boolean } | undefined> {
    return this.withoutDirectorySync(() => this.materializeWithAccessControl(docId, allEntryMetadata));
  }

  /** Run `judge` (access-control verdicts) with directory syncs of this tenant returning at once. */
  private async withoutDirectorySync<T>(judge: () => Promise<T>): Promise<T> {
    // The rules are read from `directory`, and every directory lookup syncs it
    // first. Materialization runs inside a sync run (of `directory` itself, or
    // of `userdirectory` started from the directory's own run through the
    // User-Key reconcile), so such a lookup could wait for a run that waits for
    // it. While this tenant materializes under access control, directory syncs
    // return at once and lookups read the directory index as it is, as during
    // a sealed ingest.
    const tenant = this.ownerTenant as object;
    aclMaterializeDepth.set(tenant, (aclMaterializeDepth.get(tenant) ?? 0) + 1);
    try {
      return await judge();
    } finally {
      aclMaterializeDepth.set(tenant, (aclMaterializeDepth.get(tenant) ?? 1) - 1);
    }
  }

  /** The access-control judgment of one document's entries (docs/accesscontrol.md §10). */
  private createVerdictFold(
    directory: VerdictDirectory,
    docId: string,
    options: Partial<VerdictFoldHost> & { content?: "check" | "assume-valid" } = {},
  ): DocumentVerdictFold {
    const { content, ...overrides } = options;
    return new DocumentVerdictFold(
      {
        dbid: this.store.getId(),
        logger: this.logger,
        subtle: this.getSubtle(),
        directory,
        now: () => semanticNow(),
        trustedAuthorKey: (publicKey, trustedTime) => this.getOrImportPublicKey(publicKey, trustedTime),
        guestKey: (entry) => this.guestTicketVerifyKey(entry),
        verifySignature: (key, entry) => this.verifyEntrySignatureWithKey(key, entry),
        decrypt: (entry) => this.tenant.decryptPayload(entry.encryptedData, entry.decryptionKeyId),
        toJs: (doc) => this.convertAutomergeToJS(doc) as unknown as Record<string, unknown>,
        ...overrides,
      },
      docId,
      content,
    );
  }

  private async materializeWithAccessControl(
    docId: string,
    allEntryMetadata: StoreEntryMetadata[],
  ): Promise<{ doc: InternalDoc | null; cacheable: boolean } | undefined> {
    if (!(await this.isAclEnforced())) return undefined;

    const directory = await this.tenant.openDirectory();
    if (!directory.evaluateClientAccess) return undefined;

    // Lifecycle entries only, folded in deterministic causal order (see
    // compareVerdictOrder). The version-aware head/`now` selection only matters
    // for the changefeed stamp and the directory state an entry is judged
    // against, not for this order.
    const dataEntries = allEntryMetadata
      .filter((m) => this.isDocumentReplayEntry(m))
      .sort(compareVerdictOrder);
    if (dataEntries.length === 0) {
      // Nothing left to judge (e.g. the history was purged), so no verdict can
      // stand either.
      this.commitQuarantineForDoc(docId, []);
      return { doc: null, cacheable: true };
    }

    const fetched = await this.store.getEntries(dataEntries.map((m) => m.id));
    const entryById = new Map(fetched.map((e) => [e.id, e]));

    // `fold.cacheable` is the fail-closed self-healing (audit finding #2): when
    // a validation step cannot be completed (directory/witness adapter threw),
    // the affected entry is quarantined for THIS pass, but the result must not
    // be cached, so the next load retries and recovers.
    const fold = this.createVerdictFold(directory as VerdictDirectory, docId, {
      onUntrustedAuthor: (publicKey) => this.recordPendingUntrustedAuthor(publicKey, docId),
      onAccepted: (entry) => {
        const parsed = parseDocEntryId(entry.id);
        if (parsed) {
          this.registerAutomergeHashMapping(docId, parsed.automergeHash, entry.id);
        }
      },
    });
    await fold.judge(dataEntries, entryById);
    const { doc: currentDoc, accepted: acceptedMeta, records: quarantineRecords, cacheable } = fold;

    // The pass is over and `quarantineRecords` is this document's full verdict,
    // including the empty verdict that retires an earlier one.
    this.commitQuarantineForDoc(docId, quarantineRecords);

    if (currentDoc === null) {
      // The create was quarantined or absent: the document is logically absent.
      return { doc: null, cacheable };
    }

    const payload = currentDoc as unknown as MindooDocPayload;
    const isDeleted = this.computeIsDeletedFromMetadata(acceptedMeta);
    const lastAccepted = acceptedMeta[acceptedMeta.length - 1];
    const lastModified =
      (payload._lastModified as number) ||
      (lastAccepted ? lastAccepted.createdAt : semanticNow());
    const witnessState = metadataWitnessState(acceptedMeta);

    return {
      doc: {
        id: docId,
        doc: currentDoc,
        // The first accepted entry is the document's doc_create.
        createdAt: acceptedMeta[0]?.createdAt ?? lastModified,
        lastModified,
        decryptionKeyId: acceptedMeta[0]?.decryptionKeyId ?? "default",
        isDeleted,
        awaitingWitness: witnessState.awaitingWitness,
        witnessed: witnessState.witnessed,
      },
      cacheable,
    };
  }

  /**
   * Internal method to load a document from the content-addressed store
   */
  /** Whether no new entries of `docId` were indexed since `generation` was read. */
  private isEntryGenerationCurrent(docId: string, generation: number): boolean {
    return (this.docEntryGeneration.get(docId) ?? 0) === generation;
  }

  /**
   * The L2 path caches inside {@link tryLoadFromL2}; when entries were
   * indexed while it ran, take the (outdated) result back out of L1.
   */
  private dropCachedLoadIfSuperseded(
    docId: string,
    generation: number,
    loaded: InternalDoc,
  ): void {
    if (
      this.isEntryGenerationCurrent(docId, generation) ||
      this.docCache.get(docId) !== loaded
    ) {
      return;
    }
    this.docCache.delete(docId);
    this.dirtyDocIds.delete(docId);
  }

  /**
   * Materialize a document, sharing a load that is already running for it.
   *
   * Several readers often want the same document at the same moment: the
   * summary buffer and the full-text index follow the same changefeed after
   * every sync page, each with its own prefetch window. Without sharing, both
   * windows miss the L1 cache for documents the other is still loading and
   * each materializes them, so a first sync with both indexes paid every
   * document twice. A load is only shared while no newer entries for the
   * document were indexed since it started, so no caller gets a state older
   * than its call.
   */
  private loadDocumentInternal(
    docId: string,
    persist: boolean = true,
  ): Promise<InternalDoc | null> {
    const generation = this.docEntryGeneration.get(docId) ?? 0;
    const inFlight = this.documentLoadsInFlight.get(docId);
    let promise: Promise<InternalDoc | null>;
    if (inFlight && inFlight.generation === generation) {
      promise = inFlight.promise;
    } else {
      const started = this.loadDocumentUncoalesced(docId, persist).finally(() => {
        if (this.documentLoadsInFlight.get(docId)?.promise === started) {
          this.documentLoadsInFlight.delete(docId);
        }
      });
      this.documentLoadsInFlight.set(docId, { generation, promise: started });
      promise = started;
    }
    if (!persist) {
      return promise;
    }
    // A regular read of a document a scan materialized (shared load or L1
    // hit) wants it in the persistent cache as usual.
    return promise.then((loaded) => {
      if (loaded?.scanOnly && this.docCache.get(docId) === loaded) {
        delete loaded.scanOnly;
        this.markDocDirty(docId);
      }
      return loaded;
    });
  }

  private async loadDocumentUncoalesced(
    docId: string,
    persist: boolean = true,
  ): Promise<InternalDoc | null> {
    const startedAt = Date.now();
    const cacheCheckStartedAt = Date.now();
    // Short-circuit on the visibility layer: a doc marked
    // `"inaccessible"` is logically absent for this database, regardless
    // of whether L1/L2 still hold a cached copy. This keeps the public
    // contract of `loadDocumentInternal` aligned with `getDocument` /
    // `getAllDocumentIds`.
    if (this.index.get(docId)?.accessState === "inaccessible") {
      return null;
    }
    if (this.docCache.has(docId)) {
      this.logger.debug(
        `Document ${docId} found in cache, returning cached version`,
      );
      const cached = this.getCachedDocument(docId)!;
      // Belt-and-braces: even if the index says visible, recheck the
      // KeyBag before returning plaintext. Catches races where a key
      // was just removed but the index has not been reconciled yet.
      if (!(await this.keyForCachedDocument(cached))) {
        await this.purgeMaterializedDocument(docId);
        return null;
      }
      this.performanceCallback?.onDocumentLoad?.({
        docId,
        cacheHit: true,
        metadataEntriesScanned: 0,
        replayEntriesLoaded: 0,
        snapshotUsed: false,
        cacheCheckTime: Date.now() - cacheCheckStartedAt,
        storeQueryTime: 0,
        entryLoadTime: 0,
        signatureVerificationTime: 0,
        decryptionTime: 0,
        automergeTime: 0,
        totalTime: Date.now() - startedAt,
      });
      return cached;
    }

    // L1 missed. Try the persistent L2 cache before falling through to
    // the full signature-verify + decrypt + Automerge-replay pipeline.
    // The L2 path either returns a ready-to-use InternalDoc (already
    // promoted into L1) or null - in which case we proceed below.
    const entryGeneration = this.docEntryGeneration.get(docId) ?? 0;
    const l2Doc = await this.tryLoadFromL2(docId);
    if (l2Doc !== null) {
      this.dropCachedLoadIfSuperseded(docId, entryGeneration, l2Doc);
      this.performanceCallback?.onDocumentLoad?.({
        docId,
        cacheHit: true,
        metadataEntriesScanned: 0,
        replayEntriesLoaded: 0,
        snapshotUsed: false,
        cacheCheckTime: Date.now() - cacheCheckStartedAt,
        storeQueryTime: 0,
        entryLoadTime: 0,
        signatureVerificationTime: 0,
        decryptionTime: 0,
        automergeTime: 0,
        totalTime: Date.now() - startedAt,
      });
      return l2Doc;
    }

    this.logger.debug(
      `===== Starting to load document ${docId} from store =====`,
    );
    const cacheCheckTime = Date.now() - cacheCheckStartedAt;
    let storeQueryTime = 0;
    let entryLoadTime = 0;
    let signatureVerificationTime = 0;
    let decryptionTime = 0;
    let automergeTime = 0;

    // Get all entry metadata for this document
    // TODO: Implement loading from last snapshot if available
    this.logger.debug(`Getting all entry hashes for document ${docId}`);
    const storeQueryStartedAt = Date.now();
    // The sync walk may already have read this document's full metadata; on a
    // network-backed store that saves one request per document.
    const allEntryMetadata =
      this.takeScannedEntryMetadata(docId) ??
      (await this.scanAllMetadata(this.store, { docId }));
    storeQueryTime += Date.now() - storeQueryStartedAt;
    this.logger.debug(
      `Found ${allEntryMetadata.length} total entry hashes for document ${docId}`,
    );

    if (allEntryMetadata.length === 0) {
      this.logger.debug(
        `No entry hashes found for document ${docId}, returning null`,
      );
      this.performanceCallback?.onDocumentLoad?.({
        docId,
        cacheHit: false,
        metadataEntriesScanned: 0,
        replayEntriesLoaded: 0,
        snapshotUsed: false,
        cacheCheckTime,
        storeQueryTime,
        entryLoadTime,
        signatureVerificationTime,
        decryptionTime,
        automergeTime,
        totalTime: Date.now() - startedAt,
      });
      return null;
    }

    // Log all entry types
    const entryTypes = allEntryMetadata
      .map((em) => `${em.entryType}@${em.createdAt}`)
      .join(", ");
    this.logger.debug(`Entry types for ${docId}: ${entryTypes}`);

    await this.ingestSealed(
      allEntryMetadata.find((em) => em.entryType === "doc_create")
        ?.decryptionKeyId ?? allEntryMetadata[0].decryptionKeyId,
      allEntryMetadata,
    );
    const loadKeyId =
      allEntryMetadata.find((em) => em.entryType === "doc_create")
        ?.decryptionKeyId ?? allEntryMetadata[0].decryptionKeyId;
    if (
      isSealedKeyId(loadKeyId) &&
      !(await this.tenant.hasDecryptionKey(loadKeyId))
    ) {
      this.logger.debug(
        `Document ${docId} is sealed and not unwrapable; treating as missing`,
      );
      const existing = this.index.get(docId);
      if (existing?.accessState === "visible") {
        await this.purgeMaterializedDocument(docId);
        this.updateIndex(
          docId,
          existing.lastModified,
          true,
          loadKeyId,
          "inaccessible",
        );
        this.cacheMetaDirty = true;
        this.cacheManager?.markDirty();
      }
      return null;
    }

    // Access-control materialization (docs/accesscontrol.md §10): when the
    // tenant has access control active, materialize through the Tier 2
    // quarantine path (deterministic per-entry evaluation + cascade) instead of
    // the optimized batch path. Returns `undefined` when ACL is not enforced,
    // in which case we fall through to the normal fast path below.
    const aclResult = await this.maybeMaterializeWithAccessControl(
      docId,
      allEntryMetadata,
    );
    if (aclResult !== undefined) {
      const aclDoc = aclResult.doc;
      // Only cache a fully-validated result. A transient validation failure
      // (audit finding #2) leaves `cacheable` false so the next load retries.
      if (
        aclDoc &&
        aclResult.cacheable &&
        this.isEntryGenerationCurrent(docId, entryGeneration)
      ) {
        await this.storeCachedDocument(aclDoc);
        this.markDocDirty(docId);
      }
      this.performanceCallback?.onDocumentLoad?.({
        docId,
        cacheHit: false,
        metadataEntriesScanned: allEntryMetadata.length,
        replayEntriesLoaded: allEntryMetadata.length,
        snapshotUsed: false,
        cacheCheckTime,
        storeQueryTime,
        entryLoadTime,
        signatureVerificationTime,
        decryptionTime,
        automergeTime,
        totalTime: Date.now() - startedAt,
      });
      return aclDoc;
    }

    const metadataById = new Map(
      allEntryMetadata.map((meta) => [meta.id, meta]),
    );
    const planStartedAt = Date.now();
    const materializationPlan = computeDocumentMaterializationPlan(
      docId,
      allEntryMetadata,
      {
        includeDiagnostics: true,
      },
    );
    const planTime = Date.now() - planStartedAt;
    this.performanceCallback?.onSyncOperation?.({
      operation: "planDocumentMaterialization",
      time: planTime,
      details: {
        docId,
        metadataEntriesScanned: allEntryMetadata.length,
        replayEntriesLoaded: materializationPlan.entryIdsToApply.length,
        snapshotEntryId: materializationPlan.snapshotEntryId,
        diagnostics: materializationPlan.diagnostics,
      },
    });
    let startFromSnapshot = materializationPlan.snapshotEntryId !== null;
    const snapshotMeta = materializationPlan.snapshotEntryId
      ? metadataById.get(materializationPlan.snapshotEntryId) || null
      : null;
    if (startFromSnapshot && !snapshotMeta) {
      this.logger.warn(
        `Planner referenced snapshot ${materializationPlan.snapshotEntryId} not found in metadata for ${docId}; falling back to replay without snapshot`,
      );
      startFromSnapshot = false;
    }
    if (startFromSnapshot && snapshotMeta) {
      this.logger.debug(
        `Planner selected snapshot ${snapshotMeta.id} for ${docId}`,
      );
    } else {
      this.logger.debug(`Planner did not select a snapshot for ${docId}`);
    }
    const entriesToLoad = materializationPlan.entryIdsToApply
      .map((id) => metadataById.get(id))
      .filter((m): m is StoreEntryMetadata => m !== undefined);
    this.logger.debug(
      `Planner returned ${entriesToLoad.length} replay entries for ${docId}; diagnostics=${JSON.stringify(materializationPlan.diagnostics || {})}`,
    );

    // Load the snapshot first if we have one
    let doc: AutomergeTypes.Doc<MindooDocPayload> | undefined = undefined;
    // The snapshot bytes the document was loaded from, for the load budget.
    let loadedSnapshotBytes: Uint8Array | null = null;
    if (startFromSnapshot && snapshotMeta) {
      this.logger.debug(`Loading snapshot for document ${docId}`);
      const snapshotLoadStartedAt = Date.now();
      const snapshotEntries = await this.fetchEntries([snapshotMeta.id]);
      entryLoadTime += Date.now() - snapshotLoadStartedAt;
      this.logger.debug(
        `Retrieved ${snapshotEntries.length} snapshot entry(s) from store`,
      );
      if (snapshotEntries.length > 0) {
        const snapshotData = snapshotEntries[0];

        // Admin-only mode: only accept snapshots signed by admin
        let isValid = false;
        if (await this.shouldSkipLoadedEntryForBuiltin(snapshotData)) {
          this.logger.warn(
            `Admin-only DB: skipping snapshot ${snapshotData.id} not signed by admin key`,
          );
        } else {
          // Verify signature against the encrypted snapshot (no decryption needed)
          // We sign the encrypted payload, so anyone can verify signatures without decryption keys
          const signatureStartedAt = Date.now();
          isValid = await this.verifyEntrySignatureForDb(
            snapshotData,
            snapshotData.encryptedData,
          );
          signatureVerificationTime += Date.now() - signatureStartedAt;
        }
        if (!isValid) {
          this.logger.warn(
            `Invalid signature for snapshot ${snapshotData.id}, falling back to loading from scratch`,
          );
          // Fall back to loading from scratch
          startFromSnapshot = false;
        } else {
          this.logger.debug(`Snapshot signature valid, decrypting snapshot`);
          // Decrypt snapshot (only after signature verification passes)
          const decryptStartedAt = Date.now();
          const decryptedSnapshot = await this.tenant.decryptPayload(
            snapshotData.encryptedData,
            snapshotData.decryptionKeyId,
          );
          decryptionTime += Date.now() - decryptStartedAt;
          this.logger.debug(
            `Decrypted snapshot (${snapshotData.encryptedData.length} -> ${decryptedSnapshot.length} bytes)`,
          );

          // Load snapshot using Automerge.load()
          // This deserializes a full document snapshot from binary data
          // According to Automerge docs: load() is equivalent to init() followed by loadIncremental()
          this.logger.debug(`Loading snapshot into Automerge document`);
          // A document too large for this process must not reach Automerge:
          // a panicking load ends the wasm instance for every document.
          assertDocumentLoadWithinBudget(docId, decryptedSnapshot, []);
          const automergeStartedAt = Date.now();
          doc = Automerge.load<MindooDocPayload>(decryptedSnapshot);
          automergeTime += Date.now() - automergeStartedAt;
          loadedSnapshotBytes = decryptedSnapshot;
          if (this.isDebugEnabled())
            this.logger.debug(
              `Successfully loaded snapshot, document heads: ${JSON.stringify(Automerge.getHeads(doc))}`,
            );

          // Mandatory snapshot-head verification (docs/accesscontrol.md §10): the
          // decoded heads must exactly equal the declared snapshotHeadHashes, so
          // a snapshot cannot smuggle unauthorized content. On mismatch, discard
          // the snapshot and load from scratch via individually-verified entries.
          if (
            !snapshotHeadsMatch(
              Automerge.getHeads(doc),
              snapshotData.snapshotHeadHashes,
            )
          ) {
            this.logger.warn(
              `Snapshot ${snapshotData.id} heads do not match declared snapshotHeadHashes, loading from scratch`,
            );
            doc = undefined;
            loadedSnapshotBytes = null;
            startFromSnapshot = false;
          } else {
            // Register the snapshot's automerge hash -> entry ID mapping
            const parsed = parseDocEntryId(snapshotData.id);
            if (parsed) {
              this.registerAutomergeHashMapping(
                docId,
                parsed.automergeHash,
                snapshotData.id,
              );
            }
            this.registerSnapshotHeadHashMappings(snapshotData);
          }
        }
      }
    }

    // If we don't have a snapshot, start from scratch
    if (!doc) {
      this.logger.debug(`Initializing new Automerge document for ${docId}`);
      doc = Automerge.init<MindooDocPayload>();
      if (this.isDebugEnabled())
        this.logger.debug(
          `Initialized empty document, heads: ${JSON.stringify(Automerge.getHeads(doc))}`,
        );
    }

    // Load and apply all entries
    this.logger.debug(
      `Fetching ${entriesToLoad.length} entries from store for document ${docId}`,
    );
    const entryLoadStartedAt = Date.now();
    const entries = await this.fetchEntries(entriesToLoad.map((em) => em.id));
    entryLoadTime += Date.now() - entryLoadStartedAt;
    this.logger.debug(
      `Retrieved ${entries.length} entries from store for document ${docId}`,
    );
    this.logger.debug(
      `Loading document ${docId}: found ${entries.length} entries to apply (${startFromSnapshot ? "starting from snapshot" : "starting from scratch"})`,
    );

    // Log current document state before applying entries
    if (this.isDebugEnabled())
      this.logger.debug(
        `Document state before applying entries: heads=${JSON.stringify(Automerge.getHeads(doc!))}`,
      );

    // Filter entries for admin-only mode first
    const validEntries: StoreEntry[] = [];
    for (const entryData of entries) {
      if (await this.shouldSkipLoadedEntryForBuiltin(entryData)) {
        this.logger.warn(
          `Admin-only DB: skipping entry ${entryData.id} not signed by admin key`,
        );
        continue;
      }
      validEntries.push(entryData);
    }

    if (validEntries.length === 0) {
      this.logger.debug(`No valid entries to process for document ${docId}`);
    } else {
      // Batch signature verification with key caching
      // Group entries by public key to import each key only once
      this.logger.debug(
        `Verifying ${validEntries.length} signatures in parallel with key caching`,
      );
      const entriesByPublicKey = new Map<string, StoreEntry[]>();
      for (const entryData of validEntries) {
        if (!entriesByPublicKey.has(entryData.createdByPublicKey)) {
          entriesByPublicKey.set(entryData.createdByPublicKey, []);
        }
        entriesByPublicKey.get(entryData.createdByPublicKey)!.push(entryData);
      }

      // Import all unique public keys in parallel (with caching)
      const keyImportResults = await Promise.all(
        Array.from(entriesByPublicKey.keys()).map(async (publicKey) => {
          const cryptoKey = await this.getOrImportPublicKey(publicKey);
          return { publicKey, cryptoKey };
        }),
      );

      // Create a map of public key -> CryptoKey for quick lookup
      const keyMap = new Map<string, CryptoKey>();
      for (const { publicKey, cryptoKey } of keyImportResults) {
        if (cryptoKey) {
          keyMap.set(publicKey, cryptoKey);
        } else {
          // Author key not (yet) trusted by the directory: the entries below
          // will be skipped. Record the author so a later grantaccess sync
          // can re-materialize this document (reconcileAuthorTrust).
          this.recordPendingUntrustedAuthor(publicKey, docId);
        }
      }

      // Verify all signatures in parallel using cached keys
      const signatureStartedAt = Date.now();
      const signatureVerificationResults = await Promise.all(
        validEntries.map(async (entryData) => {
          const cryptoKey = keyMap.get(entryData.createdByPublicKey);
          if (!cryptoKey) {
            // Not trusted now. A device whose certificate was withdrawn later
            // still counts for what it signed while certified (judged per
            // entry at its witness time, docs/userkeys.md §9.6).
            return {
              entryData,
              isValid: await this.verifyEntrySignatureForDb(entryData, entryData.encryptedData),
            };
          }

          const isValid = await this.verifyEntrySignatureWithKey(
            cryptoKey,
            entryData,
          );
          return { entryData, isValid };
        }),
      );
      signatureVerificationTime += Date.now() - signatureStartedAt;

      // Filter out entries with invalid signatures
      const verifiedEntries = signatureVerificationResults
        .filter(({ isValid }) => {
          if (!isValid) {
            this.logger.warn(`Invalid signature for entry, skipping`);
          }
          return isValid;
        })
        .map(({ entryData }) => entryData);

      if (verifiedEntries.length === 0) {
        this.logger.debug(
          `No entries with valid signatures for document ${docId}`,
        );
      } else {
        // Parallel decryption - decrypt all entries concurrently
        // Automerge handles dependency buffering internally, so we can decrypt all in parallel
        this.logger.debug(
          `Decrypting ${verifiedEntries.length} entries in parallel`,
        );
        const decryptionStartedAt = Date.now();
        const decryptionResults = await Promise.all(
          verifiedEntries.map(async (entryData) => {
            const decryptedPayload = await this.tenant.decryptPayload(
              entryData.encryptedData,
              entryData.decryptionKeyId,
            );
            return { entryData, decryptedPayload };
          }),
        );
        decryptionTime += Date.now() - decryptionStartedAt;

        // Collect change bytes and register automerge hash mappings
        const changeBytes: Uint8Array[] = [];
        for (const { entryData, decryptedPayload } of decryptionResults) {
          changeBytes.push(decryptedPayload);

          // Register the automerge hash -> entry ID mapping for future dependency resolution
          const parsed = parseDocEntryId(entryData.id);
          if (parsed) {
            this.registerAutomergeHashMapping(
              docId,
              parsed.automergeHash,
              entryData.id,
            );
          }
        }

        // Batch apply all changes at once - Automerge handles dependency ordering
        if (changeBytes.length > 0) {
          this.logger.debug(
            `Applying ${changeBytes.length} changes to document ${docId} using applyChangesInSlices`,
          );
          assertDocumentLoadWithinBudget(docId, loadedSnapshotBytes, changeBytes);
          try {
            const automergeStartedAt = Date.now();
            // In slices: one huge batch can exhaust Automerge's memory
            // (see applyChangesInSlices).
            doc = applyChangesInSlices<MindooDocPayload>(doc!, changeBytes);
            automergeTime += Date.now() - automergeStartedAt;
            this.logger.debug(
              `Successfully applied ${changeBytes.length} changes to document ${docId}`,
            );
            if (this.isDebugEnabled())
              this.logger.debug(
                `Document state after applying changes: heads=${JSON.stringify(Automerge.getHeads(doc!))}`,
              );
          } catch (error) {
            this.logger.error(
              `Error applying changes to document ${docId}:`,
              error,
            );
            this.logger.error(`Number of changes: ${changeBytes.length}`);
            throw error;
          }
        }
      }
    }

    // Extract metadata from document (doc is guaranteed to be defined at this point)
    this.logger.debug(`All entries applied successfully for document ${docId}`);
    if (this.isDebugEnabled())
      this.logger.debug(
        `Final document heads: ${JSON.stringify(Automerge.getHeads(doc!))}`,
      );
    const payload = doc! as unknown as MindooDocPayload;

    const isDeleted = this.computeIsDeletedFromMetadata(allEntryMetadata);
    this.logger.debug(`Document ${docId} isDeleted: ${isDeleted}`);

    // The authoritative decryptionKeyId comes from the doc_create entry's metadata,
    // not from the Automerge payload (which does not store encryption metadata).
    const createEntry = allEntryMetadata.find(
      (em) => em.entryType === "doc_create",
    );
    const decryptionKeyId = createEntry
      ? createEntry.decryptionKeyId
      : "default";
    // Get lastModified from payload, or use the timestamp of the last entry
    const lastEntry = entries.length > 0 ? entries[entries.length - 1] : null;
    const lastModified =
      (payload._lastModified as number) ||
      (lastEntry ? lastEntry.createdAt : semanticNow());
    // Get createdAt from the first entry
    const firstEntry = allEntryMetadata.length > 0 ? allEntryMetadata[0] : null;
    const createdAt = firstEntry ? firstEntry.createdAt : lastModified;

    this.logger.debug(
      `Document ${docId} metadata: createdAt=${createdAt}, lastModified=${lastModified}, decryptionKeyId=${decryptionKeyId}`,
    );

    const witnessState = metadataWitnessState(allEntryMetadata);
    const internalDoc: InternalDoc = {
      id: docId,
      doc: doc!, // doc is guaranteed to be defined at this point
      createdAt,
      lastModified,
      decryptionKeyId,
      isDeleted,
      awaitingWitness: witnessState.awaitingWitness,
      witnessed: witnessState.witnessed,
      sealedRecipients: newestRecipientBlock(allEntryMetadata),
    };

    // Update cache (unless newer entries were indexed meanwhile: then this
    // result is already outdated and the next read materializes again)
    if (this.isEntryGenerationCurrent(docId, entryGeneration)) {
      await this.storeCachedDocument(internalDoc);
      // Scan loads (index builds) keep the document in L1 only: marking it
      // dirty would write every document of a full pass to the persistent
      // L2 cache on eviction. While the background warmer is running, the
      // L2 cache is being filled anyway: persist then, so the warmer does
      // not materialize the same document a second time.
      if (persist || this.warmerPromise !== null) {
        this.markDocDirty(docId);
      } else {
        internalDoc.scanOnly = true;
      }
      this.logger.debug(
        `===== Successfully loaded document ${docId} and cached it =====`,
      );
    } else {
      this.logger.debug(
        `===== Loaded document ${docId}; not cached, newer entries were indexed during the load =====`,
      );
    }
    this.performanceCallback?.onDocumentLoad?.({
      docId,
      cacheHit: false,
      metadataEntriesScanned: allEntryMetadata.length,
      replayEntriesLoaded: entriesToLoad.length,
      snapshotUsed: startFromSnapshot && snapshotMeta !== null,
      cacheCheckTime,
      storeQueryTime,
      entryLoadTime,
      signatureVerificationTime,
      decryptionTime,
      automergeTime,
      totalTime: Date.now() - startedAt,
    });

    return internalDoc;
  }

  /**
   * Convert an Automerge document to a plain JS object, converting Text objects to strings.
   * If using native Automerge (react-native-automerge-generated), this uses the native
   * materialize() method which properly converts Text objects to strings.
   * Falls back to direct access if native backend is not available.
   */
  private convertAutomergeToJS(
    doc: AutomergeTypes.Doc<MindooDocPayload>,
  ): MindooDocPayload {
    // Check if this document has a native Automerge handle attached
    // The native implementation attaches metadata with Symbol.for('_am_meta')
    const STATE = Symbol.for("_am_meta");
    const meta = (doc as any)[STATE];

    if (meta && meta.handle && typeof meta.handle.materialize === "function") {
      // Use native materialize() which properly converts Text objects to strings
      try {
        // materialize() returns fresh objects, so the scalar wrappers can be
        // replaced in place.
        const materialized = meta.handle.materialize("/");
        return this.normalizeAutomergeScalars(
          materialized,
        ) as MindooDocPayload;
      } catch (error) {
        console.error("[MindooDB] Failed to materialize document:", error);
        // Fall through to direct access
      }
    }

    // Fallback: walk the document. Automerge Text must become a string — treating
    // it as a nested object recurses into character indexes / internals and can
    // yield `{}` for bodySketch (blank page after saving text).
    return this.convertAutomergeValueToJS(doc, 0) as MindooDocPayload;
  }

  private convertAutomergeValueToJS(value: unknown, depth: number): unknown {
    if (value === null || value === undefined) return value;
    if (
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean"
    )
      return value;
    if (value instanceof Uint8Array) return value;
    if (value instanceof Date) return new Date(value.getTime());
    if (this.isAutomergeCounter(value) || this.isAutomergeImmutableString(value)) {
      return this.readAutomergeScalar(value);
    }
    if (depth > 40) return null;
    const automerge = Automerge as {
      isText?: (candidate: unknown) => boolean;
      isRawString?: (candidate: unknown) => boolean;
    };
    if (automerge.isText?.(value) || automerge.isRawString?.(value))
      return String(value);
    if (Array.isArray(value)) {
      return value.map((item) =>
        this.convertAutomergeValueToJS(item, depth + 1),
      );
    }
    if (typeof value !== "object") return value;
    const record = value as Record<string, unknown>;
    if (
      typeof (record as { length?: unknown }).length === "number" &&
      typeof (value as { concat?: unknown }).concat === "function" &&
      record.kind === undefined &&
      typeof (value as { toString?: () => string }).toString === "function"
    ) {
      const asString = String(value);
      if (asString && asString !== "[object Object]") return asString;
    }
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(record)) {
      if (key.startsWith("_")) continue;
      result[key] = this.convertAutomergeValueToJS(record[key], depth + 1);
    }
    return result;
  }

  /**
   * Wrap an internal document in the MindooDoc interface.
   * This is the read-only wrapper - write methods throw errors.
   */
  private wrapDocument(internalDoc: InternalDoc): MindooDoc {
    const db = this;
    const docId = internalDoc.id;

    // Create a read-only proxy that throws on any modification attempts
    const createReadOnlyProxy = (
      target: MindooDocPayload,
    ): MindooDocPayload => {
      return new Proxy(target, {
        set: (_target, prop) => {
          throw new Error(
            `Cannot modify property '${String(prop)}' on read-only document. Use changeDoc() to modify documents.`,
          );
        },
        deleteProperty: (_target, prop) => {
          throw new Error(
            `Cannot delete property '${String(prop)}' on read-only document. Use changeDoc() to modify documents.`,
          );
        },
        get: (target, prop) => {
          const value = (target as Record<string | symbol, unknown>)[prop];
          // Counters read as plain numbers and immutable strings as strings;
          // their wrappers would otherwise surface as `{ value }` / `{ val }`
          // after structured cloning.
          if (
            db.isAutomergeCounter(value) ||
            db.isAutomergeImmutableString(value)
          ) {
            return db.readAutomergeScalar(value);
          }
          // Hand out a copy: a Proxy around a Date breaks every Date method
          // ("this is not a Date object").
          if (value instanceof Date) {
            return new Date(value.getTime());
          }
          // Recursively wrap nested objects (but not arrays or special types)
          if (
            value !== null &&
            typeof value === "object" &&
            !Array.isArray(value) &&
            !(value instanceof Uint8Array)
          ) {
            return createReadOnlyProxy(value as MindooDocPayload);
          }
          return value;
        },
      }) as MindooDocPayload;
    };

    const wrapped: MindooDoc = {
      getDatabase: () => db,
      getId: () => docId,
      getCreatedAt: () => internalDoc.createdAt,
      getLastModified: () => internalDoc.lastModified,
      getDecryptionKeyId: () => internalDoc.decryptionKeyId,
      isDeleted: () => internalDoc.isDeleted,
      isAccessible: () => internalDoc.accessible ?? true,
      isAwaitingWitness: () => internalDoc.awaitingWitness ?? false,
      isWitnessed: () => internalDoc.witnessed ?? false,
      isSealed: () =>
        isSealedKeyId(internalDoc.decryptionKeyId) &&
        groupKeyDocIdOf(internalDoc.decryptionKeyId, internalDoc.id) === undefined,
      getGroupKeyDocId: () => groupKeyDocIdOf(internalDoc.decryptionKeyId, internalDoc.id),
      getRecipients: () =>
        resolveRecipientsFromPayload(
          internalDoc.doc as unknown as MindooDocPayload,
          internalDoc.sealedRecipients,
        ),
      getRecipientEpoch: () => internalDoc.sealedRecipients?.epoch ?? 0,
      isEncryptedFor: (users: string | string[]) =>
        isSealedKeyId(internalDoc.decryptionKeyId) &&
        isPayloadEncryptedFor(
          internalDoc.doc as unknown as MindooDocPayload,
          internalDoc.sealedRecipients,
          Array.isArray(users) ? users : [users],
        ),
      getHeads: () => Automerge.getHeads(internalDoc.doc),
      getData: () => {
        // Convert Automerge document to plain JS object, converting Text
        // objects to strings. Memoized per InternalDoc and invalidated via
        // the document's Automerge heads, so repeated getData() calls on an
        // unchanged doc skip the full re-materialization.
        const headsKey = Automerge.getHeads(internalDoc.doc).join(",");
        if (
          internalDoc.jsCache === undefined ||
          internalDoc.jsCacheHeads !== headsKey
        ) {
          internalDoc.jsCache = this.convertAutomergeToJS(internalDoc.doc);
          internalDoc.jsCacheHeads = headsKey;
        }
        return createReadOnlyProxy(internalDoc.jsCache);
      },

      // ========== Attachment Write Methods ==========
      // These throw errors in the read-only wrapper

      addAttachment: async () => {
        throw new Error(
          "addAttachment() can only be called within changeDoc() callback",
        );
      },

      addAttachmentStream: async () => {
        throw new Error(
          "addAttachmentStream() can only be called within changeDoc() callback",
        );
      },

      removeAttachment: async () => {
        throw new Error(
          "removeAttachment() can only be called within changeDoc() callback",
        );
      },

      appendToAttachment: async () => {
        throw new Error(
          "appendToAttachment() can only be called within changeDoc() callback",
        );
      },

      setAttachmentExtractedText: () => {
        throw new Error(
          "setAttachmentExtractedText() can only be called within changeDoc() callback",
        );
      },

      getFieldType: (path: string | Array<string | number>) => {
        const segments = typeof path === "string" ? [path] : [...path];
        this.validateJsonPath(segments, "getFieldType");
        return this.fieldTypeAt(internalDoc.doc, segments);
      },

      updateText: () => {
        throw new Error(
          "updateText() can only be called within changeDoc() callback; use applyJsonPatch() with textSplice outside of it",
        );
      },

      incrementCounter: () => {
        throw new Error(
          "incrementCounter() can only be called within changeDoc() callback; use applyJsonPatch() with counterIncrement outside of it",
        );
      },

      // ========== Attachment Read Methods ==========
      // These work in the read-only wrapper

      getAttachments: (): AttachmentReference[] => {
        const payload = internalDoc.doc as unknown as MindooDocPayload;
        return (payload._attachments as AttachmentReference[]) || [];
      },

      getAttachment: async (attachmentId: string): Promise<Uint8Array> => {
        return db.getAttachmentForRefInternal(
          db.getAttachmentRefFromDoc(internalDoc, attachmentId),
        );
      },

      getAttachmentRange: async (
        attachmentId: string,
        startByte: number,
        endByte: number,
      ): Promise<Uint8Array> => {
        return db.getAttachmentRangeForRefInternal(
          db.getAttachmentRefFromDoc(internalDoc, attachmentId),
          startByte,
          endByte,
        );
      },

      streamAttachment: (
        attachmentId: string,
        startOffset: number = 0,
      ): AsyncGenerator<Uint8Array, void, unknown> => {
        return db.streamAttachmentForRefInternal(
          db.getAttachmentRefFromDoc(internalDoc, attachmentId),
          startOffset,
        );
      },
    };
    this.wrappedInternalDocs.set(wrapped, internalDoc);
    return wrapped;
  }

  /**
   * Build a lightweight read-only tombstone for a now-inaccessible index entry
   * (docs/accesscontrol.md §13): a document that was readable before but whose
   * decryption key the current KeyBag no longer holds (e.g. a revoked key).
   * Emitted by {@link iterateChangesSince} so incremental consumers get a
   * removal signal. Per the design rule it reports `isDeleted() === true`,
   * `isAccessible() === false`, `getData() === {}` (the plaintext is purged,
   * never materialized) and `getHeads() === []` — backed by an empty Automerge
   * document so it never touches the underlying ciphertext or the document cache.
   */
  /**
   * A document whose key is missing although the index holds it as readable:
   * forget its plaintext and flip the index entry to `"inaccessible"` (as the
   * missing-key branch of the sync does), so listings drop it and a key that
   * arrives later reveals it through `reconcileKeyVisibility`.
   */
  private async markUndecryptableDocument(entry: DocumentIndexEntry): Promise<void> {
    this.noteInaccessibleDocument(entry.docId);
    const current = this.index.get(entry.docId);
    if (current?.accessState !== "visible") return;
    await this.purgeMaterializedDocument(entry.docId);
    this.updateIndex(entry.docId, current.lastModified, true, current.decryptionKeyId, "inaccessible");
    this.cacheMetaDirty = true;
    this.cacheManager?.markDirty();
  }

  private buildInaccessibleDoc(entry: DocumentIndexEntry): MindooDoc {
    const internalDoc: InternalDoc = {
      id: entry.docId,
      doc: Automerge.init<MindooDocPayload>(),
      createdAt: 0,
      lastModified: entry.lastModified,
      decryptionKeyId: entry.decryptionKeyId,
      isDeleted: true,
      accessible: false,
    };
    return this.wrapDocument(internalDoc);
  }

  /**
   * Build a lightweight read-only tombstone for a deleted document, emitted
   * by {@link iterateChangesSince} instead of materializing the deleted
   * body. Reports `isDeleted() === true`, `isAccessible() === true` and
   * `getData() === {}` — the counterpart to {@link buildInaccessibleDoc} for
   * genuine deletions (distinguish the two via `isAccessible()`). Consumers
   * that need the last state of a deleted document can use
   * {@link iterateDocumentHistory} or {@link getDocumentAtTimestamp}.
   */
  /** Shared empty payload of placeholder documents (never changed). */
  private emptyPayload: AutomergeTypes.Doc<MindooDocPayload> | null = null;

  /** Placeholder for a document its iteration consumer prepared (no data). */
  private buildPreparedDoc(entry: DocumentIndexEntry): MindooDoc {
    this.emptyPayload ??= Automerge.init<MindooDocPayload>();
    return this.wrapDocument({
      id: entry.docId,
      doc: this.emptyPayload,
      createdAt: 0,
      lastModified: entry.lastModified,
      decryptionKeyId: entry.decryptionKeyId,
      isDeleted: false,
      awaitingWitness: entry.awaitingWitness ?? false,
      witnessed: entry.witnessed ?? false,
    });
  }

  /**
   * Hand a document the user just wrote to the summary buffer while it is
   * in memory (see DocumentSummaryStore.prepareDocument). Call after
   * updateIndex, so the index holds the document's new changefeed position.
   */
  private prepareSummaryEntry(internalDoc: InternalDoc): void {
    const store = this.summaryStore;
    if (!store || internalDoc.isDeleted) {
      return;
    }
    const entry = this.index.get(internalDoc.id);
    if (!entry || entry.isDeleted || entry.accessState !== "visible" || entry.lastModified !== internalDoc.lastModified) {
      return;
    }
    store.prepareDocument(internalDoc.id, this.wrapDocument(internalDoc), entry.changeSeq);
  }

  private buildDeletedDoc(entry: DocumentIndexEntry): MindooDoc {
    const internalDoc: InternalDoc = {
      id: entry.docId,
      doc: Automerge.init<MindooDocPayload>(),
      createdAt: 0,
      lastModified: entry.lastModified,
      decryptionKeyId: entry.decryptionKeyId,
      isDeleted: true,
      awaitingWitness: entry.awaitingWitness ?? false,
      witnessed: entry.witnessed ?? false,
    };
    return this.wrapDocument(internalDoc);
  }

  /**
   * Get an attachment reference by ID from a document's _attachments array.
   */
  private async getAttachmentRefInternal(
    docId: string,
    attachmentId: string,
  ): Promise<AttachmentReference> {
    const internalDoc =
      this.getCachedDocument(docId) ?? (await this.loadDocumentInternal(docId));
    if (!internalDoc) {
      throw new Error(
        `Document ${docId} not found while reading attachment ${attachmentId}`,
      );
    }
    return this.getAttachmentRefFromDoc(internalDoc, attachmentId);
  }

  private getAttachmentRefFromDoc(
    internalDoc: InternalDoc,
    attachmentId: string,
  ): AttachmentReference {
    const payload = internalDoc.doc as unknown as MindooDocPayload;
    const attachments = (payload._attachments as AttachmentReference[]) || [];
    const ref = attachments.find((a) => a.attachmentId === attachmentId);
    if (!ref) {
      throw new Error(
        `Attachment ${attachmentId} not found in document ${internalDoc.id}`,
      );
    }
    return ref;
  }

  private async planAttachmentRead(
    store: ContentAddressedStore,
    ref: AttachmentReference,
    startByte: number,
    endByteExclusive: number,
  ) {
    if (store.planAttachmentReadByWalkingMetadata) {
      try {
        // if the store has a planAttachmentReadByWalkingMetadata method, use it for less overhead through the network
        return await store.planAttachmentReadByWalkingMetadata(
          ref.lastChunkId,
          ref.size,
          {
            startByte,
            endByteExclusive,
          },
        );
      } catch (error) {
        this.logger.debug(
          "Store-level attachment read planner failed, falling back to local metadata walk",
          { attachmentId: ref.attachmentId, error },
        );
      }
    }
    // fall back to local metadata walk
    return planAttachmentReadByWalkingMetadata(
      store,
      ref.lastChunkId,
      ref.size,
      {
        startByte,
        endByteExclusive,
      },
    );
  }

  private async decryptAttachmentChunk(chunk: StoreEntry): Promise<Uint8Array> {
    if (await this.shouldSkipLoadedEntryForBuiltin(chunk)) {
      throw new Error(
        `Admin-only DB: chunk ${chunk.id} not signed by admin key`,
      );
    }

    const isValid = await this.verifyEntrySignatureForDb(
      chunk,
      chunk.encryptedData,
    );
    if (!isValid) {
      throw new Error(`Invalid signature for chunk ${chunk.id}`);
    }

    const plaintext = await this.tenant.decryptAttachmentPayload(
      chunk.encryptedData,
      chunk.decryptionKeyId,
    );
    if (plaintext.length !== chunk.originalSize) {
      throw new Error(
        `Attachment chunk ${chunk.id} decrypted to ${plaintext.length} bytes, expected ${chunk.originalSize}`,
      );
    }
    return plaintext;
  }

  /**
   * Internal method to fetch and concatenate all chunks for an attachment.
   */
  private async getAttachmentInternal(
    docId: string,
    attachmentId: string,
  ): Promise<Uint8Array> {
    this.logger.debug(
      `Getting attachment ${attachmentId} from document ${docId}`,
    );

    const ref = await this.getAttachmentRefInternal(docId, attachmentId);
    return await this.getAttachmentForRefInternal(ref);
  }

  private async getAttachmentForRefInternal(
    ref: AttachmentReference,
  ): Promise<Uint8Array> {
    // An empty attachment has no chunks, so there is no chain to resolve.
    if (ref.size === 0 && !ref.lastChunkId) {
      return new Uint8Array(0);
    }

    const store = this.getEffectiveAttachmentStore();

    // Resolve dependency chain to get all chunk IDs in order (oldest first)
    const chunkIds = await store.resolveDependencies(ref.lastChunkId, {
      includeStart: true,
    });
    this.logger.debug(
      `Resolved ${chunkIds.length} chunks for attachment ${ref.attachmentId}`,
    );

    // Fetch all chunks
    const chunks = await store.getEntries(chunkIds);

    // Verify signatures, decrypt, and collect plaintext chunks
    const plaintextChunks: Uint8Array[] = [];
    let totalSize = 0;

    for (const chunk of chunks) {
      const plaintext = await this.decryptAttachmentChunk(chunk);
      plaintextChunks.push(plaintext);
      totalSize += plaintext.length;
    }

    // The store resolves the whole chain or throws, but a store that drops
    // ids from getEntries() would still hand back a short file. The size is
    // recorded in the attachment reference, so a gap cannot go unnoticed.
    if (totalSize !== ref.size) {
      throw new Error(
        `Attachment ${ref.attachmentId} is incomplete: read ${totalSize} of ${ref.size} bytes ` +
          `from ${chunks.length} of ${chunkIds.length} chunks (last chunk ${ref.lastChunkId}).`,
      );
    }

    // Concatenate all chunks into final result
    const result = new Uint8Array(totalSize);
    let offset = 0;
    for (const chunk of plaintextChunks) {
      result.set(chunk, offset);
      offset += chunk.length;
    }

    this.logger.debug(
      `Retrieved attachment ${ref.attachmentId}: ${result.length} bytes`,
    );
    return result;
  }

  /**
   * Internal method to get a byte range from an attachment.
   */
  private async getAttachmentRangeInternal(
    docId: string,
    attachmentId: string,
    startByte: number,
    endByte: number,
  ): Promise<Uint8Array> {
    this.logger.debug(
      `Getting attachment ${attachmentId} range [${startByte}, ${endByte}) from document ${docId}`,
    );

    if (startByte < 0 || endByte <= startByte) {
      throw new Error(`Invalid byte range: [${startByte}, ${endByte})`);
    }

    const ref = await this.getAttachmentRefInternal(docId, attachmentId);
    return await this.getAttachmentRangeForRefInternal(ref, startByte, endByte);
  }

  private async getAttachmentRangeForRefInternal(
    ref: AttachmentReference,
    startByte: number,
    endByte: number,
  ): Promise<Uint8Array> {
    if (startByte < 0 || endByte <= startByte) {
      throw new Error(`Invalid byte range: [${startByte}, ${endByte})`);
    }

    const store = this.getEffectiveAttachmentStore();
    const readPlan = await this.planAttachmentRead(
      store,
      ref,
      startByte,
      endByte,
    );
    const neededChunkIds = readPlan.chunkPlans.map((chunkPlan) => chunkPlan.id);
    const chunks = await store.getEntries(neededChunkIds);

    // Decrypt needed chunks
    const plaintextChunks: Uint8Array[] = [];
    for (const chunk of chunks) {
      const plaintext = await this.decryptAttachmentChunk(chunk);
      plaintextChunks.push(plaintext);
    }

    const totalNeededBytes = endByte - startByte;

    // Extract the requested range
    const result = new Uint8Array(totalNeededBytes);
    let resultOffset = 0;
    let bytesRemaining = totalNeededBytes;

    for (let i = 0; i < plaintextChunks.length && bytesRemaining > 0; i++) {
      const chunk = plaintextChunks[i];
      const chunkStart = i === 0 ? readPlan.offsetInFirstChunk : 0;
      const bytesToCopy = Math.min(chunk.length - chunkStart, bytesRemaining);
      result.set(
        chunk.slice(chunkStart, chunkStart + bytesToCopy),
        resultOffset,
      );
      resultOffset += bytesToCopy;
      bytesRemaining -= bytesToCopy;
    }

    this.logger.debug(
      `Retrieved attachment ${ref.attachmentId} range: ${result.length} bytes`,
    );
    return result;
  }

  /**
   * Internal async generator to stream attachment data.
   */
  private async *streamAttachmentInternal(
    docId: string,
    attachmentId: string,
    startOffset: number,
  ): AsyncGenerator<Uint8Array, void, unknown> {
    this.logger.debug(
      `Streaming attachment ${attachmentId} from offset ${startOffset}`,
    );

    const ref = await this.getAttachmentRefInternal(docId, attachmentId);
    yield* this.streamAttachmentForRefInternal(ref, startOffset);
  }

  private async *streamAttachmentForRefInternal(
    ref: AttachmentReference,
    startOffset: number,
  ): AsyncGenerator<Uint8Array, void, unknown> {
    if (startOffset < 0 || startOffset > ref.size) {
      throw new Error(
        `Invalid stream offset ${startOffset} for attachment size ${ref.size}`,
      );
    }
    if (ref.size === 0 || startOffset === ref.size) {
      return;
    }
    const store = this.getEffectiveAttachmentStore();
    const readPlan = await this.planAttachmentRead(
      store,
      ref,
      startOffset,
      ref.size,
    );

    for (
      let i = 0;
      i < readPlan.chunkPlans.length;
      i += DEFAULT_ATTACHMENT_STREAM_BATCH_SIZE
    ) {
      const chunkPlansBatch = readPlan.chunkPlans.slice(
        i,
        i + DEFAULT_ATTACHMENT_STREAM_BATCH_SIZE,
      );
      const batchIds = chunkPlansBatch.map((chunkPlan) => chunkPlan.id);
      const chunks = await store.getEntries(batchIds);
      const chunkById = new Map(chunks.map((chunk) => [chunk.id, chunk]));

      for (
        let batchIndex = 0;
        batchIndex < chunkPlansBatch.length;
        batchIndex++
      ) {
        const chunkPlan = chunkPlansBatch[batchIndex];
        const chunk = chunkById.get(chunkPlan.id);
        if (!chunk) {
          throw new Error(
            `Attachment chunk ${chunkPlan.id} not found in store. The document metadata exists, but the attachment payload may not be synced locally yet.`,
          );
        }
        const plaintext = await this.decryptAttachmentChunk(chunk);

        // For first chunk, skip bytes before startOffset
        if (i === 0 && batchIndex === 0 && readPlan.offsetInFirstChunk > 0) {
          yield plaintext.slice(readPlan.offsetInFirstChunk);
        } else {
          yield plaintext;
        }
      }
    }

    this.logger.debug(`Finished streaming attachment ${ref.attachmentId}`);
  }

  /**
   * Get the attachment store for this database.
   */
  private getEffectiveAttachmentStore(): ContentAddressedStore {
    return this.attachmentStore;
  }

  /**
   * Internal method to add an attachment by chunking the file and storing chunks.
   */
  private async addAttachmentInternal(
    docId: string,
    fileData: Uint8Array,
    fileName: string,
    mimeType: string,
    decryptionKeyId: string,
    createdAt: number,
  ): Promise<AttachmentReference> {
    this.logger.debug(
      `Adding attachment to document ${docId}: ${fileName} (${fileData.length} bytes)`,
    );

    const store = this.getEffectiveAttachmentStore();
    const currentUser = await this.tenant.getCurrentUserId();
    const attachmentId = generateAttachmentId();

    // Chunk the file
    const chunks: StoreEntry[] = [];
    let prevChunkId: string | null = null;
    let lastChunkId: string = "";
    // Guards against case-folded chunk-id collisions on case-insensitive
    // filesystems; scoped to this single attachment write.
    const usedCaseFoldedChunkIds = new Set<string>();

    for (
      let offset = 0;
      offset < fileData.length;
      offset += this.chunkSizeBytes
    ) {
      const chunkData = fileData.slice(
        offset,
        Math.min(offset + this.chunkSizeBytes, fileData.length),
      );

      // Encrypt chunk
      const encryptedData = await this.tenant.encryptAttachmentPayload(
        chunkData,
        decryptionKeyId,
      );

      // Compute content hash
      const contentHash = await computeContentHash(
        encryptedData,
        this.getSubtle(),
      );

      // Generate chunk ID
      const chunkId = generateUniqueAttachmentChunkId(
        docId,
        attachmentId,
        usedCaseFoldedChunkIds,
      );
      lastChunkId = chunkId;

      // Sign the encrypted chunk
      const signature = await this.tenant.signPayload(encryptedData);

      // Create chunk entry
      const chunkEntry: StoreEntry = {
        entryType: "attachment_chunk",
        id: chunkId,
        contentHash,
        docId,
        dependencyIds: prevChunkId ? [prevChunkId] : [],
        createdAt,
        attachmentId,
        createdByPublicKey: currentUser.userSigningPublicKey,
        decryptionKeyId,
        signature,
        originalSize: chunkData.length,
        encryptedSize: encryptedData.length,
        encryptedData,
      };
      // Bind the metadata with the author signature (audit finding #5).
      chunkEntry.metadataSignature =
        await this.computeEntryMetadataSignature(chunkEntry);

      chunks.push(chunkEntry);
      prevChunkId = chunkId;
    }

    // Store all chunks
    await store.putEntries(chunks);
    this.logger.debug(
      `Stored ${chunks.length} chunks for attachment ${attachmentId}`,
    );

    // Create attachment reference
    const ref: AttachmentReference = {
      attachmentId,
      fileName,
      mimeType,
      size: fileData.length,
      lastChunkId,
      decryptionKeyId,
      createdAt,
      createdBy: currentUser.userSigningPublicKey,
    };

    return ref;
  }

  private pendingAttachmentUploadLedgerId(attachmentId: string): string {
    return `pending_upload_${attachmentId}`;
  }

  private async putEntriesWithRetry(
    store: ContentAddressedStore,
    entries: StoreEntry[],
    description: string,
  ): Promise<void> {
    let lastError: unknown;
    for (
      let attempt = 0;
      attempt <= ATTACHMENT_WRITE_RETRY_DELAYS_MS.length;
      attempt++
    ) {
      try {
        await store.putEntries(entries);
        return;
      } catch (error) {
        lastError = error;
        if (attempt >= ATTACHMENT_WRITE_RETRY_DELAYS_MS.length) {
          break;
        }
        this.logger.warn(
          `Attachment write ${description} failed; retrying batch (attempt ${attempt + 1})`,
          error,
        );
        await new Promise((resolve) =>
          setTimeout(resolve, ATTACHMENT_WRITE_RETRY_DELAYS_MS[attempt]),
        );
      }
    }
    throw lastError;
  }

  private async createPendingAttachmentUploadLedger(
    docId: string,
    attachmentId: string,
    decryptionKeyId: string,
    createdAt: number,
    createdByPublicKey: string,
  ): Promise<void> {
    const encryptedData = new Uint8Array(0);
    const contentHash = await computeContentHash(
      encryptedData,
      this.getSubtle(),
    );
    const signature = await this.tenant.signPayload(encryptedData);
    const ledgerEntry: StoreEntry = {
      entryType: "pending_attachment_upload",
      id: this.pendingAttachmentUploadLedgerId(attachmentId),
      contentHash,
      docId,
      dependencyIds: [],
      createdAt,
      attachmentId,
      uploadStartedAt: semanticNow(),
      createdByPublicKey,
      decryptionKeyId,
      signature,
      originalSize: 0,
      encryptedSize: 0,
      encryptedData,
    };
    // Bind the metadata with the author signature (audit finding #5).
    ledgerEntry.metadataSignature =
      await this.computeEntryMetadataSignature(ledgerEntry);
    await this.putEntriesWithRetry(
      this.store,
      [ledgerEntry],
      `pending ledger ${attachmentId}`,
    );
  }

  private async clearPendingAttachmentUploadLedger(
    attachmentId: string,
  ): Promise<void> {
    const deleteEntriesById = this.store.deleteEntriesById;
    if (!deleteEntriesById) {
      return;
    }
    await deleteEntriesById.call(this.store, [
      this.pendingAttachmentUploadLedgerId(attachmentId),
    ]);
  }

  private async cleanupIncompleteAttachmentUpload(
    docId: string,
    attachmentId: string,
  ): Promise<void> {
    const store = this.getEffectiveAttachmentStore();
    try {
      await store.deleteEntriesForAttachment?.(docId, attachmentId);
      await this.clearPendingAttachmentUploadLedger(attachmentId);
      this.logger.info(
        `Cleaned up incomplete attachment upload ${attachmentId}`,
      );
    } catch (cleanupError) {
      this.logger.warn(
        `Failed to clean up incomplete attachment upload ${attachmentId}; boot recovery can retry`,
        cleanupError,
      );
    }
  }

  /**
   * Internal method to add an attachment from a streaming data source.
   * Memory efficient - processes data chunk by chunk without loading entire file into memory.
   */
  private async addAttachmentStreamInternal(
    docId: string,
    dataStream: AsyncIterable<Uint8Array>,
    fileName: string,
    mimeType: string,
    decryptionKeyId: string,
    createdAt: number,
  ): Promise<AttachmentReference> {
    this.logger.debug(
      `Adding streaming attachment to document ${docId}: ${fileName}`,
    );

    const store = this.getEffectiveAttachmentStore();
    const currentUser = await this.tenant.getCurrentUserId();
    const attachmentId = generateAttachmentId();
    let totalSize = 0;
    let prevChunkId: string | null = null;
    let lastChunkId: string = "";
    let chunkCount = 0;
    const pendingEntries: StoreEntry[] = [];
    let pendingEncryptedBytes = 0;
    let ledgerCreated = false;
    // Guards against case-folded chunk-id collisions on case-insensitive
    // filesystems; scoped to this single attachment write.
    const usedCaseFoldedChunkIds = new Set<string>();

    const flushPendingEntries = async (force = false): Promise<void> => {
      if (pendingEntries.length === 0) {
        return;
      }
      if (!force && pendingEncryptedBytes < ATTACHMENT_WRITE_BATCH_BYTES) {
        return;
      }
      const batch = pendingEntries.splice(0, pendingEntries.length);
      pendingEncryptedBytes = 0;
      await this.putEntriesWithRetry(
        store,
        batch,
        `attachment ${attachmentId} (${batch.length} chunks)`,
      );
    };

    // Helper to store a chunk
    const queueChunk = async (chunkData: Uint8Array): Promise<string> => {
      // Encrypt chunk
      const encryptedData = await this.tenant.encryptAttachmentPayload(
        chunkData,
        decryptionKeyId,
      );

      // Compute content hash
      const contentHash = await computeContentHash(
        encryptedData,
        this.getSubtle(),
      );

      // Generate chunk ID
      const chunkId = generateUniqueAttachmentChunkId(
        docId,
        attachmentId,
        usedCaseFoldedChunkIds,
      );

      // Sign the encrypted chunk
      const signature = await this.tenant.signPayload(encryptedData);

      // Create chunk entry
      const chunkEntry: StoreEntry = {
        entryType: "attachment_chunk",
        id: chunkId,
        contentHash,
        docId,
        dependencyIds: prevChunkId ? [prevChunkId] : [],
        createdAt,
        attachmentId,
        createdByPublicKey: currentUser.userSigningPublicKey,
        decryptionKeyId,
        signature,
        originalSize: chunkData.length,
        encryptedSize: encryptedData.length,
        encryptedData,
      };
      // Bind the metadata with the author signature (audit finding #5).
      chunkEntry.metadataSignature =
        await this.computeEntryMetadataSignature(chunkEntry);

      pendingEntries.push(chunkEntry);
      pendingEncryptedBytes += encryptedData.length;
      chunkCount++;
      await flushPendingEntries();

      return chunkId;
    };

    try {
      await this.createPendingAttachmentUploadLedger(
        docId,
        attachmentId,
        decryptionKeyId,
        createdAt,
        currentUser.userSigningPublicKey,
      );
      ledgerCreated = true;

      const accumulator = new Uint8Array(this.chunkSizeBytes);
      let cursor = 0;
      const writeFilledChunk = async (chunkData: Uint8Array): Promise<void> => {
        lastChunkId = await queueChunk(chunkData);
        prevChunkId = lastChunkId;
        totalSize += chunkData.length;
      };

      // Process incoming data stream without reallocating the pending buffer.
      for await (const chunk of dataStream) {
        let offset = 0;
        while (offset < chunk.byteLength) {
          const writableBytes = Math.min(
            this.chunkSizeBytes - cursor,
            chunk.byteLength - offset,
          );
          accumulator.set(
            chunk.subarray(offset, offset + writableBytes),
            cursor,
          );
          cursor += writableBytes;
          offset += writableBytes;
          if (cursor === this.chunkSizeBytes) {
            await writeFilledChunk(accumulator.slice());
            cursor = 0;
          }
        }
      }

      // Store remaining data as final chunk (if any)
      if (cursor > 0) {
        await writeFilledChunk(accumulator.slice(0, cursor));
      }
      await flushPendingEntries(true);

      this.logger.debug(
        `Stored ${chunkCount} chunks for streaming attachment ${attachmentId} (${totalSize} bytes)`,
      );

      // Create attachment reference
      const ref: AttachmentReference = {
        attachmentId,
        fileName,
        mimeType,
        size: totalSize,
        lastChunkId,
        decryptionKeyId,
        createdAt,
        createdBy: currentUser.userSigningPublicKey,
      };

      return ref;
    } catch (error) {
      if (ledgerCreated || chunkCount > 0) {
        await this.cleanupIncompleteAttachmentUpload(docId, attachmentId);
      }
      throw error;
    }
  }

  /**
   * Internal method to append data to an existing attachment.
   */
  private async appendToAttachmentInternal(
    docId: string,
    attachmentId: string,
    decryptionKeyId: string,
    prevLastChunkId: string,
    data: Uint8Array,
    createdAt: number,
  ): Promise<{ lastChunkId: string; sizeIncrease: number }> {
    this.logger.debug(
      `Appending ${data.length} bytes to attachment ${attachmentId}`,
    );

    const store = this.getEffectiveAttachmentStore();
    const currentUser = await this.tenant.getCurrentUserId();

    // Chunk the data
    const chunks: StoreEntry[] = [];
    let prevChunkId = prevLastChunkId;
    let lastChunkId = prevLastChunkId;
    // Guards against case-folded chunk-id collisions on case-insensitive
    // filesystems; scoped to this single append.
    const usedCaseFoldedChunkIds = new Set<string>();

    for (let offset = 0; offset < data.length; offset += this.chunkSizeBytes) {
      const chunkData = data.slice(
        offset,
        Math.min(offset + this.chunkSizeBytes, data.length),
      );

      // Encrypt chunk
      const encryptedData = await this.tenant.encryptAttachmentPayload(
        chunkData,
        decryptionKeyId,
      );

      // Compute content hash
      const contentHash = await computeContentHash(
        encryptedData,
        this.getSubtle(),
      );

      // Generate chunk ID
      const chunkId = generateUniqueAttachmentChunkId(
        docId,
        attachmentId,
        usedCaseFoldedChunkIds,
      );
      lastChunkId = chunkId;

      // Sign the encrypted chunk
      const signature = await this.tenant.signPayload(encryptedData);

      // Create chunk entry with dependency on previous chunk
      const chunkEntry: StoreEntry = {
        entryType: "attachment_chunk",
        id: chunkId,
        contentHash,
        docId,
        // The first chunk of a so far empty attachment has no predecessor.
        dependencyIds: prevChunkId ? [prevChunkId] : [],
        createdAt,
        attachmentId,
        createdByPublicKey: currentUser.userSigningPublicKey,
        decryptionKeyId,
        signature,
        originalSize: chunkData.length,
        encryptedSize: encryptedData.length,
        encryptedData,
      };
      // Bind the metadata with the author signature (audit finding #5).
      chunkEntry.metadataSignature =
        await this.computeEntryMetadataSignature(chunkEntry);

      chunks.push(chunkEntry);
      prevChunkId = chunkId;
    }

    // Store all chunks
    await store.putEntries(chunks);
    this.logger.debug(
      `Appended ${chunks.length} chunks to attachment ${attachmentId}`,
    );

    return {
      lastChunkId,
      sizeIncrease: data.length,
    };
  }

  /**
   * Resolve a sync target to a ContentAddressedStore.
   * Accepts either a raw store or a MindooDB instance (calls getStore()).
   */
  private getStoreForKind(
    storeKind: StoreKind = StoreKind.docs,
  ): ContentAddressedStore {
    return storeKind === StoreKind.attachments
      ? this.attachmentStore
      : this.store;
  }

  private resolveStore(
    remote: ContentAddressedStore | MindooDB,
    storeKind: StoreKind = StoreKind.docs,
  ): ContentAddressedStore {
    if (
      "getStore" in remote &&
      typeof (remote as MindooDB).getStore === "function"
    ) {
      return storeKind === StoreKind.attachments
        ? (remote as MindooDB).getAttachmentStore()
        : (remote as MindooDB).getStore();
    }
    return remote as ContentAddressedStore;
  }

  /**
   * Apply a temporary network-auth identity override for a single sync call.
   *
   * Purpose:
   * - Allows per-call authentication as a different user (for example admin bootstrap)
   *   without changing the tenant's default connected user.
   * - Returns a cleanup callback so caller can always restore default auth state in `finally`.
   */
  private async applyNetworkAuthOverrideForSync(
    remoteStore: ContentAddressedStore,
    options?: SyncOptions,
  ): Promise<() => void> {
    // Per-call override: use an alternate identity (for example, admin bootstrap)
    // only for this sync operation.
    const override = options?.networkAuthOverride;
    if (!override) {
      // No override requested: return a no-op cleanup callback for unified call sites.
      return () => {};
    }

    const overrideCapableStore = remoteStore as ContentAddressedStore & {
      setSyncAuthOverride?: (
        override: {
          username: string;
          signingKey: CryptoKey;
          signingPublicKey?: string;
          privateEncryptionKey?: CryptoKey | string;
        } | null,
      ) => void;
      clearSyncAuthOverride?: () => void;
    };

    if (typeof overrideCapableStore.setSyncAuthOverride !== "function") {
      // Local/in-memory stores do not support network auth override; keep default auth.
      this.logger.warn(
        "networkAuthOverride was provided, but remote store does not support auth override",
      );
      return () => {};
    }

    const subtle = this.tenant.getCryptoAdapter().getSubtle();

    // Decrypt and import override signing key (Ed25519) for challenge signing.
    const signingKeyBuffer = await this.tenant.decryptPrivateKey(
      override.user.userSigningKeyPair.privateKey as EncryptedPrivateKey,
      override.password,
      "signing",
    );
    const signingKey = await subtle.importKey(
      "pkcs8",
      signingKeyBuffer,
      { name: "Ed25519" },
      false,
      ["sign"],
    );

    // Decrypt and import override encryption key (RSA-OAEP) so encrypted network
    // entries can be decrypted with the same override identity.
    const encryptionKeyBuffer = await this.tenant.decryptPrivateKey(
      override.user.userEncryptionKeyPair.privateKey as EncryptedPrivateKey,
      override.password,
      "encryption",
    );
    const encryptionKey = await subtle.importKey(
      "pkcs8",
      encryptionKeyBuffer,
      { name: "RSA-OAEP", hash: "SHA-256" },
      false,
      ["decrypt"],
    );

    // Activate temporary override on the remote store. Include the public PEM
    // so the auth challenge names the same device key that will sign — otherwise
    // the server rejects bootstrap pushes as an unknown device key.
    overrideCapableStore.setSyncAuthOverride({
      username: override.user.username,
      signingKey,
      signingPublicKey: override.user.userSigningKeyPair.publicKey,
      privateEncryptionKey: encryptionKey,
    });

    // Return cleanup callback so caller can always restore normal auth in finally.
    return () => {
      if (typeof overrideCapableStore.clearSyncAuthOverride === "function") {
        overrideCapableStore.clearSyncAuthOverride();
      } else {
        // Backward-compatible fallback if explicit clear API is not implemented.
        overrideCapableStore.setSyncAuthOverride?.(null);
      }
    };
  }

  // ==========================================================================
  // Document copy across databases (src/core/copy/, docs/document-copy.md)
  // ==========================================================================

  /**
   * The seam the copy engine reaches this database through.
   *
   * The engine lives in `src/core/copy/` rather than as more methods on this
   * already-large class, and needs a few things that are private here (entry
   * signing, the attachment-ref snapshot, the attachment crypto envelope). This
   * hands them over as one narrow object instead of widening their visibility.
   *
   * @internal Not part of the supported API; may change without notice.
   */
  getCopyEngineHost(): CopyEngineHost {
    /** One reader per cutoff: a bulk copy asks for many documents. */
    let reader: BaseMindooDB | null = null;
    return {
      getDocumentAtTrustedTime: (docId, timeTravelDate) => {
        if (reader?.timeTravelDate !== timeTravelDate) reader = this.createTrustedTimeReader(timeTravelDate);
        return reader.getDocument(docId);
      },
      db: this,
      tenant: this.tenant,
      store: this.store,
      attachmentStore: this.getEffectiveAttachmentStore(),
      computeEntryMetadataSignature: (meta, signing) =>
        this.computeEntryMetadataSignature(meta, signing),
      collectAttachmentRefs: (doc) => this.collectAttachmentRefs(doc),
      decryptAttachmentPayload: (payload, keyId) =>
        this.tenant.decryptAttachmentPayload(payload, keyId),
      encryptAttachmentPayload: (payload, keyId) =>
        this.tenant.encryptAttachmentPayload(payload, keyId),
      syncStoreChanges: () => this.syncStoreChanges(),
      evaluateWriteAccess: (op, signerKey, isAuthor) =>
        this.evaluateClientWriteAccess({ op, signerKey, isAuthor }),
      isSamePerson: async (
        creatorSigningKey,
        signerSigningKey,
        creatorTrustedTime,
        signerTrustedTime,
      ) => {
        const directory = await this.tenant.openDirectory();
        if (typeof directory.isSamePerson === "function") {
          return directory.isSamePerson({
            creatorSigningKey,
            signerSigningKey,
            creatorTrustedTime,
            signerTrustedTime,
          });
        }
        return creatorSigningKey === signerSigningKey;
      },
      hasWriteContentRules: async (op) => {
        const directory = await this.tenant.openDirectory();
        return (
          (await directory.hasWriteContentRules?.(op, this.store.getId())) ??
          false
        );
      },
      remapAttachmentPointers: (docId, lastChunkIdByAttachmentId, signing) =>
        this.remapAttachmentPointers(docId, lastChunkIdByAttachmentId, signing),
    };
  }

  /**
   * A time-travel instance on the trusted clock that is not opened: it has no
   * lists, but `getDocument()` works and reads only the entries of that
   * document, by the same code as an instance from `openDB`.
   */
  private createTrustedTimeReader(timeTravelDate: number): BaseMindooDB {
    const reader = new BaseMindooDB(
      this.ownerTenant,
      this.store,
      this.attachmentStore,
      { chunkSizeBytes: this.chunkSizeBytes },
      undefined,
      undefined,
      this._isAdminOnlyDb,
      this.logger,
      this.performanceCallback,
      timeTravelDate,
      "trusted",
    );
    if (this.draft) reader.setDraftContext(this.draft);
    return reader;
  }

  /** Obtain the copy seam from another database, with a clear error if absent. */
  private resolveCopyHost(
    db: MindooDB,
    role: "source" | "target",
  ): CopyEngineHost {
    const host = (db as Partial<BaseMindooDB>).getCopyEngineHost?.();
    if (!host) {
      throw new Error(
        `The ${role} database does not support document copying (expected a BaseMindooDB instance).`,
      );
    }
    return host;
  }

  /**
   * Re-point `_attachments[].lastChunkId` at a different set of chunks, as one
   * `doc_change`.
   *
   * Only used when a document is duplicated inside its own database: the copied
   * chunks had to be renamed to avoid colliding with the source's (see
   * `copy/attachments.ts`), so the copy's current revision has to be told where
   * its own chunks are. `changeDoc` deliberately offers no way to write
   * `_attachments` directly, hence this internal path.
   */
  private async remapAttachmentPointers(
    docId: string,
    lastChunkIdByAttachmentId: Map<string, string>,
    signing?: { signingKeyPair: SigningKeyPair; signingKeyPassword: string },
  ): Promise<void> {
    if (lastChunkIdByAttachmentId.size === 0) {
      return;
    }
    const internalDoc =
      this.getCachedDocument(docId) ?? (await this.loadDocumentInternal(docId));
    if (!internalDoc) {
      throw new Error(
        `Cannot remap attachment pointers: document ${docId} was not found.`,
      );
    }

    const now = semanticNow();
    let changed = false;
    const newDoc = this.runChangeWithOutdatedDocRecovery(internalDoc, (doc) =>
      Automerge.change(doc, { time: now }, (mutableDoc: MindooDocPayload) => {
        const attachments =
          (mutableDoc._attachments as AttachmentReference[]) ?? [];
        for (const attachment of attachments) {
          const nextChunkId = lastChunkIdByAttachmentId.get(
            attachment.attachmentId,
          );
          if (nextChunkId && attachment.lastChunkId !== nextChunkId) {
            attachment.lastChunkId = nextChunkId;
            changed = true;
          }
        }
        if (changed) {
          mutableDoc._lastModified = now;
        }
      }),
    );
    if (!changed) {
      return;
    }

    const changeBytes = Automerge.getLastLocalChange(newDoc);
    if (!changeBytes) {
      throw new Error(
        "Failed to get change bytes while remapping attachment pointers",
      );
    }
    const entry = await this.buildDocChangeStoreEntry({
      internalDoc,
      changeBytes,
      now,
      useCustomKey: signing !== undefined,
      signingKeyPair: signing?.signingKeyPair,
      signingKeyPassword: signing?.signingKeyPassword,
      attachmentRefs: this.collectAttachmentRefs(newDoc),
    });
    await this.putLocalEntries([entry]);
    this.registerAutomergeHashMapping(
      docId,
      Automerge.decodeChange(changeBytes).hash,
      entry.id,
    );

    internalDoc.doc = newDoc;
    internalDoc.lastModified = now;
    internalDoc.awaitingWitness =
      isProvisional(entry) || (internalDoc.awaitingWitness ?? false);
    const versioned =
      isVersioned(entry) ||
      internalDoc.awaitingWitness ||
      (internalDoc.witnessed ?? false);
    internalDoc.witnessed = versioned && !internalDoc.awaitingWitness;
    await this.storeCachedDocument(internalDoc);
    this.updateIndex(
      docId,
      internalDoc.lastModified,
      internalDoc.isDeleted,
      internalDoc.decryptionKeyId,
      "visible",
      internalDoc.awaitingWitness,
      internalDoc.witnessed,
      true,
    );
    this.markDocDirty(docId);
  }

  /**
   * Report what {@link copyDocumentTo} would do with these options — the chosen
   * strategy, whether the original authors' signatures would survive, whether
   * the copy would merge into an existing document — without writing anything.
   *
   * The returned `reasons` explain a refusal, and also explain why a permitted
   * copy has to re-author, so a caller can distinguish an unavoidable
   * re-authoring from an accidental one.
   *
   * @param docId The document to copy.
   * @param target The database the copy would be written to.
   * @param options The same options that would be passed to {@link copyDocumentTo}.
   */
  async canCopyDocumentTo(
    docId: string,
    target: MindooDB,
    options?: CopyDocumentOptions,
  ): Promise<CopyFeasibility> {
    return canCopyDocument(
      this.getCopyEngineHost(),
      this.resolveCopyHost(target, "target"),
      docId,
      options,
    );
  }

  /**
   * Copy one document into another database, either flattened to a single
   * revision or with its full history.
   *
   * See `docs/document-copy.md` for the strategy matrix. In short: the default
   * writes a flattened copy under a fresh id; `mode: "history"` carries the
   * whole revision graph; and adding `targetDocId: "same"` with
   * `authorship: "preserve"` (same tenant, same key, different database) keeps
   * the original signers, which is what makes sharding possible.
   *
   * @param docId The document to copy.
   * @param target The database to copy into.
   * @param options See {@link CopyDocumentOptions}; every default is documented there.
   * @return What was copied, including the target document id — returned even on
   *   cancellation, so a resumed run can target the same id.
   */
  async copyDocumentTo(
    docId: string,
    target: MindooDB,
    options?: CopyDocumentOptions,
  ): Promise<CopyDocumentResult> {
    const targetHost = this.resolveCopyHost(target, "target");
    this.assertWritable("copyDocumentTo");
    this.assertDraftCopyTarget(target, "copyDocumentTo");
    return copyDocument(this.getCopyEngineHost(), targetHost, docId, options);
  }

  /**
   * Copy many documents into another database in one pass.
   *
   * With `mode: "history"`, `targetDocId: "same"` and `authorship: "preserve"`
   * this is the database sharding primitive: document ids, full history and the
   * original signers all survive the split, and nothing is decrypted or
   * re-signed along the way. Repeated runs are safe and transfer only the delta,
   * so a shard can proceed against a live database.
   *
   * Per-document failures do not abort the run; they are collected in
   * {@link CopyDocumentsResult.failed}.
   *
   * @param selector Which documents to copy — explicit ids, id prefixes, or both.
   * @param target The database to copy into.
   * @param options See {@link CopyDocumentsOptions}.
   */
  async copyDocumentsTo(
    selector: CopyDocumentSelector,
    target: MindooDB,
    options?: CopyDocumentsOptions,
  ): Promise<CopyDocumentsResult> {
    const targetHost = this.resolveCopyHost(target, "target");
    this.assertWritable("copyDocumentsTo");
    this.assertDraftCopyTarget(target, "copyDocumentsTo");
    return copyDocuments(
      this.getCopyEngineHost(),
      targetHost,
      selector,
      options,
    );
  }

  /** See {@link MindooDB.exportDocumentArchive}. */
  async exportDocumentArchive(
    docIds: string[],
    options?: ExportDocumentArchiveOptions,
  ): Promise<DocumentArchiveFiles> {
    return exportDocumentArchive(this.getCopyEngineHost(), docIds, options);
  }

  /** See {@link MindooDB.readDocumentArchive}. */
  async readDocumentArchive(files: DocumentArchiveFiles): Promise<DocumentArchive> {
    return readDocumentArchive(files, this.tenant.getCryptoAdapter().getSubtle());
  }

  /** See {@link MindooDB.checkDocumentArchiveImport}. */
  async checkDocumentArchiveImport(
    archive: DocumentArchive,
  ): Promise<DocumentArchiveImportCheck> {
    return checkDocumentArchiveImport(this.getCopyEngineHost(), archive);
  }

  /** See {@link MindooDB.importDocumentArchive}. */
  async importDocumentArchive(
    archive: DocumentArchive,
    options?: ImportDocumentArchiveOptions,
  ): Promise<ImportDocumentArchiveResult> {
    this.assertWritable("importDocumentArchive");
    return importDocumentArchive(this.getCopyEngineHost(), archive, options);
  }

  /**
   * Pull changes from a remote content-addressed store or another MindooDB instance.
   *
   * This method:
   * 1. Finds entries in the remote store that we don't have locally
   * 2. Retrieves those entries from the remote store
   * 3. Stores them in our local store
   * 4. Syncs the local store to process the new entries
   *
   * The optional `storeKind` sync option selects which store is synced.
   * By default, this method syncs the docs store only.
   *
   * @param remote The remote store or MindooDB instance to pull entries from
   * @param options Optional sync options for progress tracking, paging, cancellation, and store selection
   * @return A promise that resolves with the sync result
   */
  async pullChangesFrom(
    remote: ContentAddressedStore | MindooDB,
    options?: SyncOptions,
  ): Promise<SyncResult> {
    this.assertNotDraft("pullChangesFrom");
    this.assertWritable("pullChangesFrom");
    const storeKind = options?.storeKind ?? StoreKind.docs;
    const remoteStore = this.resolveStore(remote, storeKind);
    // Entries of documents purged by an admin-signed request are refused on the
    // way in, so a replica that has not executed the purge yet cannot hand the
    // erased history back (docs/accesscontrol.md §13). Never applied to the
    // directory, which carries the purge requests themselves.
    const dbId = this.store.getId();
    // Personal databases carry their own purge requests (§6.11) on top.
    const isPersonal = (await this.personalDatabaseOwnerWithPolicy()) !== null;
    const localStore =
      dbId === "directory"
        ? this.getStoreForKind(storeKind)
        : guardStoreAgainstPurgedDocuments(
            this.getStoreForKind(storeKind),
            async () => {
              const fromDirectory = await this.tenant.getPurgedDocumentIds(dbId);
              if (!isPersonal) return fromDirectory;
              const own = await this.getPurgeRequestedDocIds();
              for (const id of fromDirectory) own.add(id);
              return own;
            },
            this.logger,
          );

    if (
      localStore.getId() !== remoteStore.getId() ||
      localStore.getStoreKind() !== remoteStore.getStoreKind()
    ) {
      throw new Error(
        `[BaseMindooDB] Cannot pull entries from the incompatible store ${localStore.getId()}/${localStore.getStoreKind()}`,
      );
    }

    this.logger.info(
      `Pulling entries from remote store ${remoteStore.getId()}/${remoteStore.getStoreKind()}`,
    );
    const restoreAuthOverride = await this.applyNetworkAuthOverrideForSync(
      remoteStore,
      options,
    );
    try {
      // Docs pulls process each transferred scan page right away: the local
      // index advances chunk by chunk, and the change event it emits lets the
      // summary buffer / full-text index materialize and extract documents
      // while the next page is still on the wire, instead of all at once
      // after the transfer (see docs/adhoc-queries.md, "Cold start").
      const syncResult = await this.syncEntriesFromStore(
        remoteStore,
        localStore,
        options,
        storeKind === StoreKind.docs
          ? () => this.syncStoreChanges()
          : undefined,
      );
      const transferredBytes = syncResult.transferredBytes ?? 0;
      this.logger.debug(
        `Transferred ${syncResult.transferred} entries from remote store`,
      );

      if (syncResult.cancelled) {
        this.logger.info(
          `Pull cancelled after transferring ${syncResult.transferred} entries`,
        );
        return {
          transferredEntries: syncResult.transferred,
          transferredBytes,
          scannedEntries: syncResult.scanned,
          cancelled: true,
        };
      }

      if (syncResult.transferred === 0) {
        this.logger.debug(`No new entries to pull`);
        if (storeKind === StoreKind.docs) {
          await this.reconcileAfterDocsPull();
        }
        return {
          transferredEntries: 0,
          transferredBytes,
          scannedEntries: syncResult.scanned,
          cancelled: false,
        };
      }

      options?.onProgress?.({
        phase: "processing",
        message: `Processing ${syncResult.transferred} new entries...`,
        transferredEntries: syncResult.transferred,
        transferredBytes,
        scannedEntries: syncResult.scanned,
      });

      // Sync the local store to process the new entries
      // This will update the index, cache, and processedEntryIds
      if (options?.signal?.aborted) {
        this.logger.info(
          `Pull cancelled before local processing after transferring ${syncResult.transferred} entries`,
        );
        return {
          transferredEntries: syncResult.transferred,
          transferredBytes,
          scannedEntries: syncResult.scanned,
          cancelled: true,
        };
      }
      if (storeKind === StoreKind.docs) {
        await this.syncStoreChanges();
        await this.reconcileAfterDocsPull();
      }
      if (options?.signal?.aborted) {
        this.logger.info(
          `Pull cancelled after local processing for ${storeKind} entries`,
        );
        return {
          transferredEntries: syncResult.transferred,
          transferredBytes,
          scannedEntries: syncResult.scanned,
          cancelled: true,
        };
      }

      this.logger.info(
        `Pull complete, synced ${syncResult.transferred} entries`,
      );

      options?.onProgress?.({
        phase: "complete",
        message: `Pull complete: ${syncResult.transferred} ${storeKind} entries synced`,
        transferredEntries: syncResult.transferred,
        transferredBytes,
        scannedEntries: syncResult.scanned,
      });

      return {
        transferredEntries: syncResult.transferred,
        transferredBytes,
        scannedEntries: syncResult.scanned,
        cancelled: false,
      };
    } catch (error) {
      if (isPersonal && networkErrorType(error) === NetworkErrorType.ACCESS_DENIED) {
        await this.dropReplicaIfAccessRevoked().catch((dropError) =>
          this.logger.warn(`Could not drop the replica of ${dbId} after access was revoked: ${dropError}`),
        );
      }
      throw error;
    } finally {
      restoreAuthOverride();
    }
  }

  /**
   * Someone else's personal database (a delegated mailbox, calendar or
   * contacts, docs/accesscontrol.md §6.11 "Delegation") whose owner took the
   * delegation away: from then on the server refuses this replica's sync, so
   * the key rotation that would hide the documents (§6.3 of userkeys.md) never
   * arrives here. When the server refuses and this tenant's own directory
   * agrees that the database is no longer readable, the local copy is removed
   * for good: every document's entries, attachments and derived caches. A
   * later delegation brings it back with the next pull.
   *
   * @returns how many documents were removed (0 when access was not revoked).
   */
  async dropReplicaIfAccessRevoked(): Promise<number> {
    const dbId = this.store.getId();
    if (this.isTimeTravelMode() || (await this.personalDatabaseOwnerWithPolicy()) === null) return 0;
    const directory = await this.tenant.openDirectory();
    if (typeof directory.canReadDatabase !== "function" || (await directory.canReadDatabase(dbId))) return 0;
    const docIds = new Set((await this.scanAllMetadata(this.store)).map((meta) => meta.docId));
    for (const docId of docIds) {
      await this.purgeDocumentHistory(docId);
    }
    // Deposit keys of the groups this replica could read are given up with them.
    for (const fingerprint of this.depositKeysRegistered.keys()) this.tenant.unregisterDepositUnwrapKey(fingerprint);
    this.depositKeysRegistered.clear();
    // Pull from the start again should the delegation come back: the cursors
    // point past entries this replica no longer has.
    this.syncScanCursors.clear();
    this.cacheMetaDirty = true;
    this.cacheManager?.markDirty();
    this.logger.info(`Access to ${dbId} was revoked: removed ${docIds.size} documents from this replica`);
    return docIds.size;
  }

  /**
   * After a directory / userdirectory docs pull — including a no-op pull
   * (`transferred === 0`). Device 2 typically already has
   * `acl_keydistribution_default` from bootstrap, then later imports the
   * User-Key from `userdirectory`. A subsequent directory pull transfers
   * nothing and used to skip reconcile, so `default` never landed in the bag.
   * Re-run both passes whenever either database is fetched.
   */
  private async reconcileAfterDocsPull(): Promise<void> {
    if (this.store.getId() === "directory") {
      await this.tenant.reconcileKeyDistributionsForCurrentUserSafe();
      await this.tenant.reconcileAuthorTrustAfterDirectorySyncSafe();
      await this.tenant.reconcileUserKeysSafe?.();
    }
    if (this.store.getId() === USER_DIRECTORY_DB_ID) {
      this.tenant.noteUserDirectoryFetched?.();
      await this.tenant.reconcileUserKeysSafe?.();
      await this.tenant.reconcileKeyDistributionsForCurrentUserSafe();
    }
    // Personal databases: execute the purge requests the server accepted (§6.11).
    if (await this.personalDatabaseOwnerWithPolicy()) {
      try {
        const removed = await this.applyPurgeRequests();
        if (removed > 0) this.logger.info(`Purged ${removed} document(s) by purge request`);
      } catch (error) {
        this.logger.warn(`Applying purge requests failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  /**
   * Push changes to a remote content-addressed store or another MindooDB instance.
   *
   * This method:
   * 1. Finds entries in our local store that the remote doesn't have
   * 2. Retrieves those entries from our local store
   * 3. Stores them in the remote store
   *
   * The optional `storeKind` sync option selects which store is synced.
   * By default, this method syncs the docs store only.
   *
   * @param remote The remote store or MindooDB instance to push entries to
   * @param options Optional sync options for progress tracking, paging, cancellation, and store selection
   * @return A promise that resolves with the sync result
   */
  async pushChangesTo(
    remote: ContentAddressedStore | MindooDB,
    options?: SyncOptions,
  ): Promise<SyncResult> {
    this.assertNotDraft("pushChangesTo");
    this.assertWritable("pushChangesTo");
    const storeKind = options?.storeKind ?? StoreKind.docs;
    const localStore = this.getStoreForKind(storeKind);
    const remoteStore = this.resolveStore(remote, storeKind);

    if (
      localStore.getId() !== remoteStore.getId() ||
      localStore.getStoreKind() !== remoteStore.getStoreKind()
    ) {
      throw new Error(
        `[BaseMindooDB] Cannot push entries to the incompatible store ${localStore.getId()}/${localStore.getStoreKind()}`,
      );
    }

    this.logger.info(
      `Pushing entries to remote store ${remoteStore.getId()}/${remoteStore.getStoreKind()}`,
    );
    const restoreAuthOverride = await this.applyNetworkAuthOverrideForSync(
      remoteStore,
      options,
    );
    try {
      const syncResult = await this.syncEntriesFromStore(
        localStore,
        remoteStore,
        options,
      );
      const transferredBytes = syncResult.transferredBytes ?? 0;
      this.logger.debug(
        `Transferred ${syncResult.transferred} entries to remote store`,
      );
      const rejectedEntries = syncResult.rejected ?? [];
      if (rejectedEntries.length > 0) {
        this.logger.warn(
          `Remote rejected ${rejectedEntries.length} entries during push (skipped, push continued): ` +
            rejectedEntries.map((r) => r.reason).join("; "),
        );
      }

      if (syncResult.cancelled) {
        this.logger.info(
          `Push cancelled after transferring ${syncResult.transferred} entries`,
        );
        return {
          transferredEntries: syncResult.transferred,
          transferredBytes,
          scannedEntries: syncResult.scanned,
          cancelled: true,
          ...(rejectedEntries.length > 0 ? { rejectedEntries } : {}),
        };
      }

      if (syncResult.transferred === 0) {
        this.logger.debug(`No new entries to push`);
      } else {
        this.logger.info(
          `Pushed ${syncResult.transferred} entries to remote store`,
        );
      }

      options?.onProgress?.({
        phase: "complete",
        message: `Push complete: ${syncResult.transferred} entries transferred`,
        transferredEntries: syncResult.transferred,
        transferredBytes,
        scannedEntries: syncResult.scanned,
      });

      return {
        transferredEntries: syncResult.transferred,
        transferredBytes,
        scannedEntries: syncResult.scanned,
        cancelled: false,
        ...(rejectedEntries.length > 0 ? { rejectedEntries } : {}),
      };
    } finally {
      restoreAuthOverride();
    }
  }
}

/**
 * Comparable serialization of a document value: Automerge counters, immutable
 * strings, dates and byte arrays included, key order ignored. Used to restore
 * only the fields that actually differ.
 */
function stableValueKey(value: unknown): string {
  const normalize = (input: unknown): unknown => {
    if (input === null || input === undefined) return input ?? null;
    if (input instanceof Uint8Array) return { $bytes: Array.from(input) };
    if (input instanceof Date) return { $date: input.getTime() };
    if (typeof input !== "object") return input;
    if (input instanceof Automerge.Counter) return { $counter: input.value };
    const immutable = (Automerge as any).ImmutableString;
    if (immutable && input instanceof immutable) {
      return { $atomic: String((input as { val: string }).val) };
    }
    if (Array.isArray(input)) return input.map(normalize);
    const record = input as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      out[key] = normalize(record[key]);
    }
    return out;
  };
  return JSON.stringify(normalize(value));
}
