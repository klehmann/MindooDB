// Core platform-agnostic exports

// Types
export * from "./types";
export * from "./databaseIdValidation";
export * from "./values";
export * from "./changeAttribution";
export * from "./filing";
export * from "./activity";
export {
  evaluateBuiltinWrite,
  hasBuiltinWriteInvariant,
  isPersonalUserdirectoryDocId,
  PERSONAL_DOC_ID_PREFIXES,
  BUILTIN_PERSONAL_DATABASE_PREFIXES,
  BUILTIN_TEAM_DATABASE_PREFIXES,
  TEAM_MAILBOX_ID_REGEX,
  isTeamDatabasePrefix,
  BUILTIN_PERSONAL_DEPOSIT_DOC_ID_PREFIXES,
  PURGE_REQUEST_ID_PREFIX,
  PURGE_REQUEST_FORM,
  isPurgeRequestDocId,
  PERSONAL_DATABASE_PREFIX_REGEX,
  personalDatabaseOwner,
  shouldSkipLoadedEntry,
  entryTypeToBuiltinOp,
  usernameHashFromCreateChangeBytes,
  type BuiltinWriteOp,
  type BuiltinWriteInput,
  type BuiltinWriteDecision,
} from "./builtinDbInvariants";
export {
  buildTier1Evaluator,
  type Tier1Evaluator,
  type Tier1Directory,
} from "./accesscontrol/tier1Evaluator";
export * from "./userkeys";
export * from "./recovery";
export * from "./live/LiveChannel";
export {
  PEER_DEVICE_DOC_ID_PREFIX,
  PEER_DEVICE_FORM,
  PEER_DEVICE_SCHEMA_VERSION,
  PEER_DEVICE_TYPE,
  isPeerDeviceDocId,
  listPeerDeviceRecords,
  peerDeviceDocumentId,
  publishPeerDeviceRecord,
  removePeerDeviceRecord,
  verifyPeerDeviceRecord,
  type PeerDeviceDirectory,
  type PeerDeviceDocumentPayload,
  type PeerDeviceRecord,
} from "./peerdevices/PeerDeviceDocument";
export {
  MAX_QUARANTINED_ENTRY_IDS,
  QUARANTINE_DOC_ID_PREFIX,
  QUARANTINE_FORM,
  QUARANTINE_SCHEMA_VERSION,
  QUARANTINE_TYPE,
  QuarantineRecursionError,
  clearQuarantineRecord,
  isQuarantineDocId,
  listQuarantineRecords,
  quarantineDocumentId,
  recordPushQuarantine,
  verifyQuarantineRecord,
  type QuarantineDirectory,
  type QuarantineDocumentPayload,
  type QuarantineRecordDoc,
  type QuarantineRecordKey,
} from "./quarantine/QuarantineDocument";
export {
  DEFAULT_MAX_RESUBMIT_RECORDS,
  resubmitQuarantinedEntries,
  type ResubmitOutcome,
  type ResubmitResult,
} from "./quarantine/resubmitQuarantined";
export {
  UNKNOWN_QUARANTINED_DOC_ID,
  recordPushRejections,
  type PushQuarantineResult,
} from "./quarantine/recordPushRejections";
export {
  inboundQuarantineView,
  mergeQuarantineViews,
  outboundQuarantineView,
  type QuarantineDirection,
  type QuarantineViewRecord,
} from "./quarantine/QuarantineView";
export * from "./tenantIdValidation";
export {
  readTenantSetupLabel,
  writeTenantSetupLabel,
  readTenantSetupAdministrators,
  writeTenantSetupAdministrator,
  ensureTenantSetupAdministrator,
} from "./tenantSetup";
export type {
  TenantSetupData,
  TenantAdministrator,
  TenantAdministratorData,
} from "./tenantSetup";

// Access-control directory schema + time-travel state (docs/accesscontrol.md
// §6/§8). Surfaced so consumers (e.g. the Haven directory-history UI) can read
// the time-travel DirectoryStateNode returned by
// MindooTenantDirectory.getDirectoryStateAt / getDirectoryStateHead.
export {
  ACCESS_CONTROL_FORM,
  ACL_DEFAULT_POLICY_DOC_ID,
  DEFAULT_POLICY_DEFAULTS,
  RULE_TYPES,
  DEFAULT_DEPOSIT_MAX_RECIPIENTS,
  MAX_DEPOSIT_RECIPIENTS,
  ruleMatchesDbid,
  RULE_TYPE_TO_DENY_FIELD,
  effectivePolicy,
  aclDbPolicyDocId,
  aclRuleDocId,
  aclTrustedWitnessDocId,
  encodeAclIdComponent,
  decodeAclIdComponent,
  aclKeyDistributionDocId,
  isKeyDistributionDocId,
  validateKeyDistribution,
  KEY_DISTRIBUTION_TYPE,
  ACL_KEY_DISTRIBUTION_PREFIX,
  PROTECTED_DISTRIBUTION_KEY_IDS,
  aclAppDistributionDocId,
  isAppDistributionDocId,
  validateAppDistribution,
  APP_DISTRIBUTION_TYPE,
  ACL_APP_DISTRIBUTION_PREFIX,
  aclSyncSetupPolicyDocId,
  isSyncSetupPolicyDocId,
  validateSyncSetupPolicy,
  SYNC_SETUP_POLICY_TYPE,
  SYNC_SETUP_POLICY_MODES,
  ACL_SYNC_SETUP_POLICY_PREFIX,
  aclDocHistoryPurgeDocId,
  isDocHistoryPurgeDocId,
  validateDocHistoryPurge,
  DOC_HISTORY_PURGE_TYPE,
  ACL_DOC_HISTORY_PURGE_PREFIX,
  type RuleType,
  type Operator,
  type WithFieldWhen,
  type WithFieldClause,
  type DefaultAccessPolicyDoc,
  DEFAULT_FREE_BUSY_WEEKS_AHEAD,
  effectiveFreeBusyWeeksAhead,
  effectiveCalendarShareMax,
  effectiveCalendarShareDefault,
  type CalendarShareLevel,
  type LlmEndpointPolicy,
  type LlmVoicePolicy,
  validateLlmEndpointPolicy,
  validateLlmVoicePolicy,
  isValidLlmEndpointUrl,
  type MediaGatewayPolicy,
  validateMediaGatewayPolicy,
  isValidMediaGatewayUrl,
  isValidMediaServerUrl,
  type EventGatewayPolicy,
  validateEventGatewayPolicy,
  isValidEventGatewayUrl,
  EVENT_GATEWAY_POLICY_FIELDS,
  isValidEventSiteUrl,
  type AclRuleDoc,
  type RuleTargets,
  type TrustedWitnessDoc,
  type AccessTier,
  type AccessDecision,
  type KeyVersionRef,
  type DeviceWrappedVersions,
  type KeyDistributionDoc,
  type KeyDistributionRequest,
  type KeyDistributionPushRecipient,
  type KeyDistributionView,
  type AppDistributionDoc,
  type AppDistributionRequest,
  type AppDistributionView,
  type AppDistributionInstall,
  type AppDistributionReconcilePlan,
  type SyncSetupPolicyDoc,
  type SyncSetupPolicyRequest,
  type SyncSetupPolicyView,
  type SyncSetupPolicyMode,
  type SyncSetupPolicyDatabase,
  type SyncSetupPolicyReconcilePlan,
  type DocHistoryPurgeDoc,
  type DocHistoryPurgeRequest,
  type DocHistoryPurgeView,
} from "./accesscontrol/types";
export {
  createGenesisNode,
  nodeCovering,
  isSamePerson,
  grantForSigningKey,
  signingKeysEqual,
  isAdminInNode,
  adminKeyForSigningKey,
  type DirectoryStateNode,
  type UserGrantSnapshot,
  type GroupSnapshot,
} from "./accesscontrol/DirectoryStateNode";
// Delegated administrators (docs/accesscontrol.md §6.13).
export {
  ADMIN_KEY_TYPE,
  ACL_ADMIN_KEY_PREFIX,
  ROOT_ONLY_DIRECTORY_DOC_PREFIXES,
  isRootOnlyDirectoryDocId,
  aclAdminKeyDocId,
  aclAdminKeyDocIdForKey,
  adminKeyFingerprint,
  adminKeyWindowFromDoc,
  adminKeySnapshotAt,
  adminKeyStatusAt,
  isAdminKeySnapshotValidAt,
  type AdminKeyDoc,
  type AdminKeySnapshot,
  type AdminKeyInfo,
  type AdminKeyStatus,
  type AdminKeyRevision,
} from "./accesscontrol/adminKeys";
export { AccessDeniedError } from "./accesscontrol/AccessDeniedError";
// The inbound half of the quarantine view (docs/accesscontrol.md §10): entries
// this device refused at materialization, read via MindooDB.getQuarantineLog.
export type {
  QuarantineReason,
  QuarantineRecord,
} from "./accesscontrol/materializationGuard";
export { fingerprintPublicKeyPem, normalizePublicKeyPem } from "./userkeys/fingerprint";
export { scopeSealedKeyId } from "./userkeys/scopedSealedKeys";

// User ID types
export type { PublicUserId, PrivateUserId } from "./userid";
export {
  abbreviateCanonicalName,
  buildCanonicalName,
  canonicalizeUsername,
  expandAbbreviatedName,
  formatCanonicalDisplayName,
  formatCanonicalUsernameLabel,
  getCanonicalNameVariants,
  isCanonicalName,
  normalizeCanonicalNameForComparison,
  parseCanonicalName,
  sanitizeCanonicalNamePart,
  usernamesEqual,
} from "./userid";
export type { CanonicalNameParts } from "./userid";

// Base classes
export { BaseMindooDB } from "./BaseMindooDB";
export { BaseMindooTenant } from "./BaseMindooTenant";
export { BaseMindooTenantFactory } from "./BaseMindooTenantFactory";

export {
  MindooDBServerAdmin,
  type MindooDBServerAdminOptions,
  type ServerConfig,
  type SystemAdminPrincipal,
  type ConfigBackupInfo,
  type ConfigBackupResponse,
} from "./MindooDBServerAdmin";

// Crypto
export type { CryptoAdapter } from "./crypto/CryptoAdapter";
export { RSAEncryption } from "./crypto/RSAEncryption";
export { MindooDocSigner } from "./crypto/MindooDocSigner";
export {
  decryptEncryptedField,
  encryptEncryptedField,
  getEncryptedFieldKeyId,
  type EncryptedFieldDecryptor,
  type EncryptedFieldEncryptor,
} from "./crypto/encryptedFields";
export type {
  EntryProvenance,
  EntrySignatureFields,
} from "./crypto/EntrySignature";

/**
 * Signature-verification primitives.
 *
 * Exported so an *outside* party — an evidence-bundle verifier, an auditor's
 * own tooling — can check MindooDB's claims with the same code that made them,
 * without a tenant, a server or a key. `verifyEntrySignatureCrypto` needs the
 * ciphertext only on the legacy path; given a `metadataSignature` it rebuilds
 * the signed bytes from metadata alone, so an entry chain is verifiable while
 * disclosing nothing about what any change contained.
 */
export {
  buildEntrySigningBytes,
  entrySignatureFieldsFromEntry,
  importEd25519PublicKeyFromPem,
  verifyEntrySignatureCrypto,
  verifyEntrySignatureWithImportedKey,
  base64ToBytes,
  bytesToBase64,
  ENTRY_SIGNATURE_LAYOUT_VERSION,
} from "./crypto/EntrySignature";
export {
  buildWitnessSigningBytes,
  verifyWitnessReceipt,
  witnessFieldsFromEntry,
  WITNESS_RECEIPT_LAYOUT_VERSION,
  type StampedWitnessFields,
  type WitnessReceiptFields,
} from "./crypto/WitnessReceipt";
export { entryTrustedTime, isProvisional } from "./storeEntryTime";

// Domain-separated statement signing (approval / counter-signature seals).
export {
  assertAllowedSigningDomain,
  buildDomainStatementBytes,
  isAllowedSigningDomain,
  InvalidSigningDomainError,
  MAX_DOMAIN_STATEMENT_BYTES,
  SIGNING_DOMAINS,
  type SigningDomain,
} from "./crypto/DomainStatement";

// RFC 3161 timestamp transport (direct browser call + server proxy fallback).
export {
  BROWSER_REACHABLE_TSA,
  DEFAULT_TIMESTAMP_TIMEOUT_MS,
  MAX_TIMESTAMP_RESPONSE_BYTES,
  TIMESTAMP_QUERY_CONTENT_TYPE,
  TIMESTAMP_REPLY_CONTENT_TYPE,
  TimestampRequestError,
  requestTimestampDirect,
  requestTimestampViaProxy,
  requestTimestampWithFallback,
  type ProxyTimestampOptions,
  type TimestampSource,
  type TimestampTokenResult,
  type TimestampWithFallbackOptions,
} from "./timestamps/timestampClient";

// Document copy across databases (docs/document-copy.md)
export type {
  CopyDocumentAuthorship,
  CopyDocumentFailure,
  CopyDocumentMode,
  CopyDocumentOptions,
  CopyDocumentResult,
  CopyDocumentSelector,
  CopyDocumentsOptions,
  CopyDocumentsResult,
  CopyFeasibility,
  CopyFeasibilityReason,
  CopyFeasibilityReasonCode,
  CopyProgress,
  CopyProgressPhase,
  CopyStrategy,
} from "./copy/types";
export {
  verifyEntryProvenance,
  type ProvenanceVerification,
  type ProvenanceVerificationStatus,
} from "./copy/provenance";
export { buildDocHistoryPurgeRequest } from "./copy/copyDocuments";
export {
  DOCUMENT_ARCHIVE_EXTENSION,
  DOCUMENT_ARCHIVE_FORMAT,
  DOCUMENT_ARCHIVE_VERSION,
  DocumentArchiveConflictError,
  DocumentArchiveFormatError,
  type DocumentArchive,
  type DocumentArchiveAuthor,
  type DocumentArchiveDocument,
  type DocumentArchiveDocumentSummary,
  type DocumentArchiveEntryRecord,
  type DocumentArchiveFiles,
  type DocumentArchiveImportCheck,
  type DocumentArchiveManifest,
  type ExportDocumentArchiveOptions,
  type ImportDocumentArchiveOptions,
  type ImportDocumentArchiveResult,
} from "./archive/documentArchive";
export type { FlattenedDocumentProvenance } from "./copy/flatten";
export type {
  CopyAdmissionCheck,
  CopyAdmissionPreflight,
} from "./copy/preflight";

// Keys
export { KeyBag, type KeyDetail } from "./keys/KeyBag";

// URI
export {
  encodeMindooURI,
  decodeMindooURI,
  isMindooURI,
  encodeKeyDistributionRequest,
  decodeKeyDistributionRequest,
  encodeAppDistributionRequest,
  decodeAppDistributionRequest,
  encodeSyncSetupPolicyRequest,
  decodeSyncSetupPolicyRequest,
  encodeDocHistoryPurgeRequest,
  decodeDocHistoryPurgeRequest,
  type MindooURIType,
  type DecodedMindooURI,
} from "./uri/MindooURI";
export {
  encodeJoinRequestUri,
  decodeJoinRequestUri,
  normalizeJoinRequestPayload,
  normalizeRequestedDocKeyIds,
} from "./uri/joinRequestUri";
export {
  encodeAdminRequestUri,
  decodeAdminRequestUri,
  encodeAdminResponseUri,
  decodeAdminResponseUri,
  type AdminRequest,
  type AdminResponse,
} from "./uri/adminUri";

// Errors
export {
  SymmetricKeyNotFoundError,
  DocumentNotFoundError,
  DocumentDeletedError,
  BulkChangeError,
  isDocumentMissingError,
  isSymmetricKeyNotFound,
  MissingDependencyError,
  isMissingDependencyError,
  DeviceAccessRevokedError,
  isDeviceAccessRevokedError,
} from "./errors";
export {
  DocumentTooLargeError,
  isDocumentTooLargeError,
  setDocumentLoadBudget,
  getDocumentLoadBudget,
  estimateDocumentLoad,
  countChunkOps,
  APPLY_CHANGES_SLICE_OPS,
  type DocumentLoadEstimate,
} from "./documentLoadGuard";

// Cache
export type { LocalCacheRecord, LocalCacheStore } from "./cache/LocalCacheStore";
export { InMemoryLocalCacheStore } from "./cache/LocalCacheStore";
export { EncryptedLocalCacheStore } from "./cache/EncryptedLocalCacheStore";
export { listCacheIds, putCacheRecords } from "./cache/LocalCacheStore";
export { SqliteLocalCacheStore, type SqliteLocalCacheStoreOptions } from "./cache/SqliteLocalCacheStore";
export {
  createSqliteCacheStore,
  type SqliteCacheConnection,
  type SqliteCacheStoreOptions,
} from "./cache/createSqliteCacheStore";
export {
  SqliteDocStateTable,
  getDocStateTable,
  withDocStateTable,
  type DocStateCapableCacheStore,
  type DocStateRow,
  type DocStateTable,
  type DocStateWrite,
  type SqliteDocStateTableOptions,
} from "./cache/DocStateTable";
export {
  SqliteFulltextTable,
  getFulltextTable,
  withFulltextTable,
  type FulltextCapableCacheStore,
  type FulltextTable,
  type FulltextTableHit,
  type FulltextTableWrite,
  type FulltextVectorRow,
  type SqliteFulltextTableOptions,
} from "./cache/FulltextTable";
export {
  SqliteSummaryTable,
  getSummaryTable,
  withSummaryTable,
  type SqliteSummaryTableOptions,
  type SummaryCapableCacheStore,
  type SummaryTable,
  type SummaryTableSelect,
  type SummaryTableWrite,
} from "./cache/SummaryTable";
export {
  collationKey,
  compareCollated,
  resolveCollation,
  type CollationName,
} from "./collation/collationKey";
export {
  CacheManager,
  type ICacheable,
  type CacheManagerOptions,
} from "./cache/CacheManager";

// Utilities
export {
  generateObjectId,
  OBJECT_ID_LENGTH,
  generateDocId,
  generateTenantId,
  matchesDocIdPrefix,
  matchesAnyDocIdPrefix,
  normalizeDocIdPrefixes,
  generateDocEntryId,
  generateDepsFingerprint,
  generateAttachmentChunkId,
  generateUniqueAttachmentChunkId,
  generateAttachmentId,
  generateRandomUuid,
  generateFileUuid7,
  generateChunkUuid7,
  parseDocEntryId,
  parseAttachmentChunkId,
  isDocEntryId,
  isAttachmentChunkId,
  extractDocIdFromEntryId,
  computeContentHash,
  semanticNow,
  setSemanticTimeSourceForTesting,
  createQuantizedTimeSource,
} from "./utils";

// Content-addressed stores
export { StoreKind } from "./appendonlystores/types";
export {
  type ContentAddressedStore,
  type ContentAddressedStoreFactory,
  type CreateStoreResult,
  type OpenStoreOptions,
  type StoreCompactionStatus,
  type StoreScanCursor,
  type StoreScanFilters,
  type StoreScanResult,
  type StoreIdBloomSummary,
  type MaterializationPlanOptions,
  type MaterializationPlanDiagnostics,
  type DocumentMaterializationPlan,
  type DocumentMaterializationBatchPlan,
} from "./appendonlystores/types";
// Per-entry push rejection (sync-v5). A host that surfaces or re-submits refused
// entries needs the class and its predicates, not just the reason string.
export {
  PUT_REJECTION_CLASSES,
  isResubmittableRejection,
  isSelfResolvingRejection,
  rejectionClassOf,
  type PutEntriesAck,
  type PutRejectionClass,
  type RejectedPutEntry,
} from "./appendonlystores/types";
export {
  InMemoryContentAddressedStore,
  InMemoryContentAddressedStoreFactory,
} from "./appendonlystores/InMemoryContentAddressedStore";
// Drafts (docs/drafts.md)
export {
  LayeredContentAddressedStore,
  type LayeredScanCursor,
} from "./appendonlystores/LayeredContentAddressedStore";
export { DraftNotAllowedError } from "./drafts/DraftDatabaseContext";
export {
  RpcContentAddressedStore,
  RpcContentAddressedStoreFactory,
  SQLITE_STORE_RPC_METHODS,
  type RpcContentAddressedStoreFactoryOptions,
  type StoreRpcClientTransport,
  type StoreRpcGetEntriesResult,
  type StoreRpcOptionalMethod,
  type StoreRpcRequest,
  type StoreRpcTarget,
} from "./appendonlystores/rpc/RpcContentAddressedStore";
export {
  SchemaTooNewError,
  addColumnIfMissing,
  migrateSchema,
  type SchemaOptions,
  type SchemaStep,
} from "./appendonlystores/sqlite/sqliteSchema";
export {
  RpcSqliteExecutor,
  SqlRpcServer,
  isSqlRpcRequest,
  type RpcSqliteExecutorOptions,
  type SqlRpcClientTransport,
  type SqlRpcOp,
  type SqlRpcOpKind,
  type SqlRpcRequest,
  type SqlRpcResponse,
  type SqlRpcServerBytes,
  type SqlRpcServerOptions,
} from "./appendonlystores/rpc/SqlRpc";
export {
  MigratingContentAddressedStoreFactory,
  migrateStoreEntries,
  withStoreMigration,
  type StoreMigrationOptions,
} from "./appendonlystores/migration/StoreMigration";
export {
  StoreRpcServer,
  type StoreRpcServerBytes,
  type StoreRpcServerOptions,
} from "./appendonlystores/rpc/StoreRpcServer";

// Network
export { AuthenticationService } from "./appendonlystores/network/AuthenticationService";
export type {
  NetworkTransport,
  NetworkTransportConfig,
} from "./appendonlystores/network/NetworkTransport";
export {
  type NetworkEncryptedEntry,
  type UserPublicKeys,
  type NetworkAuthTokenPayload,
  type AuthChallenge,
  type AuthResult,
  type NetworkSyncCapabilities,
  type StoreChangeEvent,
  NetworkErrorType,
  NetworkError,
} from "./appendonlystores/network/types";
export * from "./fetchkeys";
export {
  fetchInBackground,
  openStoreWithFetchKey,
  type BackgroundFetchResult,
  type BackgroundFetchTarget,
} from "../appendonlystores/network/fetchInBackground";
export { ClientNetworkContentAddressedStore } from "../appendonlystores/network/ClientNetworkContentAddressedStore";
export { ServerNetworkContentAddressedStore } from "../appendonlystores/network/ServerNetworkContentAddressedStore";
export { HttpTransport } from "../appendonlystores/network/HttpTransport";

// Indexing - Virtual Views
export {
  VirtualView,
  VirtualViewFactory,
  VirtualViewBuilder,
  VirtualViewNavigatorBuilder,
  VirtualViewColumn,
  VirtualViewNavigator,
  VirtualViewEntryData,
  VirtualViewDataChange,
  MindooDBVirtualViewDataProvider,
  ColumnSorting,
  TotalMode,
  CategorizationStyle,
  WithCategories,
  WithDocuments,
  SelectedOnly,
  type VirtualViewColumnOptions,
  type IVirtualViewDataProvider,
  type MindooDBVirtualViewDataProviderOptions,
  type ScopedDocId,
  type ColumnValueFunction,
  type DocumentFilterFunction,
  type VirtualViewUpdateStats,
  type ViewDataSourceInfo,
  type WithDBOptions,
  VirtualViewFilingJoin,
  VirtualViewMergedNavigator,
  type MergedEntryKey,
  type MergedNavigatorPage,
  type MergedNavigatorOptions,
  type FilingStoreSource,
  type FilingRefChanges,
  type IFilingAwareDataProvider,
  type ReadEntriesOptions,
  type ViewEntry,
  type ViewNavigator,
  type MergedViewNavigator,
  SqlViewIndex,
  SqlViewNavigator,
  SqlViewMergedNavigator,
  viewRowLayout,
  type ViewChangeBatch,
} from "./indexing/virtualviews";

// Summary-first data provider factory (summary buffer when possible,
// materialized documents on request/fallback)
export {
  createViewDataProvider,
  collectSummaryFallbackReasons,
  filterExpressionToDocumentFilter,
  type CreateViewDataProviderOptions,
  type CreateViewDataProviderResult,
  type ViewDataProviderSource,
} from "./indexing/createViewDataProvider";

// Expression language (formerly mindoodb-view-language; that package
// re-exports these symbols as a compatibility wrapper)
export * from "./expressions";

// History index (docs/history-index.md)
export {
  HISTORY_SETUP_FIELD,
  MAX_HISTORY_FIELDS,
  type HistoryConfig,
  type HistoryIndexState,
  type HistoryIndexStatus,
  type HistoryIndexUpdateOptions,
  type HistoryAgent,
} from "./history/types";
export {
  MemoryHistoryTable,
  SqliteHistoryTable,
  getHistoryTable,
  withHistoryTable,
  type HistoryTable,
  type HistoryCapableCacheStore,
  type SqliteHistoryTableOptions,
} from "./history/HistoryTable";

export {
  trendBuckets,
  type HistoryTime,
  type HistoryCoverage,
  type HistoryBucket,
  type HistoryQueryOptions,
  type MindooHistoryQuery,
  type MindooHistoryRow,
  type MindooHistoryQueryResult,
  type MindooTrendRequest,
  type MindooTrendPoint,
  type MindooTrendResult,
  type MindooDurationsRequest,
  type MindooDurationStats,
  type MindooTransitionsRequest,
  type MindooTransition,
  type MindooChangeStatsRequest,
  type MindooChangeStat,
  type MindooAgentRunsRequest,
  type MindooAgentRun,
  type MindooAgentRunsResult,
} from "./history/historyQueries";

// Ad-hoc query engine over the document summary buffer
export {
  executeQuery,
  executeQueryLive,
  MindooQueryError,
  EphemeralSummaryView,
  createEphemeralSummaryView,
  queryViewAcross,
  queryAcross,
  distanceBetween,
  executeAggregate,
  type MindooAggregateRequest,
  type MindooAggregateTotal,
  type MindooAggregateGroup,
  type MindooAggregateResult,
  type MindooQueryAcrossSource,
  type EphemeralViewSource,
  type MindooQuerySubscription,
  type MindooQueryViewDefinition,
  type MindooQuery,
  type MindooQueryInclude,
  type MindooQueryIncludeCardinality,
  type MindooQueryIncludeSlots,
  type MindooQueryRelated,
  type MindooQueryRelatedFigures,
  type MindooQuerySortKey,
  type MindooQueryTextClause,
  type MindooQueryNearClause,
  type MindooQueryGeoClause,
  type MindooGeoPoint,
  type MindooGeoBox,
  type MindooQueryErrorCode,
  type MindooQueryOptions,
  type MindooQueryRow,
  type MindooQueryCoverage,
  type MindooQueryResult,
  type TimeBasis,
  type MindooTimePoint,
  type TimeRounding,
  type MindooCompareAtRequest,
  type MindooCompareAtChange,
  type MindooCompareAtResult,
  DEFAULT_INCLUDE_LIMIT,
  MAX_INCLUDE_DEPTH,
  MAX_RELATED_ENTRIES,
} from "./query";

// Indexing - Document summary buffer (ad-hoc query substrate)
export {
  DocumentSummaryStore,
  SummaryVirtualViewDataProvider,
  type SummaryVirtualViewDataProviderOptions,
  resolveSummaryConfig,
  computeSummaryConfigFingerprint,
  sanitizeSummaryConfig,
  isIdPrefixFilterCoveredByScope,
  extractSummaryFields,
  getSummaryFieldValue,
  isFieldPathCovered,
  DEFAULT_SUMMARY_MAX_VALUE_BYTES,
  DB_SETUP_DOC_ID,
  SUMMARY_SETUP_FIELD,
  ATTACHMENTS_FIELD,
  type SummaryAttachmentInfo,
  type SummaryRecipientInfo,
  type SummaryConfig,
  type ResolvedSummaryConfig,
  type DocumentSummaryEntry,
  type SummaryCoverage,
} from "./indexing/summary";

// Indexing - Document full-text index (opt-in, see docs/fulltext-search.md)
export {
  DocumentFullTextIndex,
  MiniSearchAdapter,
  createTokenizer,
  resolveFulltextConfig,
  sanitizeFulltextConfig,
  computeFulltextConfigFingerprint,
  collectPlainText,
  extractFulltextFields,
  encodeVector,
  decodeVector,
  MAX_VECTOR_LENGTH,
  DEFAULT_NEAR_LIMIT,
  type VectorHit,
  type VectorSearch,
  FULLTEXT_SETUP_FIELD,
  FULLTEXT_ATTACHMENT_FIELD,
  FULLTEXT_INDEX_FORMAT_VERSION,
  DEFAULT_FULLTEXT_MAX_FIELD_BYTES,
  type SearchEngineAdapter,
  type FulltextConfig,
  type ResolvedFulltextConfig,
  type FulltextCoverage,
  type FulltextSearchHit,
  type FulltextSearchOptions,
  type FulltextSearchResult,
  type AttachmentTextExtractor,
} from "./indexing/fulltext";

// Attachment text extraction setup (host-side services like Haven's OCR;
// results are persisted at the attachment entry, see docs/fulltext-search.md)
export {
  EXTRACTION_SETUP_FIELD,
  sanitizeExtractionConfig,
  type ExtractionConfig,
} from "./extraction/types";

// Invitation links and the join-request inbox (docs/invitations.md)
export * from "./joinrequests";

// Delegation of personal databases (docs/accesscontrol.md §6.11, "Delegation")
export {
  PERSONAL_SHARES_DOC_ID_PREFIX,
  PERSONAL_SHARES_FORM,
  DELEGABLE_PERSONAL_DATABASES,
  SEND_ON_BEHALF_DOC_ID_PREFIXES,
  DELEGATE_PROTECTED_DOC_ID_PREFIXES,
  delegatedRight,
  type PersonalShareRight,
  type PersonalShareDelegate,
  type PersonalShareDepositKey,
  type PersonalSharesRecord,
} from "./personalShares";

// Guest tickets (docs/accesscontrol.md §6.14)
export {
  GUEST_TICKET_DOC_ID_PREFIX,
  GUEST_TICKET_FORM,
  GUEST_TICKET_MAX_FAILED_PINS,
  DEFAULT_GUEST_TICKET_LIMITS,
  DEFAULT_GUEST_TICKET_PIN_PARAMS,
  guestTicketDepositPrefix,
  normalizeGuestTicketPin,
  hashGuestTicketPin,
  verifyGuestTicketPin,
  parseGuestTicket,
  type GuestTicketAccess,
  type GuestTicketInfo,
  type GuestTicketMode,
  type GuestTicketPinHash,
  type GuestTicketPinKind,
  type GuestTicketRecord,
  type GuestTicketStatus,
} from "./guestTickets";
export { DEFAULT_KNOCK_TICKET_MAX_USES, MAX_GUEST_CHAT_INVITE_LIFETIME_MS } from "./guestTickets";

// Guests in calls (docs/accesscontrol.md §6.15)
export {
  openLiveSubChannel,
  isLiveSubChannelName,
  LIVE_SUB_MAX_AGE_MS,
  LIVE_SUB_MAX_PAYLOAD_BYTES,
  type LiveSubChannel,
  type LiveSubMessage,
  type LiveSubSender,
  type LiveSubChannelState,
  type LiveSubTransport,
} from "./live/LiveSubChannel";
export {
  GUEST_ADMISSION_DOC_ID_PREFIX,
  GUEST_ADMISSION_REVOCATION_DOC_ID_PREFIX,
  GUEST_ADMISSION_EXTENSION_DOC_ID_PREFIX,
  GUEST_ADMISSION_FORM,
  GUEST_CALL_CHANNEL_REGEX,
  LOBBY_CHANNEL,
  MAX_GUEST_ADMISSION_LIFETIME_MS,
  MAX_GUEST_CHAT_ADMISSION_LIFETIME_MS,
  guestAdmissionMaxLifetime,
  guestAdmissionEnd,
  guestChatMayRead,
  isGuestChatEntryShape,
  isLiveSubChannel,
  parseGuestAdmission,
  type GuestAdmissionAccess,
  type GuestAdmissionChat,
  type GuestAdmissionExtensionRecord,
  type GuestAdmissionInfo,
  type GuestAdmissionRecord,
  type GuestAdmissionRight,
} from "./guestAdmissions";
export { argon2id, blake2b, type Argon2idParams } from "./crypto/argon2id";
export {
  encodeGuestLink,
  decodeGuestLink,
  GUEST_LINK_VERSION,
  type GuestLink,
  type GuestLinkDeposit,
  isGuestWrappedKey,
  type GuestWrappedKey,
} from "../guest/guestLink";
export { unwrapGuestContentKey, wrapGuestContentKey } from "../guest/guestKeyWrap";

// Deposit keys of team mailboxes (docs/accesscontrol.md §6.11, "Team databases")
export { TEAM_SHARES_DOC_ID_PREFIX, TEAM_SHARES_FORM, type TeamSharesRecord } from "./teamShares";

// Materialization in worker threads for bulk passes (summary build), see
// MindooTenant.setMaterializationPool.
export { InlineMaterializationPool, type MaterializationPool } from "./materialize/pool";
export {
  WorkerMaterializationPool,
  installMaterializeWorker,
  type MaterializeWorkerLike,
  type MaterializeWorkerScope,
  type WorkerMaterializationPoolOptions,
} from "./materialize/workerPool";
export type { MaterializeTask, MaterializeResult } from "./materialize/materializeCore";
