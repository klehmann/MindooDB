import {
  extractActiveKeyPairs,
  extractDeviceSelfGrant,
  extractRevokedKeyPairs,
  extractWipeRequestedSigningKeys,
} from "./grantKeys";
import {
  ACCESS_CONTROL_FORM,
  ACL_DEFAULT_POLICY_DOC_ID,
  AclRuleDoc,
  DefaultAccessPolicyDoc,
  LlmEndpointPolicy,
  LlmVoicePolicy,
  LLM_VOICE_PROVIDER_PATTERN,
  LLM_VOICE_REGION_PATTERN,
  MediaGatewayPolicy,
  EventGatewayPolicy,
  EVENT_GATEWAY_POLICY_FIELDS,
  RULE_TYPES,
  RuleType,
  TrustedWitnessDoc,
  WithFieldClause,
  decodeAclIdComponent,
} from "./types";
import { ADMIN_KEY_TYPE, adminKeyWindowFromDoc } from "./adminKeys";
import {
  adminKeyForSigningKey,
  DirectoryStateChainBuilder,
  UserGrantSnapshot,
} from "./DirectoryStateNode";

const ACL_DB_POLICY_PREFIX = "acl_dbpolicy_";

/** Parse a policy document's fields into a {@link DefaultAccessPolicyDoc}. */
export function parsePolicyDoc(data: Record<string, unknown>): DefaultAccessPolicyDoc {
  const bool = (v: unknown): boolean | undefined => (typeof v === "boolean" ? v : undefined);
  // An array of strings, or undefined when absent/malformed (treated as
  // unconstrained). Non-string members are dropped defensively.
  const stringArray = (v: unknown): string[] | undefined =>
    Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : undefined;
  return {
    form: ACCESS_CONTROL_FORM,
    type: "defaultpolicy",
    disableAllAccessChecksAndPolicies: bool(data.disableAllAccessChecksAndPolicies),
    denyDocCreate: bool(data.denyDocCreate),
    denyDocChange: bool(data.denyDocChange),
    denyDocDelete: bool(data.denyDocDelete),
    denyDocUndelete: bool(data.denyDocUndelete),
    denyDocSnapshot: bool(data.denyDocSnapshot),
    denyDocRead: bool(data.denyDocRead),
    docReadScope:
      data.docReadScope === "own" ? "own" : data.docReadScope === "all" ? "all" : undefined,
    defaultCreateKeyId:
      typeof data.defaultCreateKeyId === "string" ? data.defaultCreateKeyId : undefined,
    databaseCreationPolicy:
      data.databaseCreationPolicy === "directory-restricted"
        ? "directory-restricted"
        : data.databaseCreationPolicy === "open"
          ? "open"
          : undefined,
    allowedDbIds: stringArray(data.allowedDbIds),
    requireMetadataSignatureSince:
      typeof data.requireMetadataSignatureSince === "number" &&
      Number.isFinite(data.requireMetadataSignatureSince)
        ? data.requireMetadataSignatureSince
        : undefined,
    requireUserKeyGenerationSignatureSince:
      typeof data.requireUserKeyGenerationSignatureSince === "number" &&
      Number.isFinite(data.requireUserKeyGenerationSignatureSince)
        ? data.requireUserKeyGenerationSignatureSince
        : undefined,
    llm: parseLlmEndpointPolicy(data.llm),
    media: parseMediaGatewayPolicy(data.media),
    events: parseEventGatewayPolicy(data.events),
    personalDatabasePrefixes: stringArray(data.personalDatabasePrefixes)?.filter((prefix) => /^[a-z][a-z0-9]*_$/.test(prefix)),
    internalMail:
      data.internalMail === "off" || data.internalMail === "members" || data.internalMail === "rules"
        ? data.internalMail
        : undefined,
    internalMailLimits: parseInternalMailLimits(data.internalMailLimits),
    freeBusy:
      data.freeBusy === "off" || data.freeBusy === "members" || data.freeBusy === "rules" ? data.freeBusy : undefined,
    mailDelegation:
      data.mailDelegation === "off" || data.mailDelegation === "members" || data.mailDelegation === "rules"
        ? data.mailDelegation
        : undefined,
    guestTickets:
      data.guestTickets === "off" || data.guestTickets === "members" || data.guestTickets === "rules"
        ? data.guestTickets
        : undefined,
    guestTicketLimits: parseGuestTicketLimits(data.guestTicketLimits),
    guestMeetings: data.guestMeetings === "off" || data.guestMeetings === "members" ? data.guestMeetings : undefined,
    guestChats: data.guestChats === "off" || data.guestChats === "members" ? data.guestChats : undefined,
    freeBusyWeeksAhead:
      typeof data.freeBusyWeeksAhead === "number" && Number.isFinite(data.freeBusyWeeksAhead)
        ? data.freeBusyWeeksAhead
        : undefined,
    calendarShareMax:
      data.calendarShareMax === "busy" || data.calendarShareMax === "business" || data.calendarShareMax === "all"
        ? data.calendarShareMax
        : undefined,
    calendarShareDefault:
      data.calendarShareDefault === "none" ||
      data.calendarShareDefault === "busy" ||
      data.calendarShareDefault === "business" ||
      data.calendarShareDefault === "all"
        ? data.calendarShareDefault
        : undefined,
  };
}

function parseGuestTicketLimits(value: unknown): { maxLifetimeMs?: number; maxBytes?: number } | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  const positive = (x: unknown) => (typeof x === "number" && Number.isInteger(x) && x > 0 ? x : undefined);
  return { maxLifetimeMs: positive(v.maxLifetimeMs), maxBytes: positive(v.maxBytes) };
}

function parseInternalMailLimits(value: unknown): { maxBytesPerMail?: number; maxMailsPerHour?: number } | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  const positive = (x: unknown) => (typeof x === "number" && Number.isInteger(x) && x > 0 ? x : undefined);
  return { maxBytesPerMail: positive(v.maxBytesPerMail), maxMailsPerHour: positive(v.maxMailsPerHour) };
}

/**
 * Parse the `llm` block of a default policy. Malformed members are dropped
 * rather than failing the whole policy; a block without usable members still
 * counts as present (and restricts nothing).
 */
export function parseLlmEndpointPolicy(value: unknown): LlmEndpointPolicy | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const raw = value as Record<string, unknown>;
  const result: LlmEndpointPolicy = {};
  if (Array.isArray(raw.allowedEndpoints)) {
    result.allowedEndpoints = raw.allowedEndpoints
      .filter((entry): entry is string => typeof entry === "string")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
  }
  if (typeof raw.defaultEndpoint === "string" && raw.defaultEndpoint.trim()) {
    result.defaultEndpoint = raw.defaultEndpoint.trim();
  }
  if (typeof raw.denyUse === "boolean") {
    result.denyUse = raw.denyUse;
  }
  const voice = parseLlmVoicePolicy(raw.voice);
  if (voice) {
    result.voice = voice;
  }
  return result;
}

function stringList(value: unknown, keep: (entry: string) => boolean): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && keep(entry));
}

/**
 * Parse the `voice` part of the `llm` block. Malformed members are dropped; an
 * object without usable members still counts as present (and restricts nothing).
 */
export function parseLlmVoicePolicy(value: unknown): LlmVoicePolicy | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const raw = value as Record<string, unknown>;
  const result: LlmVoicePolicy = {};
  const providers = stringList(raw.allowedProviders, (entry) => LLM_VOICE_PROVIDER_PATTERN.test(entry));
  if (providers) result.allowedProviders = providers;
  const endpoints = stringList(raw.allowedEndpoints, () => true);
  if (endpoints) result.allowedEndpoints = endpoints;
  const regions = stringList(raw.allowedRegions, (entry) => LLM_VOICE_REGION_PATTERN.test(entry));
  if (regions) result.allowedRegions = regions;
  if (typeof raw.localOnly === "boolean") result.localOnly = raw.localOnly;
  if (typeof raw.denyUse === "boolean") result.denyUse = raw.denyUse;
  return result;
}

/**
 * Parse the `media` block of a policy document. A malformed member is dropped
 * rather than failing the whole policy. Nothing is validated here beyond the
 * type; `getMediaGatewayPolicy` decides what a reader is given.
 */
export function parseMediaGatewayPolicy(value: unknown): MediaGatewayPolicy | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const raw = value as Record<string, unknown>;
  const result: MediaGatewayPolicy = {};
  if (typeof raw.gatewayUrl === "string" && raw.gatewayUrl.trim()) {
    result.gatewayUrl = raw.gatewayUrl.trim();
  }
  if (Array.isArray(raw.mediaUrls)) {
    result.mediaUrls = raw.mediaUrls
      .filter((entry): entry is string => typeof entry === "string")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
  }
  return result;
}

/**
 * Parse the `events` block of a policy document. A malformed member is
 * dropped rather than failing the whole policy; `getEventGatewayPolicy`
 * decides what a reader is given.
 */
export function parseEventGatewayPolicy(value: unknown): EventGatewayPolicy | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const raw = value as Record<string, unknown>;
  const result: EventGatewayPolicy = {};
  for (const field of EVENT_GATEWAY_POLICY_FIELDS) {
    const entry = raw[field];
    if (typeof entry === "string" && entry.trim()) {
      result[field] = entry.trim();
    }
  }
  return result;
}

/** Parse a rule document's fields into an {@link AclRuleDoc}. */
export function parseRuleDoc(data: Record<string, unknown>, ruleType: RuleType): AclRuleDoc {
  const usersHashes = Array.isArray(data.users_hashes)
    ? data.users_hashes.filter((h): h is string => typeof h === "string")
    : [];
  const withfields = Array.isArray(data.withfields)
    ? (data.withfields as unknown[]).filter((c): c is WithFieldClause =>
        !!c && typeof c === "object" && typeof (c as WithFieldClause).key === "string")
    : undefined;
  return {
    form: ACCESS_CONTROL_FORM,
    type: ruleType,
    ruleId: data.ruleId as string,
    description: typeof data.description === "string" ? data.description : undefined,
    dbid: typeof data.dbid === "string" ? data.dbid : "*",
    withfields,
    users_hashes: usersHashes,
    users_encrypted: typeof data.users_encrypted === "string" ? data.users_encrypted : "",
    action: data.action === "deny" ? "deny" : "allow",
    ...(ruleType === "doc_deposit" && typeof data.maxRecipients === "number"
      ? { maxRecipients: data.maxRecipients }
      : {}),
    ...(ruleType === "doc_deposit" && Array.isArray(data.docIdPrefixes)
      ? { docIdPrefixes: data.docIdPrefixes.filter((p): p is string => typeof p === "string" && p.length > 0) }
      : {}),
  };
}

/** A single directory document revision to project onto the time-travel chain. */
export interface DirectoryRevisionInput {
  docId: string;
  data: Record<string, unknown>;
  deleted: boolean;
  trustedTime: number;
  /** Normalizes a raw group name (e.g. lowercase) for keying group snapshots. */
  normalizeGroupName: (name: string) => string;
}

/**
 * Classify a single directory document revision and feed it into the
 * time-travel {@link DirectoryStateChainBuilder} at the revision's trusted time
 * (docs/accesscontrol.md §6, §8).
 *
 * This is the revision-grain projection: it is called once per persisted change
 * (not once per merged document), so every intermediate policy/grant/group
 * state becomes its own chain node.
 */
export function projectDirectoryRevision(
  builder: DirectoryStateChainBuilder,
  input: DirectoryRevisionInput
): void {
  const { docId, data, deleted, trustedTime } = input;

  const isGroup = data.form === "group" && data.type === "group" && typeof data.groupName === "string";
  // A document that stopped being a group takes its members with it (a no-op
  // for every document that never was one).
  if (!isGroup) builder.removeGroupDoc(docId, trustedTime);

  // Grant documents (`useroperation`/`grantaccess`). Revocation is expressed by
  // removing keys from the grant in place (§6.5), so a contribution with an
  // empty key array deactivates that document's share of the user. Multiple
  // grant documents for the same `username_hash` union their device keys
  // (matching `trustedKeysCache` / admin grant overview).
  if (data.form === "useroperation" && data.type === "grantaccess") {
    if (deleted) {
      builder.removeGrantDoc(docId, trustedTime);
      return;
    }
    if (typeof data.username_hash === "string") {
      // Build signing/encryption arrays from paired entries so index alignment
      // survives the cross-document union in the chain builder.
      const pairs = extractActiveKeyPairs(data);
      const signingKeys = pairs.map((pair) => pair.signingPublicKey);
      const grant: UserGrantSnapshot = {
        usernameHash: data.username_hash,
        signingKeys,
        encryptionKeys: pairs.map((pair) => pair.encryptionPublicKey),
        wipeRequestedSigningKeys: extractWipeRequestedSigningKeys(data),
        active: signingKeys.length > 0,
      };
      const deviceSelfGrant = extractDeviceSelfGrant(data);
      if (deviceSelfGrant) grant.deviceSelfGrant = deviceSelfGrant;
      const revoked = extractRevokedKeyPairs(data).map((pair) => pair.signingPublicKey);
      if (revoked.length > 0) grant.revokedSigningKeys = revoked;
      builder.applyGrantDoc(docId, grant, trustedTime);
    }
    return;
  }

  // Access-control documents (policies, rules, trusted witnesses), §6.
  if (data.form === ACCESS_CONTROL_FORM) {
    projectAccessControlDoc(builder, docId, data, deleted, trustedTime);
    return;
  }

  // Group documents (§8.1): each document's members contribute to the
  // union-by-name group snapshot, keyed by the document id so revisions and
  // deletions are tracked per document.
  if (isGroup) {
    const name = input.normalizeGroupName(data.groupName as string);
    if (deleted) {
      builder.removeGroupDoc(docId, trustedTime);
    } else {
      const memberHashes = Array.isArray(data.members_hashes)
        ? data.members_hashes.filter((h): h is string => typeof h === "string")
        : [];
      builder.applyGroupDoc(docId, name, memberHashes, trustedTime);
    }
  }
}

/** Project an `accesscontrol` document onto the chain. Deletions remove. */
function projectAccessControlDoc(
  builder: DirectoryStateChainBuilder,
  docId: string,
  data: Record<string, unknown>,
  deleted: boolean,
  trustedTime: number
): void {
  // Default tenant policy / per-database policy share the same shape and are
  // distinguished by their fixed document id (§6.1, §6.2).
  if (data.type === "defaultpolicy") {
    if (deleted) return;
    const policy = parsePolicyDoc(data);
    if (docId === ACL_DEFAULT_POLICY_DOC_ID) {
      builder.applyDefaultPolicy(policy, trustedTime);
    } else if (docId.startsWith(ACL_DB_POLICY_PREFIX)) {
      const dbid = decodeAclIdComponent(docId.slice(ACL_DB_POLICY_PREFIX.length));
      builder.applyDbPolicy(dbid, policy, trustedTime);
    }
    return;
  }

  // Key-distribution documents carry no directory-state projection (they are
  // read directly by recipient clients during reconcile); skip them here.
  if (data.type === "keydistribution") {
    return;
  }

  // App-distribution documents likewise carry no directory-state projection
  // (recipient Haven clients read them directly during the post-sync reconcile);
  // skip them here.
  if (data.type === "appdistribution") {
    return;
  }

  // Sync-setup-policy documents likewise carry no directory-state projection
  // (recipient Haven clients read them directly during the post-sync Sync-page
  // reconcile); skip them here.
  if (data.type === "syncsetuppolicy") {
    return;
  }

  // Document-history purge requests carry no directory-state projection (clients
  // and the sync server read them directly during the post-sync purge reconcile);
  // skip them here.
  if (data.type === "dochistorypurge") {
    return;
  }

  // Delegated admin key (§6.13). Only root-signed revisions reach this point:
  // the directory load path drops these documents from any other signer.
  if (data.type === ADMIN_KEY_TYPE && typeof data.signingPublicKey === "string") {
    if (deleted) {
      builder.removeAdminKey(data.signingPublicKey, trustedTime);
      return;
    }
    const previous = adminKeyForSigningKey(builder.getHead(), data.signingPublicKey) ?? null;
    const snapshot = adminKeyWindowFromDoc(data, trustedTime, previous);
    if (snapshot) builder.applyAdminKey(snapshot, trustedTime);
    return;
  }

  // Trusted witness (§6.4).
  if (data.type === "trustedwitness" && typeof data.witnessPublicKey === "string") {
    if (deleted) {
      builder.removeTrustedWitness(data.witnessPublicKey, trustedTime);
    } else {
      const witness: TrustedWitnessDoc = {
        form: ACCESS_CONTROL_FORM,
        type: "trustedwitness",
        witnessPublicKey: data.witnessPublicKey,
        serverUrl: typeof data.serverUrl === "string" ? data.serverUrl : undefined,
      };
      builder.applyTrustedWitness(witness, trustedTime);
    }
    return;
  }

  // Access-control rule (§6.3).
  if ((RULE_TYPES as readonly string[]).includes(data.type as string) && typeof data.ruleId === "string") {
    const ruleType = data.type as RuleType;
    if (deleted) {
      builder.removeRule(data.ruleId, ruleType, trustedTime);
    } else {
      builder.applyRule(parseRuleDoc(data, ruleType), trustedTime);
    }
  }
}
