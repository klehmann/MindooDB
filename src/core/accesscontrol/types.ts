import { CUSTOM_DOC_ID_REGEX } from "../types";
import { getDatabaseIdValidationError } from "../databaseIdValidation";

/**
 * Access-control directory schema (docs/accesscontrol.md §6) plus the
 * evaluation result type (§7).
 *
 * All access-control state lives in the admin-only `directory` database and
 * syncs to every participant. Several documents use **fixed document IDs** so
 * they can be read by direct lookup without an index/view. Every field the
 * SERVER must evaluate for Tier 1 is encrypted with the `$publicinfos` key (so
 * the server can read it without the tenant key); `withfields` (Tier 2) is
 * never readable by the server.
 */

/** The `form` value shared by every access-control directory document (§6). */
export const ACCESS_CONTROL_FORM = "accesscontrol" as const;

// ---------------------------------------------------------------------------
// Closed enum sets (§6.3). Unknown values are validation errors at rule
// creation time — there is no regex or open-ended operator in v1.
// ---------------------------------------------------------------------------

/**
 * Operation types a rule can govern. The `doc_*` mutation types mirror the
 * relevant `StoreEntryType`s. `doc_read` is special: it is NOT a store entry
 * type but a **database-level read/sync gate** (§6.6) — it decides whether a
 * user/group may open and sync a database at all. Because it is the coarse
 * gate in front of every sync operation for a database, it also gates writes
 * (a user who cannot read a database cannot create data in it either); `dbid`
 * is therefore the only scope that matters for a `doc_read` rule, and content
 * (`withfields`) clauses are not allowed on it.
 *
 * `llm_use` is not about databases at all: it decides whether a user/group may
 * use a client's built-in AI assistant with this tenant's data (§6.9). Its
 * rules are tenant-wide (`dbid` must be `"*"`), carry no `withfields`, and are
 * evaluated by {@link evaluateLlmUse}, independent of the master switch. Like
 * the rest of the `llm` block it is client-enforced.
 *
 * `llm_voice` works the same way for the assistant's **voice mode** (talking
 * to a realtime voice model): tenant-wide, no `withfields`, baseline
 * `llm.voice.denyUse`, evaluated by {@link evaluateLlmVoice}. It comes on top
 * of `llm_use`: a user who may not use the assistant may not talk to it either.
 */
export type RuleType =
  | "doc_create"
  | "doc_change"
  | "doc_delete"
  | "doc_undelete"
  | "doc_snapshot"
  | "doc_read"
  | "doc_read_all"
  | "doc_deposit"
  | "llm_use"
  | "llm_voice";

/** All valid {@link RuleType} values, for validation and iteration. */
export const RULE_TYPES: readonly RuleType[] = [
  "doc_create",
  "doc_change",
  "doc_delete",
  "doc_undelete",
  "doc_snapshot",
  "doc_read",
  "doc_read_all",
  "doc_deposit",
  "llm_use",
  "llm_voice",
];

/**
 * `doc_deposit` (§6.10): a database-level right to put sealed documents into a
 * database the principal may not read. Only an explicit allow rule grants it
 * (there is no baseline flag), it never carries `withfields`, and its `dbid`
 * may be exact, `"*"`, or a prefix pattern ending in `*` (e.g. `"mmail_*"`), so
 * one rule can cover a family of per-person databases.
 *
 * {@link AclRuleDoc.maxRecipients} bounds how many recipient wraps a deposited
 * `doc_create` may carry; it defaults to {@link DEFAULT_DEPOSIT_MAX_RECIPIENTS}.
 */
export const DEFAULT_DEPOSIT_MAX_RECIPIENTS = 1;
/** Upper bound accepted for {@link AclRuleDoc.maxRecipients}. */
export const MAX_DEPOSIT_RECIPIENTS = 100;

/**
 * Whether a rule's `dbid` applies to `dbid`. `"*"` matches every database; a
 * pattern ending in `*` (only valid on `doc_deposit` and `doc_read` rules, see
 * {@link validateAclRule}) matches by prefix.
 */
export function ruleMatchesDbid(ruleDbid: string, dbid: string): boolean {
  if (ruleDbid === "*" || ruleDbid === dbid) return true;
  return ruleDbid.length > 1 && ruleDbid.endsWith("*") && dbid.startsWith(ruleDbid.slice(0, -1));
}

/** Comparison operators usable in a {@link WithFieldClause}. Closed set. */
export type Operator =
  | "equals"
  | "notEquals"
  | "contains"
  | "containsAny"
  | "containsAll"
  | "exists"
  | "notExists"
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  | "unchanged"
  | "memberOfFieldGroup";

/** All valid {@link Operator} values. */
export const OPERATORS: readonly Operator[] = [
  "equals",
  "notEquals",
  "contains",
  "containsAny",
  "containsAll",
  "exists",
  "notExists",
  "gt",
  "gte",
  "lt",
  "lte",
  "unchanged",
  "memberOfFieldGroup",
];

/**
 * The token a `memberOfFieldGroup` template must contain exactly once; it is
 * replaced by the field value to build a group name (§6.3).
 */
export const FIELD_GROUP_TEMPLATE_TOKEN = "{value}" as const;

/**
 * Normalize a group name the same way the directory does when it stores and
 * resolves groups (NFKC, then lowercase), so names built by
 * `memberOfFieldGroup` compare equal to `identity.groups`.
 */
export function normalizeAclGroupName(name: string): string {
  return name.normalize("NFKC").toLowerCase();
}

/**
 * Placeholders resolved at evaluation time against the acting user.
 *
 * There is deliberately NO `${now}` / wall-clock placeholder: ACL evaluation
 * must be a pure, deterministic function of the entry plus directory state
 * (§7, §10), and a wall-clock value would make replicas disagree.
 */
export type Placeholder = "${user.username}" | "${user.usernames}" | "${user.groups}";

/** All valid {@link Placeholder} values. */
export const PLACEHOLDERS: readonly Placeholder[] = [
  "${user.username}",
  "${user.usernames}",
  "${user.groups}",
];

/** Returns true if `value` is a recognized {@link Placeholder}. */
export function isPlaceholder(value: unknown): value is Placeholder {
  return typeof value === "string" && (PLACEHOLDERS as readonly string[]).includes(value);
}

/**
 * Reserved pseudo-tokens stored literally in `users_hashes`. They are NOT
 * secret (§6.3):
 * - `$everyone` — all registered users;
 * - `$admin` — the tenant admin only;
 * - `$author` — the original creator of the document being modified
 *   (meaningful only on `doc_change`/`doc_delete`/`doc_undelete`).
 */
export const PSEUDO_TOKEN_EVERYONE = "$everyone" as const;
export const PSEUDO_TOKEN_ADMIN = "$admin" as const;
export const PSEUDO_TOKEN_AUTHOR = "$author" as const;
export const RESERVED_PSEUDO_TOKENS: readonly string[] = [
  PSEUDO_TOKEN_EVERYONE,
  PSEUDO_TOKEN_ADMIN,
  PSEUDO_TOKEN_AUTHOR,
];

// ---------------------------------------------------------------------------
// Document interfaces (§6)
// ---------------------------------------------------------------------------

/** Which document state a {@link WithFieldClause} is evaluated against (§6.3). */
export type WithFieldWhen = "before" | "after";

/**
 * A single content condition inside a Tier 2 rule (§6.3). The presence of any
 * `withfields` clause on a rule makes the rule Tier 2 (client-only), because it
 * depends on encrypted document content the server cannot read.
 */
export interface WithFieldClause {
  /** Dot-path inside the document, e.g. `myeditors` or `meta.owner`. */
  key: string;
  op: Operator;
  /**
   * Literal value or a {@link Placeholder} resolved against the acting user.
   * Not used by `exists`, `notExists` and `unchanged`. For `memberOfFieldGroup`
   * it is a group-name template containing `{value}` exactly once.
   */
  value?: string | number | boolean | string[] | Placeholder;
  /**
   * Which document state to evaluate against. Op-appropriate defaults when
   * omitted: `doc_create` => "after" (no before state exists); all other ops
   * => "before" (authorization must look at the existing document, otherwise a
   * user could self-authorize within the same change).
   * Not allowed on `unchanged`, which always compares both states.
   */
  when?: WithFieldWhen;
}

/**
 * The default tenant policy, or a per-database policy (same shape), §6.1/§6.2.
 *
 * The mere existence of `acl_defaultpolicy` is what activates access control;
 * a brand-new tenant has no such document and therefore runs with no checks.
 * Once the document exists, omitted fields take the stated defaults — see
 * {@link DEFAULT_POLICY_DEFAULTS} and {@link effectivePolicy}.
 */
export interface DefaultAccessPolicyDoc {
  form: typeof ACCESS_CONTROL_FORM;
  type: "defaultpolicy";
  /**
   * Master off switch (§7 step 0). When true, ALL checks and rules (including
   * standalone deny rules) are bypassed. Defaults to false when the document
   * exists.
   */
  disableAllAccessChecksAndPolicies?: boolean;
  denyDocCreate?: boolean; // default false
  denyDocChange?: boolean; // default false
  denyDocDelete?: boolean; // default false
  denyDocUndelete?: boolean; // default false
  denyDocSnapshot?: boolean; // default true (admin-only by default)
  /**
   * Database read/sync gate (§6.6). When true, members may NOT open or sync the
   * governed database(s) unless an explicit `doc_read` allow rule grants them
   * access; when false (the default), reading is open and key possession is the
   * only thing that decides what a user can actually decrypt.
   *
   * This is the coarse per-database gate that sits in front of EVERY sync
   * operation: a user denied read access can neither pull nor push (so they
   * cannot create data in the database either — read is required to create).
   * Like the other `deny<Op>` flags it layers per-db over the tenant default in
   * {@link effectivePolicy}. The tenant admin is always exempt and the
   * `"directory"` database is never gated (it must always sync so the policy
   * itself can be read). Defaults to false.
   */
  denyDocRead?: boolean; // default false (reading open unless explicitly denied)
  /**
   * Which documents of the database a member may read (§6.12). `"all"`
   * (default): every document. `"own"`: only documents whose `doc_create` was
   * signed by one of the member's own signing keys (same grant, any device);
   * the sync server leaves out everything else on every read path and refuses
   * writes into other people's documents. The tenant admin and members matched
   * by a `doc_read_all` allow rule still read everything. Layers per-db over
   * the tenant default in {@link effectivePolicy}; usually set per-db only.
   * Server-enforced (Tier 1, metadata only).
   */
  docReadScope?: "all" | "own";
  /**
   * Optional default `decryptionKeyId` for a `doc_create` that does not specify
   * one in the governed scope (tenant default, or a single database when set on
   * a per-db policy). This is NOT a security control: the sync server never
   * selects keys, so this is a client-side create-time convenience that fills in
   * the key when the caller omits it (replacing the hardcoded `"default"`
   * fallback). Which keys a user may create or read under is governed by **key
   * possession** (the key distribution model, docs/accesscontrol.md §13), not by
   * a policy gate. Like every policy field it layers per-db over the tenant
   * default in {@link effectivePolicy}.
   */
  defaultCreateKeyId?: string;
  /**
   * Governs whether tenant members may open/sync arbitrary database ids.
   *
   * This is a **tenant-level** control and is only read from the tenant default
   * policy (`acl_defaultpolicy`); it is intentionally NOT layered through a
   * per-db `acl_dbpolicy_*` document. Defaults to `"open"` when omitted.
   *
   * - `"open"` (default): any syntactically valid database id may be opened and
   *   synced — today's behavior, convenient for quick experimentation.
   * - `"directory-restricted"`: only the `"directory"` database (always
   *   implicitly allowed) and the ids listed in {@link allowedDbIds} may be
   *   opened or synced. The tenant admin is exempt and may use any id.
   */
  databaseCreationPolicy?: "open" | "directory-restricted";
  /**
   * The set of database ids that may be opened/synced when
   * {@link databaseCreationPolicy} is `"directory-restricted"`. `"directory"` is
   * always implicitly allowed and need not be listed; every other id (including
   * `"main"`) must be listed explicitly. Ignored when the policy is `"open"`.
   * Tenant-level only (not layered per-db).
   */
  allowedDbIds?: string[];
  /**
   * Storage-format floor: a trusted-time cutoff (ms since epoch) at and after
   * which a store entry MUST carry the v2 metadata-binding author signature
   * (`metadataSignature`, `entryVersion >= 2`). Entries whose trusted time is
   * strictly BEFORE this cutoff may still verify via the legacy ciphertext-only
   * signature, so genuine older history (and old tenants migrating in) keeps
   * loading.
   *
   * This is a **tenant-level** control read only from the tenant default policy
   * (`acl_defaultpolicy`); it is NOT layered per-db. Absent = no requirement
   * (fully backward compatible — the legacy fallback always applies).
   *
   * Security model (zero-trust server): the authoritative enforcement is the
   * sync server's push gate, which compares the cutoff against ITS OWN clock at
   * ingest (`receivedAt = now`). After the cutoff, no new v1 entry can be
   * accepted, so a forged v1 entry cannot bypass the floor by backdating its
   * self-asserted `createdAt`. Honest clients additionally re-check on read
   * using each entry's {@link entryTrustedTime} as defense in depth. Because the
   * cutoff lives in the admin-signed policy document, a hostile relay cannot
   * move it. New tenants are created with this set to their creation time so the
   * whole tenant is v2-only from entry #1.
   */
  requireMetadataSignatureSince?: number;
  /**
   * **Tenant-level only.** Trusted (witness) time from which a new User-Key
   * generation must carry a valid signature to count (docs/userkeys.md §9.3):
   * by the person's device self-grant key or by the previous generation's
   * signing key. Generations introduced before stay valid unsigned. Unset
   * means unsigned generations always count (the behaviour before signed
   * generations existed). New tenants are created with this set.
   */
  requireUserKeyGenerationSignatureSince?: number;
  /**
   * Which language-model endpoints clients may send tenant data to (an AI
   * assistant built into the client, such as Haven's). **Tenant-level only**:
   * read from the tenant default policy (`acl_defaultpolicy`), never layered
   * per-db. Client-enforced; the sync server does not interpret it.
   *
   * Absent = no restriction. `{}` (or an object without `allowedEndpoints`)
   * also restricts nothing, which is how an admin lifts a restriction again:
   * the whole object is replaced on write. See {@link LlmEndpointPolicy}.
   */
llm?: LlmEndpointPolicy;
  /**
   * The tenant's media gateway for calls: where clients get access to the
   * media server, and which media server that is. **Tenant-level only**, like
   * `llm`. Clients read it; the sync server does not interpret it.
   *
   * Absent or `{}` = the tenant names no gateway (clients may fall back to one
   * of their own, or offer no calls). The whole object is replaced on write.
   * See {@link MediaGatewayPolicy}.
   */
  media?: MediaGatewayPolicy;
  /**
   * The tenant's event gateway (Mindoo Events): the service that publishes
   * event websites, takes registrations and sends participant mail. **Tenant-
   * level only**, like `media`. Clients read it; the sync server does not
   * interpret it.
   *
   * Absent or `{}` = the tenant names no event gateway. The whole object is
   * replaced on write. See {@link EventGatewayPolicy}.
   */
  events?: EventGatewayPolicy;
  /**
   * More personal-database prefixes (§6.11), in addition to the built-in ones
   * (`mmail_`). Tenant default policy only. Adding a prefix only ever makes
   * databases more private: the built-in rule applies to every database id
   * `<prefix><grantDocId>`. Like `llm` it holds while the master switch is on.
   */
  personalDatabasePrefixes?: string[];
  /**
   * Internal mail between tenant members (§6.11, "Internal mail"): who may
   * deposit MindooMail messages (`memo_…`, sealed to the owner) into another
   * person's `mmail_<grantDocId>`. `"members"` (default): every member with a
   * grant. `"rules"`: only members matched by a `doc_deposit` allow rule for
   * the mailbox (e.g. `dbid: "mmail_*"`, a group). `"off"`: nobody (only
   * grants with `depositPrefixes`, such as the mail gateway). A `doc_deposit`
   * deny rule always wins, so one member's right can be taken away. Tenant
   * default policy only; holds while the master switch is on.
   */
  internalMail?: "off" | "members" | "rules";
  /**
   * Limits for internal mail deposits, enforced by the sync server per sender
   * and mailbox: `maxBytesPerMail` (document plus attachments, default
   * 25 MiB) and `maxMailsPerHour` (default 200). Tenant default policy only.
   */
  internalMailLimits?: InternalMailLimits;
  /**
   * Free/busy (§6.11, "Free/busy"): who may read another person's
   * `mbusy_<grantDocId>`, the database in which that person's client
   * publishes only the busy times of their calendar. `"members"` (default):
   * every member with a grant. `"rules"`: only members matched by a
   * `doc_read` allow rule for the database (e.g. `dbid: "mbusy_*"`, a group).
   * `"off"`: nobody but the owner (and the tenant admin). A `doc_read` deny
   * rule always wins. Readers never write; only the owner's devices create,
   * change, delete and purge. Tenant default policy only; holds while the
   * master switch is on.
   */
  freeBusy?: "off" | "members" | "rules";
  /**
   * Delegation of personal databases (§6.11, "Delegation"): whether a member
   * may let colleagues (or a service identity) sync their mailbox
   * (`mmail_`), calendar (`mcal_`) and contacts (`mcon_`), and send on their
   * behalf through `mmailout_`, by listing them in their `pbox_` record in
   * `userdirectory`. `"members"` (default): every member may delegate to
   * every member. `"rules"`: only to members matched by a `doc_read` allow
   * rule for the database (e.g. `dbid: "mmail_*"`, a group). `"off"`: no
   * delegation; the records are ignored. Tenant default policy only.
   */
  mailDelegation?: "off" | "members" | "rules";
  /**
   * Guest tickets (§6.14): whether members may let people outside the tenant
   * deposit into their mailbox (`mmail_`, or a team mailbox `tmail_` they are
   * a member of) or read one document of theirs, by writing a `ptkt_` ticket
   * in `userdirectory`. `"off"` (default): tickets count for nothing.
   * `"members"`: every member may issue tickets for their own databases.
   * `"rules"`: only owners matched by an allow rule for the ticket's target
   * database, `doc_deposit` for deposit tickets and `doc_read` for read
   * tickets (e.g. `{ type: "doc_deposit", dbid: "mmail_*", groups: ["staff"] }`;
   * needs access control switched on). Tenant default policy only; enforced by
   * the sync server, holds while the master switch is on.
   */
  guestTickets?: "off" | "members" | "rules";
  /**
   * Limits for guest tickets, enforced by the sync server: `maxLifetimeMs`
   * (from the ticket's creation to `expiresAt`, default 90 days) and
   * `maxBytes` (a deposit ticket's bytes in all, default 25 MiB; also the
   * default of a ticket that sets none). Tenant default policy only.
   */
  guestTicketLimits?: GuestTicketLimits;
  /**
   * Guests in calls (docs/accesscontrol.md §6.15): whether a member who can
   * read a database may issue knock tickets for its calls and let guests in
   * (`pgst_` admissions). `"members"` (default): every such member.
   * `"off"`: knock tickets and admissions count for nothing. Independent of
   * {@link guestTickets}. Tenant default policy only; enforced by the sync
   * server and the media gateway.
   */
  guestMeetings?: "off" | "members";
  /**
   * External people in single chats (docs/accesscontrol.md §6.16): whether a
   * member who can read a database may invite them with a chat invitation (a
   * knock ticket with `purpose: "chat"`, PIN required) and let them in for up
   * to 90 days, extendable. `"off"` (default): such tickets and the admissions
   * from them count for nothing. Needs {@link guestMeetings} not `"off"`.
   * Tenant default policy only; enforced by the sync server.
   */
  guestChats?: "off" | "members";
  /**
   * How many weeks ahead clients publish free/busy times (default 12, clamped
   * to 1..52, see {@link effectiveFreeBusyWeeksAhead}). Not enforced by the
   * server; clients read it from the policy.
   */
  freeBusyWeeksAhead?: number;
  /**
   * Calendar sharing (§6.11, "Calendar sharing"): the highest level a member
   * may share their calendar with colleagues, published by the member's client
   * into their own `mbusy_<grantDocId>` (encrypted for the colleagues it is
   * shared with). `"busy"`: free/busy only; `"business"`: also business
   * appointments (title, time, place); `"all"` (default): also private ones.
   * Not enforced by the server, which cannot read the documents; clients read
   * it from the policy. Tenant default policy only.
   */
  calendarShareMax?: CalendarShareLevel;
  /**
   * The level a member's calendar is shared with all colleagues until the
   * member chooses one (default `"busy"`). `"none"` shares nothing, not even
   * free/busy. Capped by {@link calendarShareMax}. Not enforced by the server.
   */
  calendarShareDefault?: CalendarShareLevel | "none";
}

/** A calendar sharing level (see {@link DefaultAccessPolicyDoc.calendarShareMax}). */
export type CalendarShareLevel = "busy" | "business" | "all";

const CALENDAR_SHARE_LEVELS = ["busy", "business", "all"] as const;

/** {@link DefaultAccessPolicyDoc.calendarShareMax} with its default `"all"`. */
export function effectiveCalendarShareMax(policy: Pick<DefaultAccessPolicyDoc, "calendarShareMax"> | null | undefined): CalendarShareLevel {
  const value = policy?.calendarShareMax;
  return value && (CALENDAR_SHARE_LEVELS as readonly string[]).includes(value) ? value : "all";
}

/** {@link DefaultAccessPolicyDoc.calendarShareDefault} with its default `"busy"`, capped by `calendarShareMax`. */
export function effectiveCalendarShareDefault(
  policy: Pick<DefaultAccessPolicyDoc, "calendarShareMax" | "calendarShareDefault"> | null | undefined,
): CalendarShareLevel | "none" {
  const value = policy?.calendarShareDefault;
  const wanted = value === "none" || (value && (CALENDAR_SHARE_LEVELS as readonly string[]).includes(value)) ? value : "busy";
  if (wanted === "none") return "none";
  const max = effectiveCalendarShareMax(policy);
  return CALENDAR_SHARE_LEVELS.indexOf(wanted) > CALENDAR_SHARE_LEVELS.indexOf(max) ? max : wanted;
}

/** Default of {@link DefaultAccessPolicyDoc.freeBusyWeeksAhead}. */
export const DEFAULT_FREE_BUSY_WEEKS_AHEAD = 12;

/** {@link DefaultAccessPolicyDoc.freeBusyWeeksAhead} with its default, clamped to 1..52. */
export function effectiveFreeBusyWeeksAhead(policy: Pick<DefaultAccessPolicyDoc, "freeBusyWeeksAhead"> | null | undefined): number {
  const value = policy?.freeBusyWeeksAhead;
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_FREE_BUSY_WEEKS_AHEAD;
  return Math.min(52, Math.max(1, Math.round(value)));
}

/** {@link DefaultAccessPolicyDoc.guestTicketLimits}. */
export interface GuestTicketLimits {
  maxLifetimeMs?: number;
  maxBytes?: number;
}

/** {@link DefaultAccessPolicyDoc.internalMailLimits}. */
export interface InternalMailLimits {
  maxBytesPerMail?: number;
  maxMailsPerHour?: number;
}

/** Defaults for {@link DefaultAccessPolicyDoc.internalMailLimits}. */
export const DEFAULT_INTERNAL_MAIL_LIMITS: Required<InternalMailLimits> = {
  maxBytesPerMail: 25 * 1024 * 1024,
  maxMailsPerHour: 200,
};

/**
 * The `llm` block of the tenant default policy.
 *
 * Patterns follow the hosted-app network allowlist: a whole URL with `*` as
 * the only wildcard, matched case-insensitively against the endpoint's base
 * URL (e.g. `https://api.openai.com/v1`, no trailing slash).
 */
export interface LlmEndpointPolicy {
  /**
   * Endpoint patterns clients may use. An empty array allows none (switches
   * the assistant off for members of this tenant); absent allows any.
   */
  allowedEndpoints?: string[];
  /** Endpoint clients should suggest (base URL, `http(s)`, no credentials or query). */
  defaultEndpoint?: string;
  /**
   * Baseline for `llm_use` rules: when true, members may not use an AI
   * assistant with this tenant's data unless an `llm_use` allow rule matches
   * them. Absent/false = allowed unless a deny rule matches. The tenant admin
   * is exempt.
   */
  denyUse?: boolean;
  /** The assistant's voice mode (realtime voice models), see {@link LlmVoicePolicy}. */
  voice?: LlmVoicePolicy;
  /**
   * Whether clients collect an AI agent's changes to this tenant's data in a
   * draft for the user to review before they become live (drafts, see
   * docs/drafts.md). Absent/true = collect; false = agents write live like the
   * user. Client-enforced.
   */
  agentDrafts?: boolean;
}

/**
 * The `voice` part of the `llm` block: where and how members may talk to a
 * realtime voice model with this tenant's data (§6.9). Everything is
 * client-enforced, like the rest of the block. Absent fields restrict nothing.
 */
export interface LlmVoicePolicy {
  /**
   * Voice providers clients may use, by kind (lowercase letters, digits and
   * `-`, e.g. `"openai-live"`, `"gemini-live"`, `"gemini-duplex"`, `"local"`).
   * An empty array switches the voice mode off; absent allows any.
   */
  allowedProviders?: string[];
  /**
   * Endpoint patterns for voice models, same syntax as `allowedEndpoints`.
   * Absent means `llm.allowedEndpoints` applies to voice endpoints too.
   */
  allowedEndpoints?: string[];
  /**
   * Where speech may be processed: region tokens such as `"eu"` or `"us"`
   * (lowercase letters, 2–12 characters). A client sends speech only to an
   * endpoint it can attribute to one of these regions (e.g. OpenAI's EU
   * data-residency host); `"local"` is a region of its own (this device or
   * the local network). Absent allows any.
   */
  allowedRegions?: string[];
  /** Only local speech processing (local recognition and synthesis); no cloud voice model. */
  localOnly?: boolean;
  /**
   * Baseline for `llm_voice` rules: when true, members may not use the voice
   * mode with this tenant's data unless an `llm_voice` allow rule matches
   * them. The tenant admin is exempt.
   */
  denyUse?: boolean;
}

/**
 * The `media` block of the tenant default policy: the media gateway members'
 * clients use for calls.
 *
 * The gateway is itself a member of the tenant (it joined with `$publicinfos`
 * only) and hands out short-lived access tokens for the media server to
 * members who may read the chat a call belongs to. Naming it here, in an
 * admin-signed directory document, is what tells clients which service to ask
 * and which media server they will then connect to, so a client can let an
 * app reach exactly those two and nothing else.
 */
export interface MediaGatewayPolicy {
  /**
   * Origin of the media gateway, e.g. `https://calls.example.com`: `https`
   * (or `http` on a loopback host), no path, credentials, query or fragment.
   */
  gatewayUrl?: string;
  /**
   * Origins of the media server(s) the gateway's tokens are for, e.g.
   * `wss://media.example.com`: `wss`/`https` (or `ws`/`http` on a loopback
   * host), no path, credentials, query or fragment.
   */
  mediaUrls?: string[];
}

/**
 * The `events` block of the tenant default policy: the event gateway an
 * events app works with.
 *
 * The gateway is itself a member of the tenant (it joined with `$publicinfos`
 * only) and receives the keys of the website and operations databases through
 * key distribution. Naming it here, in an admin-signed directory document,
 * tells an app which gateway the tenant uses, so it can link to the published
 * pages and let the app reach exactly that origin.
 */
export interface EventGatewayPolicy {
  /**
   * Origin of the event gateway, e.g. `https://events.example.com`: `https`
   * (or `http` on a loopback host), no path, credentials, query or fragment.
   */
  gatewayUrl?: string;
  /**
   * Address of the tenant's Mindoo Events website as apps should link to it,
   * e.g. `https://events.example.com` behind a reverse proxy, or the fixed
   * `e-<tenantId>.<gateway base host>` name of a shared gateway. Same origin
   * rules as `gatewayUrl`. Absent: apps compute the fixed name themselves.
   */
  eventsUrl?: string;
  /**
   * Address of the tenant's Mindoo Booking website as apps should link to it
   * (`b-<tenantId>.…`, or an own domain). Same origin rules as `gatewayUrl`.
   */
  bookingUrl?: string;
}

/** The members of {@link EventGatewayPolicy}, each an origin. */
export const EVENT_GATEWAY_POLICY_FIELDS = ["gatewayUrl", "eventsUrl", "bookingUrl"] as const;

/**
 * The effective baseline defaults when a policy document exists but omits a
 * field (§6.1). Snapshot and purge default to denied (admin-only).
 */
export const DEFAULT_POLICY_DEFAULTS: Required<
  Omit<
    DefaultAccessPolicyDoc,
    | "form"
    | "type"
    | "disableAllAccessChecksAndPolicies"
    | "defaultCreateKeyId"
    | "docReadScope"
    | "databaseCreationPolicy"
    | "allowedDbIds"
    | "requireMetadataSignatureSince"
    | "requireUserKeyGenerationSignatureSince"
    | "llm"
    | "media"
    | "events"
    | "personalDatabasePrefixes"
    | "internalMail"
    | "internalMailLimits"
    | "freeBusy"
    | "mailDelegation"
    | "guestTickets"
    | "guestTicketLimits"
    | "guestMeetings"
    | "guestChats"
    | "freeBusyWeeksAhead"
    | "calendarShareMax"
    | "calendarShareDefault"
  >
> = {
  denyDocCreate: false,
  denyDocChange: false,
  denyDocDelete: false,
  denyDocUndelete: false,
  denyDocSnapshot: true,
  denyDocRead: false,
};

/**
 * Map a database-scoped {@link RuleType} to the policy `deny<Op>` field that
 * gates it. `llm_use` and `llm_voice` are not listed: their baselines are
 * `llm.denyUse` and `llm.voice.denyUse` (§6.9).
 * Neither is `doc_deposit`: it has no baseline flag and is always denied
 * unless an allow rule grants it (§6.10).
 */
export const RULE_TYPE_TO_DENY_FIELD: Record<
  Exclude<RuleType, "llm_use" | "llm_voice" | "doc_read_all" | "doc_deposit">,
  keyof typeof DEFAULT_POLICY_DEFAULTS
> = {
  doc_create: "denyDocCreate",
  doc_change: "denyDocChange",
  doc_delete: "denyDocDelete",
  doc_undelete: "denyDocUndelete",
  doc_snapshot: "denyDocSnapshot",
  doc_read: "denyDocRead",
};

/** A single access-control rule (§6.3). */
export interface AclRuleDoc {
  form: typeof ACCESS_CONTROL_FORM;
  type: RuleType;
  /** Stable id, surfaced in {@link AccessDecision.matchedRuleId}. */
  ruleId: string;
  description?: string;
  /** Target database, or `"*"` for all databases in the tenant. */
  dbid: string | "*";
  /** Presence makes the rule Tier 2 (client-only). */
  withfields?: WithFieldClause[];
  /** User + group hashes, plus reserved pseudo-tokens. */
  users_hashes: string[];
  /**
   * Targeted usernames/groups (JSON {@link RuleTargets}) encrypted with the
   * tenant default key, base64-encoded — a display aid for admin UIs so they can
   * show who a rule targets without reversing the salted hashes. Encrypted with
   * the tenant default key (not `$publicinfos`), so it stays opaque to the sync
   * server while remaining readable by tenant clients. Empty when the rule was
   * authored from raw hashes / pseudo-tokens only (nothing cleartext to show).
   */
  users_encrypted: string;
  action: "allow" | "deny";
  /**
   * `doc_deposit` only: the largest number of recipient wraps a deposited
   * `doc_create` may carry (1..{@link MAX_DEPOSIT_RECIPIENTS}). Absent means
   * {@link DEFAULT_DEPOSIT_MAX_RECIPIENTS}. Ignored on every other rule type.
   */
  maxRecipients?: number;
  /**
   * `doc_deposit` only: the document ids a depositor may create must start with
   * one of these prefixes (e.g. `["proposal_"]`). Absent or empty: any id.
   */
  docIdPrefixes?: string[];
}

/**
 * Decrypted targets of a rule, for admin-UI display only (never serialized to
 * the directory). Populated by {@link AclRuleDoc.users_encrypted} on the
 * listing APIs.
 */
export interface RuleTargets {
  usernames: string[];
  groups: string[];
}

/** A trusted timestamping witness (sync server), §6.4. */
export interface TrustedWitnessDoc {
  form: typeof ACCESS_CONTROL_FORM;
  type: "trustedwitness";
  /** Ed25519 public key, PEM. */
  witnessPublicKey: string;
  serverUrl?: string;
}

/** Tier an {@link AccessDecision} was reached at. */
export type AccessTier = "tier1" | "tier2";

/** Result of an access-control evaluation (§7). */
export interface AccessDecision {
  allowed: boolean;
  /** Human-readable explanation, for audit logs and the Haven UI. */
  reason: string;
  /** Set to the `ruleId` of the rule that decided, when a rule decided. */
  matchedRuleId?: string;
  tier: AccessTier;
}

// ---------------------------------------------------------------------------
// Fixed/pattern document IDs (§6)
// ---------------------------------------------------------------------------

/** Singleton id of the tenant default policy document. */
export const ACL_DEFAULT_POLICY_DOC_ID = "acl_defaultpolicy";

const ACL_DB_POLICY_PREFIX = "acl_dbpolicy_";
const ACL_TRUSTED_WITNESS_PREFIX = "acl_trustedwitness_";
const ACL_RULE_PREFIX = "acl_rule_";

/**
 * Encode an arbitrary string into a component made only of `[a-z0-9_]`, so it
 * can be embedded in a fixed document ID that satisfies
 * {@link CUSTOM_DOC_ID_REGEX} (§6).
 *
 * The encoding is injective and reversible: lowercase ASCII letters and digits
 * pass through unchanged; every other byte (including uppercase letters and a
 * literal `_`) is escaped as `_` followed by two lowercase hex digits. Uppercase
 * has to be escaped rather than lowercased because document IDs are
 * case-insensitive, so folding `A` to `a` would let two distinct components
 * (say the database IDs `Sales` and `sales`) collide on one ACL document.
 * Because every literal underscore is escaped, decoding is unambiguous.
 * Examples:
 * - `directory` -> `directory`
 * - `test-db`   -> `test_2ddb`
 * - `a_b`       -> `a_5fb`
 * - `Sales`     -> `_53ales`
 */
export function encodeAclIdComponent(raw: string): string {
  let out = "";
  const bytes = new TextEncoder().encode(raw);
  for (const byte of bytes) {
    const isLowerLetter = byte >= 0x61 && byte <= 0x7a;
    const isDigit = byte >= 0x30 && byte <= 0x39;
    if (isLowerLetter || isDigit) {
      out += String.fromCharCode(byte);
    } else {
      out += "_" + byte.toString(16).padStart(2, "0");
    }
  }
  return out;
}

/** Inverse of {@link encodeAclIdComponent}. */
export function decodeAclIdComponent(encoded: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < encoded.length; i++) {
    const ch = encoded[i];
    if (ch === "_") {
      const hex = encoded.slice(i + 1, i + 3);
      bytes.push(parseInt(hex, 16));
      i += 2;
    } else {
      bytes.push(ch.charCodeAt(0));
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/** Document id for a per-database policy (§6.2). */
export function aclDbPolicyDocId(dbid: string): string {
  return assertValidDocId(ACL_DB_POLICY_PREFIX + encodeAclIdComponent(dbid));
}

/** Document id for a trusted-witness entry, keyed by witness fingerprint (§6.4). */
export function aclTrustedWitnessDocId(fingerprint: string): string {
  return assertValidDocId(ACL_TRUSTED_WITNESS_PREFIX + encodeAclIdComponent(fingerprint));
}

/** Document id for a single rule, keyed by its stable `ruleId` (§6.3). */
export function aclRuleDocId(ruleId: string): string {
  return assertValidDocId(ACL_RULE_PREFIX + encodeAclIdComponent(ruleId));
}

function assertValidDocId(id: string): string {
  if (!CUSTOM_DOC_ID_REGEX.test(id)) {
    throw new Error(
      `Internal error: computed ACL document id "${id}" does not satisfy CUSTOM_DOC_ID_REGEX`
    );
  }
  return id;
}

// ---------------------------------------------------------------------------
// Validation (§6.3: closed operator/placeholder set; doc_create can't use before)
// ---------------------------------------------------------------------------

/**
 * Validate a {@link WithFieldClause} against the closed operator/placeholder
 * set and the op-specific `when` constraints. Throws a descriptive error on
 * the first violation. `ruleType` is needed to reject `when: "before"` on
 * `doc_create` (no before state exists).
 */
export function validateWithFieldClause(clause: WithFieldClause, ruleType: RuleType): void {
  if (typeof clause.key !== "string" || clause.key.length === 0) {
    throw new Error("withfields clause requires a non-empty string `key`");
  }
  if (!(OPERATORS as readonly string[]).includes(clause.op)) {
    throw new Error(`withfields clause has unknown operator "${clause.op}"`);
  }
  if (typeof clause.value === "string" && clause.value.startsWith("${") && !isPlaceholder(clause.value)) {
    throw new Error(`withfields clause uses unknown placeholder "${clause.value}"`);
  }
  if (clause.when !== undefined && clause.when !== "before" && clause.when !== "after") {
    throw new Error(`withfields clause has invalid \`when\` "${clause.when}"`);
  }
  if (ruleType === "doc_create" && clause.when === "before") {
    throw new Error('doc_create rules cannot use `when: "before"` (no before state exists)');
  }
  if (clause.op === "unchanged" && clause.when !== undefined) {
    throw new Error(
      'withfields operator "unchanged" compares the before and after states and does not accept `when`',
    );
  }
  if (clause.op === "memberOfFieldGroup") {
    const template = clause.value;
    if (typeof template !== "string" || isPlaceholder(template)) {
      throw new Error(
        'withfields operator "memberOfFieldGroup" requires a group-name template string as `value`, e.g. "roomapprovers-{value}"',
      );
    }
    if (template.split(FIELD_GROUP_TEMPLATE_TOKEN).length !== 2) {
      throw new Error(
        `withfields operator "memberOfFieldGroup" requires \`value\` to contain "${FIELD_GROUP_TEMPLATE_TOKEN}" exactly once (got "${template}")`,
      );
    }
  }
}

/**
 * Validate an {@link AclRuleDoc} (minus the assigned `form`/`ruleId`, which the
 * directory sets). Enforces the closed type/operator/placeholder sets and the
 * `withfields` constraints (§6.3). Throws on the first violation.
 */
/**
 * Document-id prefixes for deposits (§6.10): an array of non-empty strings
 * made of the characters document ids use. Throws on violation.
 */
export function validateDocIdPrefixes(prefixes: unknown, what: string): void {
  if (prefixes === undefined) return;
  if (!Array.isArray(prefixes)) throw new Error(`${what} must be an array of strings`);
  for (const prefix of prefixes) {
    if (typeof prefix !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(prefix)) {
      throw new Error(`${what}: "${String(prefix)}" is not a valid document-id prefix`);
    }
  }
}

/** Whether `docId` passes a deposit's `docIdPrefixes` (absent or empty: any id). */
export function docIdMatchesPrefixes(docId: string, prefixes: readonly string[] | undefined): boolean {
  return !prefixes || prefixes.length === 0 || prefixes.some((prefix) => docId.startsWith(prefix));
}

export function validateAclRule(rule: {
  type: RuleType;
  dbid: string;
  action: "allow" | "deny";
  users_hashes: string[];
  withfields?: WithFieldClause[];
  maxRecipients?: number;
  docIdPrefixes?: string[];
}): void {
  if (!(RULE_TYPES as readonly string[]).includes(rule.type)) {
    throw new Error(`rule has unknown type "${rule.type}"`);
  }
  if (rule.action !== "allow" && rule.action !== "deny") {
    throw new Error(`rule has invalid action "${rule.action}" (expected "allow" or "deny")`);
  }
  if (typeof rule.dbid !== "string" || rule.dbid.length === 0) {
    throw new Error("rule requires a non-empty `dbid` (or \"*\")");
  }
  if (!Array.isArray(rule.users_hashes) || rule.users_hashes.length === 0) {
    throw new Error("rule requires a non-empty `users_hashes` array");
  }
  // `doc_read` is a database-level gate (§6.6); it has no document content to
  // match, so content clauses are meaningless and would make the rule Tier 2
  // (client-only) when the server must be able to enforce the read gate.
  if (rule.type === "doc_read" && (rule.withfields?.length ?? 0) > 0) {
    throw new Error("doc_read rules are database-level and cannot use `withfields`");
  }
  // `doc_read_all` names who reads every document of a `docReadScope: "own"`
  // database (§6.12): database-level as well, so the server can enforce it.
  if (rule.type === "doc_read_all" && (rule.withfields?.length ?? 0) > 0) {
    throw new Error("doc_read_all rules are database-level and cannot use `withfields`");
  }
  // `doc_deposit` is a database-level right like `doc_read` (§6.10). These two
  // are the only types whose dbid may be a prefix pattern ("mmail_*",
  // "mbusy_*" for free/busy readers).
  if (rule.type === "doc_deposit") {
    if ((rule.withfields?.length ?? 0) > 0) {
      throw new Error("doc_deposit rules are database-level and cannot use `withfields`");
    }
    if (rule.maxRecipients !== undefined) {
      if (
        !Number.isInteger(rule.maxRecipients) ||
        rule.maxRecipients < 1 ||
        rule.maxRecipients > MAX_DEPOSIT_RECIPIENTS
      ) {
        throw new Error(`doc_deposit maxRecipients must be an integer from 1 to ${MAX_DEPOSIT_RECIPIENTS}`);
      }
    }
    validateDocIdPrefixes(rule.docIdPrefixes, "doc_deposit docIdPrefixes");
  } else {
    if (rule.type !== "doc_read" && rule.dbid !== "*" && rule.dbid.endsWith("*")) {
      throw new Error('only doc_deposit and doc_read rules may use a dbid prefix pattern ending in "*"');
    }
    if (rule.maxRecipients !== undefined) {
      throw new Error("maxRecipients is only valid on doc_deposit rules");
    }
    if (rule.docIdPrefixes !== undefined) {
      throw new Error("docIdPrefixes is only valid on doc_deposit rules");
    }
  }
  // `llm_use` is a tenant-wide decision about the assistant (§6.9), not about
  // a database or its documents.
  if (rule.type === "llm_use" || rule.type === "llm_voice") {
    if (rule.dbid !== "*") {
      throw new Error(`${rule.type} rules are tenant-wide and require dbid "*"`);
    }
    if ((rule.withfields?.length ?? 0) > 0) {
      throw new Error(`${rule.type} rules cannot use \`withfields\``);
    }
  }
  for (const clause of rule.withfields ?? []) {
    validateWithFieldClause(clause, rule.type);
  }
}

/**
 * Validate a {@link DefaultAccessPolicyDoc} (tenant default or per-db) before
 * it is written. Throws on violation.
 */
export function validateAccessPolicy(
  policy: Partial<Omit<DefaultAccessPolicyDoc, "form" | "type">>
): void {
  if (
    policy.internalMail !== undefined &&
    policy.internalMail !== "off" &&
    policy.internalMail !== "members" &&
    policy.internalMail !== "rules"
  ) {
    throw new Error(`internalMail "${String(policy.internalMail)}" must be "off", "members" or "rules"`);
  }
  if (
    policy.freeBusy !== undefined &&
    policy.freeBusy !== "off" &&
    policy.freeBusy !== "members" &&
    policy.freeBusy !== "rules"
  ) {
    throw new Error(`freeBusy "${String(policy.freeBusy)}" must be "off", "members" or "rules"`);
  }
  if (
    policy.mailDelegation !== undefined &&
    policy.mailDelegation !== "off" &&
    policy.mailDelegation !== "members" &&
    policy.mailDelegation !== "rules"
  ) {
    throw new Error(`mailDelegation "${String(policy.mailDelegation)}" must be "off", "members" or "rules"`);
  }
  if (
    policy.guestTickets !== undefined &&
    policy.guestTickets !== "off" &&
    policy.guestTickets !== "members" &&
    policy.guestTickets !== "rules"
  ) {
    throw new Error(`guestTickets "${String(policy.guestTickets)}" must be "off", "members" or "rules"`);
  }
  if (policy.guestMeetings !== undefined && policy.guestMeetings !== "off" && policy.guestMeetings !== "members") {
    throw new Error(`guestMeetings "${String(policy.guestMeetings)}" must be "off" or "members"`);
  }
  if (policy.guestChats !== undefined && policy.guestChats !== "off" && policy.guestChats !== "members") {
    throw new Error(`guestChats "${String(policy.guestChats)}" must be "off" or "members"`);
  }
  if (policy.guestTicketLimits !== undefined) {
    for (const [key, value] of Object.entries(policy.guestTicketLimits)) {
      if (!["maxLifetimeMs", "maxBytes"].includes(key)) {
        throw new Error(`guestTicketLimits.${key} is unknown`);
      }
      if (value !== undefined && (!Number.isInteger(value) || (value as number) < 1)) {
        throw new Error(`guestTicketLimits.${key} must be a positive integer`);
      }
    }
  }
  if (
    policy.freeBusyWeeksAhead !== undefined &&
    (!Number.isInteger(policy.freeBusyWeeksAhead) || policy.freeBusyWeeksAhead < 1 || policy.freeBusyWeeksAhead > 52)
  ) {
    throw new Error("freeBusyWeeksAhead must be an integer from 1 to 52");
  }
  if (policy.calendarShareMax !== undefined && !(CALENDAR_SHARE_LEVELS as readonly string[]).includes(policy.calendarShareMax)) {
    throw new Error(`calendarShareMax "${String(policy.calendarShareMax)}" must be "busy", "business" or "all"`);
  }
  if (
    policy.calendarShareDefault !== undefined &&
    policy.calendarShareDefault !== "none" &&
    !(CALENDAR_SHARE_LEVELS as readonly string[]).includes(policy.calendarShareDefault)
  ) {
    throw new Error(`calendarShareDefault "${String(policy.calendarShareDefault)}" must be "none", "busy", "business" or "all"`);
  }
  if (policy.internalMailLimits !== undefined) {
    for (const [key, value] of Object.entries(policy.internalMailLimits)) {
      if (!["maxBytesPerMail", "maxMailsPerHour"].includes(key)) {
        throw new Error(`internalMailLimits.${key} is unknown`);
      }
      if (value !== undefined && (!Number.isInteger(value) || (value as number) < 1)) {
        throw new Error(`internalMailLimits.${key} must be a positive integer`);
      }
    }
  }
  if (policy.personalDatabasePrefixes !== undefined) {
    if (
      !Array.isArray(policy.personalDatabasePrefixes) ||
      !policy.personalDatabasePrefixes.every((prefix) => typeof prefix === "string" && /^[a-z][a-z0-9]*_$/.test(prefix))
    ) {
      throw new Error('personalDatabasePrefixes must be prefixes like "notes_" (lowercase letters and digits, ending in "_")');
    }
  }
  if (
    policy.docReadScope !== undefined &&
    policy.docReadScope !== "all" &&
    policy.docReadScope !== "own"
  ) {
    throw new Error(`docReadScope "${String(policy.docReadScope)}" must be "all" or "own"`);
  }

  if (
    policy.databaseCreationPolicy !== undefined &&
    policy.databaseCreationPolicy !== "open" &&
    policy.databaseCreationPolicy !== "directory-restricted"
  ) {
    throw new Error(
      `databaseCreationPolicy "${String(policy.databaseCreationPolicy)}" must be ` +
        `"open" or "directory-restricted"`
    );
  }

  if (policy.allowedDbIds !== undefined) {
    if (!Array.isArray(policy.allowedDbIds)) {
      throw new Error("allowedDbIds must be an array of database ids");
    }
    for (const dbId of policy.allowedDbIds) {
      const error = getDatabaseIdValidationError(dbId, "allowedDbIds entry");
      if (error) {
        throw new Error(error);
      }
    }
  }

  if (policy.requireMetadataSignatureSince !== undefined) {
    if (
      typeof policy.requireMetadataSignatureSince !== "number" ||
      !Number.isFinite(policy.requireMetadataSignatureSince) ||
      policy.requireMetadataSignatureSince < 0
    ) {
      throw new Error(
        "requireMetadataSignatureSince must be a non-negative epoch-millisecond timestamp",
      );
    }
  }

  if (policy.requireUserKeyGenerationSignatureSince !== undefined) {
    if (
      typeof policy.requireUserKeyGenerationSignatureSince !== "number" ||
      !Number.isFinite(policy.requireUserKeyGenerationSignatureSince) ||
      policy.requireUserKeyGenerationSignatureSince < 0
    ) {
      throw new Error(
        "requireUserKeyGenerationSignatureSince must be a non-negative epoch-millisecond timestamp",
      );
    }
  }

  if (policy.llm !== undefined) {
    validateLlmEndpointPolicy(policy.llm);
  }

  if (policy.media !== undefined) {
    validateMediaGatewayPolicy(policy.media);
  }

  if (policy.events !== undefined) {
    validateEventGatewayPolicy(policy.events);
  }
}

const MEDIA_URLS_MAX = 10;

function isLoopbackHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

/**
 * True for a bare origin with one of the `secure` schemes, or one of the
 * `plain` schemes on a loopback host: no credentials, path, query or fragment.
 */
function isBareOrigin(value: string, secure: readonly string[], plain: readonly string[]): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  const allowed = secure.includes(url.protocol) || (plain.includes(url.protocol) && isLoopbackHost(url.hostname));
  return (
    allowed &&
    // A plain host name or an IP literal. The URL parser lets `*` through, and
    // an origin with a wildcard would open a whole domain where it is used as
    // a network allowlist entry.
    /^(?:[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?|\[[0-9a-f:.]+\])$/i.test(url.hostname) &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    (url.pathname === "/" || url.pathname === "") &&
    // No trailing slash or anything else `new URL` would have tidied away.
    value === `${url.protocol}//${url.host}`
  );
}

/** True for a media gateway origin: `https`, or `http` on a loopback host. */
export function isValidMediaGatewayUrl(value: string): boolean {
  return isBareOrigin(value, ["https:"], ["http:"]);
}

/** True for a media server origin: `wss`/`https`, or `ws`/`http` on a loopback host. */
export function isValidMediaServerUrl(value: string): boolean {
  return isBareOrigin(value, ["wss:", "https:"], ["ws:", "http:"]);
}

/** Validate the `media` block of a policy before it is written. Throws on violation. */
export function validateMediaGatewayPolicy(media: unknown): void {
  if (typeof media !== "object" || media === null || Array.isArray(media)) {
    throw new Error("media must be an object");
  }
  for (const key of Object.keys(media)) {
    if (key !== "gatewayUrl" && key !== "mediaUrls") {
      throw new Error(`media.${key} is not a known field`);
    }
  }
  const { gatewayUrl, mediaUrls } = media as MediaGatewayPolicy;
  if (gatewayUrl !== undefined) {
    if (typeof gatewayUrl !== "string" || !isValidMediaGatewayUrl(gatewayUrl)) {
      throw new Error(
        "media.gatewayUrl must be an https origin (http on localhost) without path, credentials, query or fragment",
      );
    }
  }
  if (mediaUrls !== undefined) {
    if (!Array.isArray(mediaUrls)) {
      throw new Error("media.mediaUrls must be an array of origins");
    }
    if (mediaUrls.length > MEDIA_URLS_MAX) {
      throw new Error(`media.mediaUrls may list at most ${MEDIA_URLS_MAX} origins`);
    }
    for (const entry of mediaUrls) {
      if (typeof entry !== "string" || !isValidMediaServerUrl(entry)) {
        throw new Error(
          `media.mediaUrls entry "${String(entry)}" must be a wss or https origin (ws/http on localhost) without path, credentials, query or fragment`,
        );
      }
    }
  }
  if (mediaUrls?.length && gatewayUrl === undefined) {
    throw new Error("media.mediaUrls needs media.gatewayUrl");
  }
}

/**
 * True for an event gateway origin: `https`, or `http` on a loopback host or
 * on a `*.localhost` name (`http://gw.localhost:4780`). Browsers resolve
 * `*.localhost` to the loopback address, and the gateway itself treats such
 * names as loopback, so a local test gateway can use one for its admin host.
 */
export function isValidEventGatewayUrl(value: string): boolean {
  if (isBareOrigin(value, ["https:"], ["http:"])) return true;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return url.protocol === "http:" && url.hostname.endsWith(".localhost") && isBareOrigin(value, ["http:"], []);
}

/**
 * True for an event or booking website address (`events.eventsUrl`,
 * `events.bookingUrl`): the same origins as {@link isValidEventGatewayUrl},
 * including `http` on the fixed `*.localhost` site names a local test gateway
 * answers under (`http://e-<tenantId>.localhost:4780`).
 */
export function isValidEventSiteUrl(value: string): boolean {
  return isValidEventGatewayUrl(value);
}

/**
 * Validate the `events` block of a policy before it is written. Throws on
 * violation: every member must be a valid origin, and `eventsUrl` /
 * `bookingUrl` need a `gatewayUrl`.
 */
export function validateEventGatewayPolicy(events: unknown): void {
  if (typeof events !== "object" || events === null || Array.isArray(events)) {
    throw new Error("events must be an object");
  }
  const fields: readonly string[] = EVENT_GATEWAY_POLICY_FIELDS;
  for (const key of Object.keys(events)) {
    if (!fields.includes(key)) {
      throw new Error(`events.${key} is not a known field`);
    }
  }
  const block = events as Record<string, unknown>;
  for (const field of EVENT_GATEWAY_POLICY_FIELDS) {
    const value = block[field];
    if (value === undefined) continue;
    const valid = field === "gatewayUrl" ? isValidEventGatewayUrl : isValidEventSiteUrl;
    if (typeof value !== "string" || !valid(value)) {
      throw new Error(
        `events.${field} must be an https origin (http on localhost or *.localhost) without path, credentials, query or fragment`,
      );
    }
  }
  if ((block.eventsUrl !== undefined || block.bookingUrl !== undefined) && block.gatewayUrl === undefined) {
    throw new Error("events.eventsUrl and events.bookingUrl need events.gatewayUrl");
  }
}

const LLM_ENDPOINT_PATTERN_MAX_LENGTH = 2048;
const LLM_ALLOWED_ENDPOINTS_MAX = 100;

/** True for an `http(s)` URL usable as an endpoint: no credentials, query or fragment. */
export function isValidLlmEndpointUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    (url.protocol === "https:" || url.protocol === "http:") &&
    url.hostname.length > 0 &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash
  );
}

/** A voice provider kind or region token as `llm.voice` takes them. */
export const LLM_VOICE_PROVIDER_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const LLM_VOICE_REGION_PATTERN = /^[a-z]{2,12}$/;
const LLM_VOICE_LIST_MAX = 50;

function validateLlmEndpointPatterns(field: string, patterns: unknown): void {
  if (!Array.isArray(patterns)) {
    throw new Error(`${field} must be an array of URL patterns`);
  }
  if (patterns.length > LLM_ALLOWED_ENDPOINTS_MAX) {
    throw new Error(`${field} may list at most ${LLM_ALLOWED_ENDPOINTS_MAX} patterns`);
  }
  for (const pattern of patterns) {
    if (
      typeof pattern !== "string" ||
      pattern.length > LLM_ENDPOINT_PATTERN_MAX_LENGTH ||
      // `*` alone allows every endpoint (an explicit "no restriction").
      (pattern !== "*" && !/^https?:\/\/[^\s]+$/i.test(pattern))
    ) {
      throw new Error(`${field} entry "${String(pattern)}" must be * or an http(s) URL pattern without spaces`);
    }
  }
}

function validateTokenList(field: string, value: unknown, pattern: RegExp, what: string): void {
  if (!Array.isArray(value)) {
    throw new Error(`${field} must be an array of ${what}`);
  }
  if (value.length > LLM_VOICE_LIST_MAX) {
    throw new Error(`${field} may list at most ${LLM_VOICE_LIST_MAX} entries`);
  }
  for (const entry of value) {
    if (typeof entry !== "string" || !pattern.test(entry)) {
      throw new Error(`${field} entry "${String(entry)}" is not a valid ${what.replace(/s$/, "")}`);
    }
  }
}

/** Validate the `voice` part of the `llm` block. Throws on violation. */
export function validateLlmVoicePolicy(voice: unknown): void {
  if (typeof voice !== "object" || voice === null || Array.isArray(voice)) {
    throw new Error("llm.voice must be an object");
  }
  const known = ["allowedProviders", "allowedEndpoints", "allowedRegions", "localOnly", "denyUse"];
  for (const key of Object.keys(voice)) {
    if (!known.includes(key)) throw new Error(`llm.voice.${key} is not a known field`);
  }
  const { allowedProviders, allowedEndpoints, allowedRegions, localOnly, denyUse } = voice as LlmVoicePolicy;
  if (allowedProviders !== undefined) {
    validateTokenList("llm.voice.allowedProviders", allowedProviders, LLM_VOICE_PROVIDER_PATTERN, "provider kinds");
  }
  if (allowedEndpoints !== undefined) validateLlmEndpointPatterns("llm.voice.allowedEndpoints", allowedEndpoints);
  if (allowedRegions !== undefined) {
    validateTokenList("llm.voice.allowedRegions", allowedRegions, LLM_VOICE_REGION_PATTERN, "region tokens");
  }
  if (localOnly !== undefined && typeof localOnly !== "boolean") {
    throw new Error("llm.voice.localOnly must be a boolean");
  }
  if (denyUse !== undefined && typeof denyUse !== "boolean") {
    throw new Error("llm.voice.denyUse must be a boolean");
  }
}

/** Validate the `llm` block of a policy before it is written. Throws on violation. */
export function validateLlmEndpointPolicy(llm: unknown): void {
  if (typeof llm !== "object" || llm === null || Array.isArray(llm)) {
    throw new Error("llm must be an object");
  }
  const { allowedEndpoints, defaultEndpoint, denyUse, voice, agentDrafts } = llm as LlmEndpointPolicy;
  for (const key of Object.keys(llm)) {
    if (
      key !== "allowedEndpoints" &&
      key !== "defaultEndpoint" &&
      key !== "denyUse" &&
      key !== "voice" &&
      key !== "agentDrafts"
    ) {
      throw new Error(`llm.${key} is not a known field`);
    }
  }
  if (allowedEndpoints !== undefined) validateLlmEndpointPatterns("llm.allowedEndpoints", allowedEndpoints);
  if (voice !== undefined) validateLlmVoicePolicy(voice);
  if (defaultEndpoint !== undefined) {
    if (typeof defaultEndpoint !== "string" || !isValidLlmEndpointUrl(defaultEndpoint)) {
      throw new Error(
        "llm.defaultEndpoint must be an http(s) URL without credentials, query or fragment",
      );
    }
  }
  if (denyUse !== undefined && typeof denyUse !== "boolean") {
    throw new Error("llm.denyUse must be a boolean");
  }
  if (agentDrafts !== undefined && typeof agentDrafts !== "boolean") {
    throw new Error("llm.agentDrafts must be a boolean");
  }
}

/**
 * Compute the effective policy by layering DB policy over the tenant default
 * and filling omitted fields with {@link DEFAULT_POLICY_DEFAULTS} (§6.2, §7).
 *
 * Returns a fully-populated set of `deny<Op>` flags plus the master switch.
 * A `null`/absent default policy means access control was never enabled, which
 * callers should treat as "all allowed" before calling this.
 */
export function effectivePolicy(
  tenantDefault: DefaultAccessPolicyDoc | null | undefined,
  dbPolicy: DefaultAccessPolicyDoc | null | undefined
): Required<
  Omit<
    DefaultAccessPolicyDoc,
    | "form"
    | "type"
    | "defaultCreateKeyId"
    | "docReadScope"
    | "databaseCreationPolicy"
    | "allowedDbIds"
    | "requireMetadataSignatureSince"
    | "requireUserKeyGenerationSignatureSince"
    | "llm"
    | "media"
    | "events"
    | "personalDatabasePrefixes"
    | "internalMail"
    | "internalMailLimits"
    | "freeBusy"
    | "mailDelegation"
    | "guestTickets"
    | "guestTicketLimits"
    | "guestMeetings"
    | "guestChats"
    | "freeBusyWeeksAhead"
    | "calendarShareMax"
    | "calendarShareDefault"
  >
> & {
  defaultCreateKeyId?: string;
  docReadScope: "all" | "own";
} {
  const pick = <K extends keyof typeof DEFAULT_POLICY_DEFAULTS>(field: K): boolean => {
    if (dbPolicy && dbPolicy[field] !== undefined) return dbPolicy[field] as boolean;
    if (tenantDefault && tenantDefault[field] !== undefined) return tenantDefault[field] as boolean;
    return DEFAULT_POLICY_DEFAULTS[field];
  };
  const disable =
    (dbPolicy?.disableAllAccessChecksAndPolicies ?? tenantDefault?.disableAllAccessChecksAndPolicies) ===
    true;
  // Per-db precedence for the default create key: a per-db default fully
  // overrides the tenant default's, so a database can pick its own default key.
  const defaultCreateKeyId =
    (dbPolicy && dbPolicy.defaultCreateKeyId) ??
    (tenantDefault && tenantDefault.defaultCreateKeyId) ??
    undefined;
  return {
    disableAllAccessChecksAndPolicies: disable,
    denyDocCreate: pick("denyDocCreate"),
    denyDocChange: pick("denyDocChange"),
    denyDocDelete: pick("denyDocDelete"),
    denyDocUndelete: pick("denyDocUndelete"),
    denyDocSnapshot: pick("denyDocSnapshot"),
    denyDocRead: pick("denyDocRead"),
    defaultCreateKeyId,
    docReadScope: dbPolicy?.docReadScope ?? tenantDefault?.docReadScope ?? "all",
  };
}

/**
 * Key distribution type tag (the `type` field of a {@link KeyDistributionDoc}).
 */
export const KEY_DISTRIBUTION_TYPE = "keydistribution" as const;

/** Key ids that may never be governed by a distribution document. */
export const PROTECTED_DISTRIBUTION_KEY_IDS: readonly string[] = ["$publicinfos"];

/**
 * One distributed version of a key in the {@link KeyDistributionDoc.keyVersions}
 * manifest. `fingerprint` is the SHA-256 hex of the raw symmetric key bytes and
 * is the stable identity used to (a) verify unwrapped bytes on import and (b)
 * scope `pullfrom` deletion to exactly the listed versions. `createdAt` is the
 * KeyBag version timestamp, used for display and to set the imported version's
 * stamp.
 */
export interface KeyVersionRef {
  createdAt: number;
  /** SHA-256 hex of the raw key bytes of this version. */
  fingerprint: string;
}

/**
 * Wrapped key material for a single recipient device: a map from version
 * fingerprint to the base64 RSA-OAEP-wrapped raw key bytes of that version.
 * Every entry must cover ALL of the manifest's version fingerprints (full
 * coverage), so a recipient can decrypt documents encrypted under any version.
 */
export type DeviceWrappedVersions = Record<string, string>;

/**
 * The single authoritative document governing the distribution of one symmetric
 * key (`keyId`). Stored at the fixed id `acl_keydistribution_<keyId>` (singleton
 * per key); publish is always an upsert of the full desired state.
 *
 * The wrapped bytes (`pushto_users_keys`) are produced by a key-*holder* using
 * each recipient device's RSA encryption public key; the admin merely signs and
 * writes the document, so an admin outside the recipient set never sees the
 * plaintext key. Syncing clients reconcile their KeyBags against the head state:
 * `pushto` users unwrap+verify+merge the manifest's versions; `pullfrom` users
 * delete exactly the manifest's versions (and purge the scope when nothing
 * remains). Title/comment/usernames are stored under the `<field>_encrypted`
 * convention with the tenant `default` key, so the sync server cannot read them;
 * only the hashes + wrapped material stay `$publicinfos`-readable.
 */
export interface KeyDistributionDoc {
  form: typeof ACCESS_CONTROL_FORM;
  type: typeof KEY_DISTRIBUTION_TYPE;
  keyId: string;
  /** Manifest of distributed versions. fingerprint = SHA-256 hex of raw key bytes. */
  keyVersions: KeyVersionRef[];
  title_encrypted: string;
  title_encrypted_key: string; // "default"
  comment_encrypted?: string;
  comment_encrypted_key?: string;
  /** The key-holder's signing public key that wrapped the material (audit trail). */
  preparedByPublicKey: string;
  /** Users whose KeyBags receive the key. */
  pushto_users_hashes: string[];
  /**
   * Display aid: ONE encrypted JSON array of usernames, index-aligned with
   * `pushto_users_hashes`. Single blob so views can read it via
   * `v.decryptJson("pushto_users_encrypted")` with no view-language extension;
   * hashes stay authoritative for enforcement, alignment drift is cosmetic.
   */
  pushto_users_encrypted?: string;
  pushto_users_encrypted_key?: string; // "default"
  /**
   * Wrapped material: `"<userhash>|<deviceEncKeyFingerprint>"` -> { versionFingerprint -> wrappedKey (b64 RSA-OAEP) }.
   * One entry per active device of each pushto user; every entry covers ALL manifest versions.
   */
  pushto_users_keys: Record<string, DeviceWrappedVersions>;
  /** Users whose KeyBags must NOT hold the manifest's versions (no device keys needed). */
  pullfrom_users_hashes: string[];
  pullfrom_users_encrypted?: string;
  pullfrom_users_encrypted_key?: string;
}

/**
 * One `pushto` recipient inside a {@link KeyDistributionRequest}: the plaintext
 * username (display only, the URI travels out-of-band) plus the wrapped material
 * for each of the recipient's active devices.
 */
export interface KeyDistributionPushRecipient {
  username: string;
  username_hash: string;
  /** deviceEncKeyFingerprint -> { versionFingerprint -> wrappedKey (b64) }. */
  devices: Record<string, DeviceWrappedVersions>;
}

/**
 * The full unsigned content of one key's distribution, carried by an
 * `mdb://key-distribution/...` request URI so a key-holder without admin rights
 * can hand a ready-to-sign request to an admin. The admin maps it to a
 * {@link KeyDistributionDoc} on save (encrypting title/comment/usernames and
 * folding `devices` into `pushto_users_keys`).
 */
export interface KeyDistributionRequest {
  v: 1;
  tenantId?: string;
  keyId: string;
  keyVersions: KeyVersionRef[];
  /** Plaintext in the URI (sent out-of-band); the admin encrypts it on save. */
  title: string;
  comment?: string;
  preparedByPublicKey: string;
  pushto: KeyDistributionPushRecipient[];
  pullfrom: Array<{ username: string; username_hash: string }>;
}

/**
 * Read-side projection of a {@link KeyDistributionDoc} for list/edit UIs. Raw
 * hashes + wrapped material are surfaced so an editor can preserve devices it
 * cannot re-wrap; `*Usernames` are the decrypted display arrays (null when the
 * tenant default key is not held, i.e. the blob is unreadable).
 */
export interface KeyDistributionView {
  keyId: string;
  title: string | null;
  comment: string | null;
  keyVersions: KeyVersionRef[];
  preparedByPublicKey: string;
  pushto_users_hashes: string[];
  pushto_users_keys: Record<string, DeviceWrappedVersions>;
  pullfrom_users_hashes: string[];
  pushtoUsernames: string[] | null;
  pullfromUsernames: string[] | null;
}

/** Document id prefix for the per-key distribution documents. */
export const ACL_KEY_DISTRIBUTION_PREFIX = "acl_keydistribution_";

/**
 * Document id for a key distribution — a SINGLETON per key id, so there is one
 * authoritative document governing each key's distribution and publish is always
 * an upsert. The key id is encoded so arbitrary key ids stay valid doc-id
 * components.
 */
export function aclKeyDistributionDocId(keyId: string): string {
  return assertValidDocId(ACL_KEY_DISTRIBUTION_PREFIX + encodeAclIdComponent(keyId));
}

/** True when `docId` is a key-distribution document id. */
export function isKeyDistributionDocId(docId: string): boolean {
  return docId.startsWith(ACL_KEY_DISTRIBUTION_PREFIX);
}

/**
 * Validate the structural invariants of a key distribution before publish
 * (docs/accesscontrol.md §13). Throws on the first violation:
 *
 *  - `keyId` is non-empty and not a protected id (`$publicinfos`);
 *    the tenant `default` key may be distributed (including pullfrom);
 *  - `pushto` and `pullfrom` user-hash sets are disjoint;
 *  - every `pushto` device entry covers EXACTLY the manifest's version
 *    fingerprints (full coverage, no extras), so every recipient can decrypt
 *    documents encrypted under any distributed version.
 *
 * Grant existence / active-device coverage are enforced by the directory at
 * publish time (they need directory state), not here.
 */
export function validateKeyDistribution(input: {
  keyId: string;
  keyVersions: KeyVersionRef[];
  pushto_users_hashes: string[];
  pullfrom_users_hashes: string[];
  pushto_users_keys: Record<string, DeviceWrappedVersions>;
}): void {
  if (typeof input.keyId !== "string" || input.keyId.length === 0) {
    throw new Error("key distribution requires a non-empty `keyId`");
  }
  if (PROTECTED_DISTRIBUTION_KEY_IDS.includes(input.keyId)) {
    throw new Error(`key distribution cannot govern the protected key id "${input.keyId}"`);
  }
  if (!Array.isArray(input.keyVersions) || input.keyVersions.length === 0) {
    throw new Error("key distribution requires a non-empty `keyVersions` manifest");
  }
  const manifestFingerprints = input.keyVersions.map((v) => v.fingerprint);
  if (manifestFingerprints.some((fp) => typeof fp !== "string" || fp.length === 0)) {
    throw new Error("key distribution `keyVersions` entries require a non-empty `fingerprint`");
  }
  const manifestSet = new Set(manifestFingerprints);
  if (manifestSet.size !== manifestFingerprints.length) {
    throw new Error("key distribution `keyVersions` contains duplicate fingerprints");
  }

  const pushSet = new Set(input.pushto_users_hashes);
  for (const hash of input.pullfrom_users_hashes) {
    if (pushSet.has(hash)) {
      throw new Error("key distribution `pushto` and `pullfrom` user sets must be disjoint");
    }
  }

  // Every device entry must cover exactly the manifest's version fingerprints.
  for (const [deviceKey, wrapped] of Object.entries(input.pushto_users_keys)) {
    const covered = Object.keys(wrapped);
    if (covered.length !== manifestSet.size || covered.some((fp) => !manifestSet.has(fp))) {
      throw new Error(
        `key distribution device entry "${deviceKey}" must cover exactly the manifest versions ` +
          `(${manifestSet.size} fingerprint(s)); got ${covered.length}`,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// App distribution (docs/accesscontrol.md §13). Mirrors key distribution but
// the distributed payload is a Haven application registration
// (`appdata_encrypted`) rather than wrapped key bytes, and the recipient lists
// support both users AND groups. Apps live only in the Haven client, so the
// install/update/remove reconcile runs in Haven after the directory syncs;
// there is no server-side enforcement (apps carry no secret key).
// ---------------------------------------------------------------------------

/**
 * App distribution type tag (the `type` field of an {@link AppDistributionDoc}).
 */
export const APP_DISTRIBUTION_TYPE = "appdistribution" as const;

/**
 * The single authoritative document governing the distribution of one Haven
 * application (`appId`). Stored at the fixed id `acl_appdistribution_<appId>`
 * (singleton per app); publish is always an upsert of the full desired state.
 *
 * Unlike key distribution there is no cryptographic key material: the payload
 * is the application registration JSON (`appdata_encrypted`). Recipient
 * membership (`pushto` / `pullfrom`) is a UX-level governance gesture resolved
 * client-side at reconcile time against the directory head, with `pullfrom`
 * winning on any list overlap. Title/comment/appid/version/appdata are stored
 * under the `<field>_encrypted` convention with the tenant `default` key, so
 * the sync server cannot read them.
 */
export interface AppDistributionDoc {
  form: typeof ACCESS_CONTROL_FORM;
  type: typeof APP_DISTRIBUTION_TYPE;
  /** Bare app id; the document identity (one doc per app). */
  appId: string;
  /** Display aid: the app id re-stated under the tenant default key. */
  appid_encrypted: string;
  appid_encrypted_key: string; // "default"
  /** The distributed version string (encrypted); drives the reconcile diff. */
  version_encrypted: string;
  version_encrypted_key: string; // "default"
  title_encrypted: string;
  title_encrypted_key: string; // "default"
  comment_encrypted?: string;
  comment_encrypted_key?: string;
  /** The application registration JSON payload, encrypted with the default key. */
  appdata_encrypted: string;
  appdata_encrypted_key: string; // "default"
  /** The author's signing public key that prepared the distribution (audit). */
  preparedByPublicKey: string;
  /** Users whose Haven client should install the app. */
  pushto_users_hashes: string[];
  pushto_users_encrypted?: string;
  pushto_users_encrypted_key?: string; // "default"
  /** Groups whose members should install the app (resolved at reconcile time). */
  pushto_groups_hashes: string[];
  pushto_groups_encrypted?: string;
  pushto_groups_encrypted_key?: string; // "default"
  /** Users whose Haven client must NOT have the app. */
  pullfrom_users_hashes: string[];
  pullfrom_users_encrypted?: string;
  pullfrom_users_encrypted_key?: string;
  /** Groups whose members must NOT have the app. */
  pullfrom_groups_hashes: string[];
  pullfrom_groups_encrypted?: string;
  pullfrom_groups_encrypted_key?: string;
}

/**
 * The full unsigned content of one app's distribution, built in the authoring
 * dialog (or carried by an `mdb://app-distribution/...` request URI). The admin
 * maps it to an {@link AppDistributionDoc} on save (encrypting the display +
 * payload fields and hashing the user/group names).
 */
export interface AppDistributionRequest {
  v: 1;
  tenantId?: string;
  appId: string;
  version: string;
  /** Plaintext (encrypted on save). */
  title: string;
  comment?: string;
  /** The application registration JSON payload (serialized + encrypted on save). */
  appData: unknown;
  preparedByPublicKey: string;
  pushtoUsernames: string[];
  pushtoGroups: string[];
  pullfromUsernames: string[];
  pullfromGroups: string[];
}

/**
 * Read-side projection of an {@link AppDistributionDoc} for list/edit UIs. The
 * `*Usernames` / `*Groups` are the decrypted display arrays (null when the
 * tenant default key is not held); `appData` is the parsed payload (null when
 * unreadable).
 */
export interface AppDistributionView {
  appId: string;
  title: string | null;
  comment: string | null;
  version: string | null;
  appData: unknown | null;
  preparedByPublicKey: string;
  pushto_users_hashes: string[];
  pushto_groups_hashes: string[];
  pullfrom_users_hashes: string[];
  pullfrom_groups_hashes: string[];
  pushtoUsernames: string[] | null;
  pushtoGroups: string[] | null;
  pullfromUsernames: string[] | null;
  pullfromGroups: string[] | null;
}

/** One app the active user is entitled to (the install/update side of reconcile). */
export interface AppDistributionInstall {
  appId: string;
  /** The policy's display title — authoritative for the installed app's label. */
  title: string;
  version: string;
  appData: unknown;
}

/**
 * The per-user reconcile plan computed from the directory head: `have` is the
 * set of apps the user is entitled to (install or update on version change),
 * `notHave` is the set of distributed app ids the user is NOT entitled to
 * (remove if locally present).
 */
export interface AppDistributionReconcilePlan {
  have: AppDistributionInstall[];
  notHave: string[];
}

/** Document id prefix for the per-app distribution documents. */
export const ACL_APP_DISTRIBUTION_PREFIX = "acl_appdistribution_";

/**
 * Document id for an app distribution — a SINGLETON per app id, so there is one
 * authoritative document governing each app's distribution and publish is
 * always an upsert. The app id is encoded so arbitrary ids stay valid doc-id
 * components.
 */
export function aclAppDistributionDocId(appId: string): string {
  return assertValidDocId(ACL_APP_DISTRIBUTION_PREFIX + encodeAclIdComponent(appId));
}

/** True when `docId` is an app-distribution document id. */
export function isAppDistributionDocId(docId: string): boolean {
  return docId.startsWith(ACL_APP_DISTRIBUTION_PREFIX);
}

/**
 * Validate the structural invariants of an app distribution before publish
 * (docs/accesscontrol.md §13). Throws on the first violation:
 *
 *  - `appId` is non-empty;
 *  - `pushto` and `pullfrom` user-hash sets are disjoint;
 *  - `pushto` and `pullfrom` group-hash sets are disjoint.
 */
export function validateAppDistribution(input: {
  appId: string;
  pushto_users_hashes: string[];
  pullfrom_users_hashes: string[];
  pushto_groups_hashes: string[];
  pullfrom_groups_hashes: string[];
}): void {
  if (typeof input.appId !== "string" || input.appId.length === 0) {
    throw new Error("app distribution requires a non-empty `appId`");
  }
  const pushUsers = new Set(input.pushto_users_hashes);
  for (const hash of input.pullfrom_users_hashes) {
    if (pushUsers.has(hash)) {
      throw new Error("app distribution `pushto` and `pullfrom` user sets must be disjoint");
    }
  }
  const pushGroups = new Set(input.pushto_groups_hashes);
  for (const hash of input.pullfrom_groups_hashes) {
    if (pushGroups.has(hash)) {
      throw new Error("app distribution `pushto` and `pullfrom` group sets must be disjoint");
    }
  }
}

// ---------------------------------------------------------------------------
// Sync setup policies. An onboarding/governance aid that pre-configures (and
// optionally permanently enforces) a set of databases on a targeted user's or
// group's Haven Sync page, so a client has a known sync configuration without
// the user having to open each database locally first. Mirrors app
// distribution: admin-signed directory documents with hashed `pushto`/
// `pullfrom` user/group targeting, reconciled client-side after the directory
// syncs. There is no server-side enforcement (the policy carries no secret
// key); the per-policy `mode` ("initial" vs "permanent") is a client-side UX/
// runner gesture, not a cryptographic guarantee.
// ---------------------------------------------------------------------------

/**
 * Sync setup policy type tag (the `type` field of a {@link SyncSetupPolicyDoc}).
 */
export const SYNC_SETUP_POLICY_TYPE = "syncsetuppolicy" as const;

/**
 * Enforcement mode of a sync setup policy:
 *  - `"initial"`: the listed databases are seeded onto the targeted user's Sync
 *    page once; the user remains free to change the sync direction or disable
 *    them (onboarding aid only).
 *  - `"permanent"`: the listed databases stay on the Sync page and their sync
 *    direction is forced to bidirectional; the user cannot change the direction
 *    or disable them (unless released via `pullfrom`).
 */
export type SyncSetupPolicyMode = "initial" | "permanent";

/** All valid {@link SyncSetupPolicyMode} values, for validation. */
export const SYNC_SETUP_POLICY_MODES: readonly SyncSetupPolicyMode[] = ["initial", "permanent"];

/**
 * The authoritative document governing one sync setup policy (`policyId`).
 * Stored at the fixed id `acl_syncsetuppolicy_<policyId>` (one doc per policy;
 * a tenant may have several). Publish is always an upsert of the full desired
 * state.
 *
 * Like app distribution there is no key material: the payload is the list of
 * database ids the targeted clients should have on their Sync page. Recipient
 * membership (`pushto` / `pullfrom`) is resolved client-side at reconcile time
 * against the directory head. `pushto` means "targeted" (seed the databases);
 * `pullfrom` releases any `permanent` lock for that user/group while keeping the
 * databases seeded (it does NOT remove them). Display fields are stored under
 * the `<field>_encrypted` convention with the tenant `default` key, so the sync
 * server cannot read them.
 */
export interface SyncSetupPolicyDoc {
  form: typeof ACCESS_CONTROL_FORM;
  type: typeof SYNC_SETUP_POLICY_TYPE;
  /** Bare policy id; the document identity (one doc per policy). */
  policyId: string;
  /** Display aid: the policy id re-stated under the tenant default key. */
  policyid_encrypted: string;
  policyid_encrypted_key: string; // "default"
  /** Enforcement mode; cleartext is fine (not a secret), but kept simple. */
  mode: SyncSetupPolicyMode;
  title_encrypted: string;
  title_encrypted_key: string; // "default"
  comment_encrypted?: string;
  comment_encrypted_key?: string;
  /** JSON array of database ids the targeted clients should sync, encrypted. */
  databaseids_encrypted: string;
  databaseids_encrypted_key: string; // "default"
  /** The author's signing public key that prepared the policy (audit). */
  preparedByPublicKey: string;
  /** Users whose Haven client should seed the databases. */
  pushto_users_hashes: string[];
  pushto_users_encrypted?: string;
  pushto_users_encrypted_key?: string; // "default"
  /** Groups whose members should seed the databases (resolved at reconcile). */
  pushto_groups_hashes: string[];
  pushto_groups_encrypted?: string;
  pushto_groups_encrypted_key?: string; // "default"
  /** Users for whom any `permanent` lock is released (databases stay seeded). */
  pullfrom_users_hashes: string[];
  pullfrom_users_encrypted?: string;
  pullfrom_users_encrypted_key?: string;
  /** Groups for whom any `permanent` lock is released. */
  pullfrom_groups_hashes: string[];
  pullfrom_groups_encrypted?: string;
  pullfrom_groups_encrypted_key?: string;
}

/**
 * The full unsigned content of one sync setup policy, built in the authoring
 * dialog (or carried by an `mdb://sync-setup-policy/...` request URI). The admin
 * maps it to a {@link SyncSetupPolicyDoc} on save (encrypting the display +
 * database fields and hashing the user/group names).
 */
export interface SyncSetupPolicyRequest {
  v: 1;
  tenantId?: string;
  policyId: string;
  mode: SyncSetupPolicyMode;
  /** Plaintext (encrypted on save). */
  title: string;
  comment?: string;
  /** The database ids the targeted clients should sync (encrypted on save). */
  databaseIds: string[];
  preparedByPublicKey: string;
  pushtoUsernames: string[];
  pushtoGroups: string[];
  pullfromUsernames: string[];
  pullfromGroups: string[];
}

/**
 * Read-side projection of a {@link SyncSetupPolicyDoc} for list/edit UIs. The
 * `*Usernames` / `*Groups` are the decrypted display arrays (null when the
 * tenant default key is not held); `databaseIds` is the parsed list (null when
 * unreadable).
 */
export interface SyncSetupPolicyView {
  policyId: string;
  mode: SyncSetupPolicyMode;
  title: string | null;
  comment: string | null;
  databaseIds: string[] | null;
  preparedByPublicKey: string;
  pushto_users_hashes: string[];
  pushto_groups_hashes: string[];
  pullfrom_users_hashes: string[];
  pullfrom_groups_hashes: string[];
  pushtoUsernames: string[] | null;
  pushtoGroups: string[] | null;
  pullfromUsernames: string[] | null;
  pullfromGroups: string[] | null;
}

/** One database the active user should have on the Sync page, with its lock state. */
export interface SyncSetupPolicyDatabase {
  databaseId: string;
  /** True when a `permanent` policy targets this database for the user (and is not released). */
  locked: boolean;
}

/**
 * The per-user reconcile plan computed from the directory head: the union of
 * databases the user is targeted for across all policies, each carrying the
 * effective lock state (locked wins on overlap).
 */
export interface SyncSetupPolicyReconcilePlan {
  databases: SyncSetupPolicyDatabase[];
}

/** Document id prefix for the per-policy sync setup policy documents. */
export const ACL_SYNC_SETUP_POLICY_PREFIX = "acl_syncsetuppolicy_";

/**
 * Document id for a sync setup policy — one doc per `policyId`, so publish is
 * always an upsert of that policy's full desired state. The policy id is
 * encoded so arbitrary ids stay valid doc-id components.
 */
export function aclSyncSetupPolicyDocId(policyId: string): string {
  return assertValidDocId(ACL_SYNC_SETUP_POLICY_PREFIX + encodeAclIdComponent(policyId));
}

/** True when `docId` is a sync-setup-policy document id. */
export function isSyncSetupPolicyDocId(docId: string): boolean {
  return docId.startsWith(ACL_SYNC_SETUP_POLICY_PREFIX);
}

/**
 * Validate the structural invariants of a sync setup policy before publish.
 * Throws on the first violation:
 *
 *  - `policyId` is non-empty;
 *  - `mode` is a valid {@link SyncSetupPolicyMode};
 *  - `databaseIds` is non-empty;
 *  - `pushto` and `pullfrom` user-hash sets are disjoint;
 *  - `pushto` and `pullfrom` group-hash sets are disjoint.
 */
export function validateSyncSetupPolicy(input: {
  policyId: string;
  mode: SyncSetupPolicyMode;
  databaseIds: string[];
  pushto_users_hashes: string[];
  pullfrom_users_hashes: string[];
  pushto_groups_hashes: string[];
  pullfrom_groups_hashes: string[];
}): void {
  if (typeof input.policyId !== "string" || input.policyId.length === 0) {
    throw new Error("sync setup policy requires a non-empty `policyId`");
  }
  if (!SYNC_SETUP_POLICY_MODES.includes(input.mode)) {
    throw new Error(
      "sync setup policy `mode` must be one of " + SYNC_SETUP_POLICY_MODES.join(", "),
    );
  }
  if (!Array.isArray(input.databaseIds) || input.databaseIds.length === 0) {
    throw new Error("sync setup policy requires at least one database id");
  }
  const pushUsers = new Set(input.pushto_users_hashes);
  for (const hash of input.pullfrom_users_hashes) {
    if (pushUsers.has(hash)) {
      throw new Error("sync setup policy `pushto` and `pullfrom` user sets must be disjoint");
    }
  }
  const pushGroups = new Set(input.pushto_groups_hashes);
  for (const hash of input.pullfrom_groups_hashes) {
    if (pushGroups.has(hash)) {
      throw new Error("sync setup policy `pushto` and `pullfrom` group sets must be disjoint");
    }
  }
}

// ---------------------------------------------------------------------------
// Document history purge requests (docs/accesscontrol.md §13). Unlike key/app
// distribution there is no recipient list: a purge applies tenant-wide. The
// request names a database and one or more documents whose entire history must
// be physically deleted from every replica (GDPR/erasure). The document is
// encrypted under `$publicinfos` with `dbId` + `docIds` kept as CLEARTEXT
// fields so the sync server can read the routing info and execute the purge on
// its own stores; only the human-readable `reason` is encrypted with the tenant
// `default` key. Each request is an immutable audit record keyed by `requestId`
// (one doc per request); a still-pending request may be deleted by an admin.
// ---------------------------------------------------------------------------

/**
 * Document history purge request type tag (the `type` field of a
 * {@link DocHistoryPurgeDoc}).
 */
export const DOC_HISTORY_PURGE_TYPE = "dochistorypurge" as const;

/**
 * The admin-signed document requesting the physical purge of one or more
 * documents' history from a database. Stored at the fixed id
 * `acl_dochistorypurge_<requestId>` (one doc per request; append-only audit
 * record). The doc shell is `$publicinfos`-readable so the server can read the
 * cleartext `dbId` + `docIds` routing fields and execute the purge; `reason` is
 * stored under the `<field>_encrypted` convention with the tenant `default` key,
 * so the server cannot read it.
 */
export interface DocHistoryPurgeDoc {
  form: typeof ACCESS_CONTROL_FORM;
  type: typeof DOC_HISTORY_PURGE_TYPE;
  /** Stable request id; the document identity (one doc per request). */
  requestId: string;
  /** Cleartext (server-readable) id of the database whose docs are purged. */
  dbId: string;
  /** Cleartext (server-readable) ids of the documents to purge. */
  docIds: string[];
  /** Optional human-readable reason, encrypted with the tenant default key. */
  reason_encrypted?: string;
  reason_encrypted_key?: string; // "default"
  /** The requesting user's signing public key that prepared the request (audit). */
  preparedByPublicKey: string;
  /** Epoch millis the request was prepared/signed. */
  requestedAt: number;
}

/**
 * The full unsigned content of one purge request, built in the authoring dialog
 * (or carried by an `mdb://doc-history-purge/...` request URI). The admin maps
 * it to a {@link DocHistoryPurgeDoc} on save (encrypting `reason`). A
 * `requestId` is generated at prepare time and carried through so admin import +
 * sign is idempotent (the doc id is derived from it).
 */
export interface DocHistoryPurgeRequest {
  v: 1;
  tenantId?: string;
  requestId: string;
  dbId: string;
  docIds: string[];
  /** Plaintext in the URI (sent out-of-band); the admin encrypts it on save. */
  reason?: string;
  preparedByPublicKey: string;
}

/**
 * Read-side projection of a {@link DocHistoryPurgeDoc} for list UIs. `reason` is
 * the decrypted value (null when the tenant default key is not held).
 */
export interface DocHistoryPurgeView {
  requestId: string;
  dbId: string;
  docIds: string[];
  reason: string | null;
  preparedByPublicKey: string;
  requestedAt: number;
  /** The directory document id that carries this request. */
  purgeRequestDocId: string;
}

/** Document id prefix for the per-request purge documents. */
export const ACL_DOC_HISTORY_PURGE_PREFIX = "acl_dochistorypurge_";

/**
 * Document id for a purge request — one doc per request, keyed by `requestId`
 * (append-only audit record). The request id is encoded so arbitrary ids stay
 * valid doc-id components.
 */
export function aclDocHistoryPurgeDocId(requestId: string): string {
  return assertValidDocId(ACL_DOC_HISTORY_PURGE_PREFIX + encodeAclIdComponent(requestId));
}

/** True when `docId` is a purge-request document id. */
export function isDocHistoryPurgeDocId(docId: string): boolean {
  return docId.startsWith(ACL_DOC_HISTORY_PURGE_PREFIX);
}

/**
 * Validate the structural invariants of a purge request before publish. Throws
 * on the first violation:
 *
 *  - `requestId` is non-empty;
 *  - `dbId` is non-empty;
 *  - `docIds` is a non-empty array of non-empty strings.
 */
export function validateDocHistoryPurge(input: {
  requestId: string;
  dbId: string;
  docIds: string[];
}): void {
  if (typeof input.requestId !== "string" || input.requestId.length === 0) {
    throw new Error("doc history purge request requires a non-empty `requestId`");
  }
  if (typeof input.dbId !== "string" || input.dbId.length === 0) {
    throw new Error("doc history purge request requires a non-empty `dbId`");
  }
  if (!Array.isArray(input.docIds) || input.docIds.length === 0) {
    throw new Error("doc history purge request requires a non-empty `docIds` array");
  }
  if (input.docIds.some((id) => typeof id !== "string" || id.length === 0)) {
    throw new Error("doc history purge request `docIds` entries must be non-empty strings");
  }
}

