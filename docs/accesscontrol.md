# MindooDB Access Control & Governance

> **A Haven Enterprise capability.** Fine-grained access control, group & identity
> management, and cryptographic key governance ship with **Haven Enterprise
> Edition**. Haven Community Edition gives every member of a tenant the same
> powerful, end-to-end-encrypted, local-first database. Enterprise Edition adds the
> *governance layer* an organization needs on top of it — so apps running inside
> Haven behave according to your organization's rules.

## What this layer is for

MindooDB is zero-trust and local-first: data is end-to-end encrypted, the sync
server never sees plaintext, and every device keeps working without a network. That
foundation is identical in every edition, and it is excellent for individuals and
small, fully-trusted teams.

At organizational scale, a new need appears: **rules**. Not everyone should be able to
create, change, delete, or read everything; encryption keys should follow a deliberate
plan rather than "one shared key for all"; and a compliance officer must be able to
answer *"who was allowed to do what, and when?"* long after the fact — even though
people work offline and their device clocks cannot be taken at face value.

This document describes the layer that delivers exactly that, **without giving up** the
zero-trust-server, end-to-end-encrypted, eventually-consistent foundation. With it,
Haven can support a whole organization in **storing, distributing, and collaborating on
data securely and auditably** — turning a great personal database into governed,
enterprise-ready infrastructure.

## Why it is worth Enterprise Edition

| Capability | Community Edition | Haven Enterprise Edition |
|------------|:-----------------:|:------------------------:|
| End-to-end encryption, local-first sync, zero-trust server | ✅ | ✅ |
| Read access by key possession | ✅ | ✅ |
| **Built-in database invariants** — `directory` (admin-only writes), `userdirectory` (owner-only key documents), **personal databases** such as MindooMail's `mmail_<grantDocId>` (owner-only sync, deposit by designated gateways) | ✅ (§6.11) | ✅ |
| **Guest tickets** — members let people outside the tenant deposit into their mailbox or read one document, with PIN, lock, expiry and quotas | ✅ (§6.14) | ✅ |
| **Guests in calls** — members let people outside the tenant knock on a call and admit the guest's own key, without any tenant key | ✅ (§6.15) | ✅ |
| **Further administrators** — the root admin delegates administration to more keys and switches them off as of a date, judged in witness time | ✅ (§6.13) | ✅ |
| **Write governance** — who may create / change / delete / snapshot, scoped to database *and* content | — | ✅ (§2–§12) |
| **Read governance** — who may *see* which data, by encryption-key possession (admin-blind key distribution + revoke/rotate) | — | ✅ (§13) |
| **Group & identity management** — DN-hierarchy identities, nested groups, wildcard targeting | — | ✅ (§6.5, §8.1) |
| **Cryptographic key guidelines** — choose & rotate the keys new documents use, admin-blind key distribution, crypto-shred | — | ✅ (§6.6, §13.6) |
| **Organizational lockdown** — control which databases may even exist | — | ✅ (§6.7) |
| **Auditability & time travel** — reproduce any past decision; inspect the quarantine log | — | ✅ (§8, §9, §10) |
| **Offline-honest enforcement** — decisions hold even when clients are offline and clocks are untrusted | — | ✅ (§4–§5) |

In one line: **Community Edition secures the *data*; Enterprise Edition lets you govern
*how an organization uses that data* — provably, offline, and over time.**

## The mental model in one minute

Four ideas carry the whole design; if you remember these, the rest reads easily:

1. **Two tiers (§2).** Rules split by *what the zero-trust server can see*. **Tier 1**
   (identity / database / key / operation) is cryptographically enforced by the server
   against everyone. **Tier 2** (document content) is enforced by every honest client on
   receipt. Both are real protection — see §14.1 for *when to use which*.
2. **One new primitive: the witness receipt (§5).** When the server accepts an entry it
   signs *"accepted at this time"*. That attestation is the trusted clock everything else
   builds on.
3. **Trusted time, not wall-clock (§4, §8).** Every decision is evaluated against the
   policy that was in force at an entry's *trusted time*, so replicas always agree and
   offline clients cannot rewind the clock to slip a change through.
4. **It's all just signed documents.** Policies, rules, groups, and grants are
   admin-signed entries in the directory database that everyone already syncs. The
   complete enable / change / disable timeline is therefore inherently auditable.

## How to read this document

| If you want to… | Read |
|-----------------|------|
| Understand the design and trust model | §1 goals · §2 two-tier model · §3 trust chain · §4 clocks |
| Understand the one new cryptographic primitive | §5 witness receipt |
| See the configurable building blocks | §6 directory schema (policies, rules, groups, keys, DB lockdown) |
| Understand how a decision is computed | §7 evaluation · §8 time-travel state |
| Call it from an app | §9 public API · §9.1 client prechecks |
| Know how it behaves during sync | §10 materialization & quarantine |
| See it all working end-to-end | §11 worked example (CRM) |
| Turn it on safely | §12 migration & rollout |
| Govern *reads* | §13 read access control |
| **Set it up well in an enterprise** | **§14 deployment guide & best practices** |
| Know what's coming next | §15 future work |

> **New to this?** Read §1–§2, then jump straight to the **§11 worked example** and the
> **§14 best-practices guide** — those two make everything else concrete.

## 1. Goals and scope

MindooDB already restricts **read** access cryptographically: a document can only
be read by someone who holds the encryption key it was encrypted with (`default`
or a named key). That is strong but coarse on its own — anyone who can read a database
can also create, change and delete documents in it. This layer adds the *fine-grained*
controls an organization needs on top of that solid base.

The access control layer adds governance over **write** operations
(`doc_create`, `doc_change`, `doc_delete`, `doc_undelete`, `doc_snapshot`) on top
of the existing encryption model (read governance follows the same shape in §13).

**Goals**

- Govern which users (or groups) may create, change, delete or snapshot
  documents, optionally scoped to a database and to the document's content.
- Keep those guarantees intact even when users work **offline** and their device clock
  cannot be taken at face value.
- Make every decision **auditable and reproducible for any point in time** ("was user
  X allowed to change this document when the change actually entered the tenant?").
- Stay **opt-in and backward-compatible**: existing tenants behave exactly as before
  until an admin enables governance, and pre-existing data is never retroactively
  invalidated.

**Scope — and where each adjacent concern is handled**

- **Read confidentiality** is provided by encryption keys plus the read-governance layer
  (§13) and **key scoping** (§14.4), rather than by re-encrypting history on every rule
  change. Key possession stays the cryptographic read gate.
- **A tampered client** can always author an entry on *its own* device — that is true of
  any local-first system. What matters is the shared organizational state, and the
  two-tier model (§2) keeps a violating entry from being **accepted into the tenant**
  (Tier 1) or **materialized by honest clients** (Tier 2). The blast radius is bounded,
  audited, and reversible.
- **Full multi-key-per-user identities** are future work (§15); v1 already supports key
  rollover today via grant-document key arrays and the join-request flow.

## 2. The two-tier model (the core idea)

The central design decision is to split every rule into one of two tiers, based on
**what the sync server can see**. The server only ever sees ciphertext plus a small
set of cleartext/`$publicinfos`-encrypted metadata fields; it can never read
document bodies.

| Tier | Checks | Enforced by | What it guarantees |
|------|--------|-------------|--------------------|
| **Tier 1 — Identity rules** | Author identity, target database, operation type, create-key | **Server _and_ clients** | Cryptographically enforced everywhere: the server refuses to witness a violating entry, so it can never propagate — this holds even against a fully tampered client |
| **Tier 2 — Content rules** | The actual document content (`withfields`) | **Every client, on receipt** | Protects the organization's shared data integrity: every honest client re-checks the content on materialization and quarantines a violation (§10), so it never becomes visible to anyone and cannot be built upon |

A rule is **Tier 2 if and only if it has a `withfields` clause**. Everything else
is Tier 1.

This split is the whole architecture, and it lets us make a clear, honest promise:

> MindooDB cryptographically enforces **who may write what kind of entry, and where**.
> It enforces **what the content must look like** across every client running the
> official software — quarantining any violation on receipt.

Both tiers are genuine protection; they simply do different jobs. The reason Tier 2 is
client-enforced rather than server-enforced is a **feature, not a compromise**: enforcing
content on the server would mean handing it the tenant encryption key, which would
break the zero-trust-server promise that makes MindooDB safe to host anywhere. Keeping
content checks on the clients preserves zero-trust while still protecting the honest
organization. For practical guidance on **which tier to use for which requirement**, see
§14.1.

## 3. Trust chain

```
Root admin Ed25519 key                              ← root of trust (already exists)
   │ signs (root only)
   ▼
Admin keys (acl_adminkey_*), trusted-witness list   ← who else may administer, whose clock counts
   │ delegated admins sign, valid in witness time
   ▼
Directory entries: default policy, DB policies,      ← admin-signed, synced to everyone
   rules, groups, grants
   │ defines
   ▼
Trusted witness keys (your sync servers)             ← added on first publish, or manually
   │ each push, the witness signs a receipt
   ▼
Witness receipt on every entry from elsewhere        ← new StoreEntry fields (section 5)
   │ proves
   ▼
"This entry was accepted at receivedAt and
 satisfied Tier 1 at that moment"                    ← other replicas trust this attestation
```

The admin signing key (`administrationPublicKey`) is the existing root of trust
and stays the only fixed anchor. It may delegate administration to further keys
(§6.13); a delegated key is judged against the witness time of what it signs, so
it can be switched off as of a date without touching anything it signed before.
The only new cryptographic primitive is the **witness receipt**: an attestation, signed by a trusted witness
(the sync server), that an entry was accepted at a specific time. Everything else
is rule data stored in the directory database that all participants already sync.

## 4. Lifecycle: three scenarios

The hardest part of the design is "which clock do we trust?". The answer falls out
naturally once each enforcement point uses exactly one well-defined clock.

### Scenario A — A user writes locally (online or offline)

The SDK evaluates **Tier 1 + Tier 2** against the user's local directory state at
the **current local time**. If allowed, the entry is created and stored locally
with **no witness fields** (`receivedAt` is absent). The change is visible
immediately on this device.

A user's own clock governs their own local view. That is acceptable: a local-only
entry has not entered the shared tenant yet.

### Scenario B — The user pushes to a server

The server evaluates **Tier 1** against **its own directory state at server time**:

- **Allowed:** the server stamps `receivedAt = serverTime`,
  `receivedByPublicKey = serverSigningKey`, computes `receivedDateSignature`, stores
  the entry, **and returns the witness fields in the sync response** so they flow
  back to the sender and onward to any other servers the user syncs with.
- **Denied:** the server returns a structured `AccessDenied` (rule id, op, dbid,
  reason). The entry stays in the user's local store but **cannot propagate**.

This is the key answer to the offline-clock problem: a user who has lost a right
**cannot sync** the offending changes. If they regain the right later, the next push
succeeds and the entry is witnessed with the (correct, current) `receivedAt` at that
moment.

### Scenario C — Another user pulls from the server

The receiver verifies `receivedDateSignature` against the **trusted-witness list**
in their directory:

- If the signature is valid, the receiver **trusts that Tier 1 was satisfied at
  `receivedAt`** and, by default, does **not** re-evaluate Tier 1.
- **Optional client-side Tier 1 re-check (defense in depth).** A tenant setting
  `clientSideTier1Recheck` (default off; recommended on for high-security tenants)
  makes the receiver **also** re-evaluate Tier 1 itself, against its own directory
  state **at the entry's trusted time** (`receivedAt`). This bounds the blast radius
  of a compromised or buggy witness that admitted an entry it should have denied.
  Because the re-check is evaluated at `receivedAt` against the directory-state node
  covering that time (section 8), it is deterministic and convergent: every replica
  that has synced the directory past `receivedAt` reaches the same verdict. To avoid
  spurious denials from a not-yet-synced directory, a replica only applies the
  re-check once its directory is known-synced past `receivedAt`; otherwise it defers
  the entry. A re-check failure routes the entry to quarantine, exactly like a Tier 2
  failure.
- The receiver then evaluates **Tier 2** locally, checking each `withfields` clause
  against its `when` state — the current document for **before** clauses, and a clone
  with the incoming change applied for **after** clauses (see section 6.3) — and
  either materializes the change or routes it to a local **quarantine log** (surfaced
  in Haven's audit view) without materializing it.

Trusting the witness for Tier 1 by default — rather than having every replica
re-evaluate it forever — is what keeps the system stable under eventual consistency.
A decision never silently flips from *allow* to *deny* on a replica that already
accepted an entry. The optional re-check above does not change that property: it is
evaluated at the fixed trusted time `receivedAt`, so it converges to one verdict
rather than tracking later policy changes.

### Clock-skew guard (prerequisite for B)

Because the witness clock anchors all later checks, **sync must be refused when the
two parties' clocks disagree by more than a tolerance.**

- `GET /sync/capabilities` advertises `serverTime` (and `supportsAccessControlV1`).
- Before pushing/pulling against an ACL-enabled tenant, the client compares
  `serverTime` to its own clock. If `|serverTime − localTime| > skewToleranceMs`,
  the sync is aborted with a clear "clock out of sync" error.
- `skewToleranceMs` is a tenant setting with a conservative default (suggested:
  120000 ms / 2 minutes).

## 5. Witness receipt

### 5.1 New `StoreEntryMetadata` fields

```ts
interface StoreEntryMetadata {
  // ...existing fields...

  /** Time the entry was accepted into the tenant by a trusted witness (ms epoch,
   *  witness-local time). Set once, by the first witness; never modified afterwards. */
  receivedAt?: number;

  /** Ed25519 public key (PEM) of the witness that accepted the entry. */
  receivedByPublicKey?: string;

  /** Ed25519 signature by the witness over the canonical byte layout in 5.2. */
  receivedDateSignature?: Uint8Array;
}
```

Rules:

- The witness fields are set **once**, by the **first** trusted witness that accepts
  the entry, and are **never modified** on subsequent syncs.
- A witness only stamps an entry whose `createdByPublicKey` **differs from its own**
  (dual-control: the witness does not witness its own authored entries).
- After stamping, the witness returns the fields in the sync response so they
  propagate back to the author and on to other servers the author syncs with.
- **First trusted receipt wins.** A server that receives an entry already
  carrying a complete receipt keeps it when the receipt verifies against its own
  witness key or a server it trusts (`trusted-servers.json`), whether a peer
  replicates the entry or a client pushes it. It stores the entry unchanged and
  returns that same receipt, so every replica — and the author — agree on
  `receivedAt`. A receipt that does not verify is a rejection on peer pushes; on
  client pushes it is replaced by the receiving server's own receipt (the client
  may carry a receipt from a witness outside this cluster). Time-dependent write
  checks judge an entry with a kept receipt at its `receivedAt`. See
  [network-sync-protocol.md](network-sync-protocol.md), convergence invariant 3.

### 5.2 Canonical signing layout

`receivedDateSignature` is an Ed25519 signature, made with the witness's signing
key, over a **fixed, versioned, length-prefixed** byte layout (not JSON, to avoid
canonicalization ambiguity):

```
version(1 byte = 0x01)
|| len(entryType)          || entryType
|| len(dbid)               || dbid
|| len(contentHash)        || contentHash
|| len(id)                 || id
|| len(docId)              || docId
|| len(decryptionKeyId)    || decryptionKeyId
|| int64BE(createdAt)
|| len(createdByPublicKey) || createdByPublicKey
|| int64BE(receivedAt)
|| len(receivedByPublicKey)|| receivedByPublicKey
```

(`len(x)` = 32-bit big-endian byte length of the UTF-8 / raw bytes of `x`.) The
signature therefore covers **all** of `entryType`, `dbid`, `contentHash`, `id`,
`docId`, `decryptionKeyId`, `createdAt`, `createdByPublicKey`, `receivedAt`,
`receivedByPublicKey`. Changing the layout requires bumping the version byte.

Why the extra fields are bound (they are exactly what Tier 1 depends on):

- **`entryType`** — the operation type (`doc_create` / `doc_change` / `doc_delete` /
  …) is **not encoded in the entry id** (doc entries all share the `<docId>_d_…`
  form), so without binding it a relay could re-label a witnessed `doc_change` as a
  `doc_delete` and keep the receipt valid. Tier 1 rules are keyed by operation type,
  so this must be signed.
- **`dbid`** — the database the witness accepted the entry under (the store context,
  not necessarily a standalone metadata field). Binding it prevents an entry
  witnessed for one database from being presented as belonging to another where the
  author has different rights.
- **`decryptionKeyId`** — prevents tampering with the claimed key id.

As **defense in depth**, a receiver that decrypts the payload to materialize it MUST
re-derive the operation type from the decoded Automerge change and **reject on
mismatch** with the signed `entryType`. This catches relabeling even if a future
layout version were to drop a field.

### 5.3 p2p note (v1 scope)

In server-mediated sync, the server is the witness. In pure p2p with no server,
there is no inherently trusted witness, so a group either (a) runs a small witness
peer whose key the admin signed into the trusted-witness list, or (b) accepts that
Tier 1 is enforced **locally only** between peers. v1 targets server-mediated sync;
richer p2p witnessing is future work.

### 5.4 Receipt-time validation (anti-backdating)

A valid signature proves *who* signed and *what* it covers, but not that the
`receivedAt` value is honest. A compromised witness could backdate `receivedAt` to
slip an entry "before" a policy that would have denied it (or, symmetrically, to
make an entry look newer). Receivers therefore validate `receivedAt`, not just the
signature:

- **All or nothing.** A receipt with one of its three fields missing is invalid, not
  absent: a bare `receivedAt` is only a claim of whoever handed the entry over. The
  same holds where an entry is judged outside materialization: an ended delegated
  admin's entry is judged at `receivedAt` only if the receipt verifies, otherwise now.
- **Per-witness monotonicity.** For each trusted witness key, `receivedAt` must be
  **non-decreasing** in the order entries are accepted from that witness. A receipt
  whose `receivedAt` is earlier than one already accepted from the same witness is
  rejected (a witness cannot rewind its own clock). Receivers persist the last-seen
  `receivedAt` per witness key for this check.
- **Wall-clock sanity at receive time.** When an entry first arrives, the receiver
  compares `receivedAt` to its own wall clock: **reject far-future** values (beyond
  the clock-skew tolerance) and **flag implausible-past** values for the audit log.
  This is done once, at receive time, so it does not introduce per-query
  non-determinism.
- **Same dependency for policy/directory entries.** Directory and policy entries are
  ordinary store entries whose trusted time is *also* witness-assigned. Policy-history
  integrity therefore rests on the same monotonicity + sanity checks. A backdated
  policy entry is exactly as dangerous as a backdated data entry, and is guarded the
  same way. (A second, independent timestamping witness for the directory database is
  a possible future hardening, but out of scope for v1.)

## 6. Directory schema

All access-control state lives in the admin-only `directory` database (writable by
the root admin key and delegated admins, §6.13) and syncs to
every participant. Several documents use **fixed document IDs** so they can be read
by direct lookup without building an index/view.

A second system database, `userdirectory`, holds person-bound User-Key documents
(`docs/userkeys.md`). It is **not** admin-write-only. Writes are gated by a
hard-wired invariant (`src/core/builtinDbInvariants.ts`) independent of
`acl_defaultpolicy` and of the master switch: the admin or the named person may
create, only the named person may change, only the admin may delete, everyone
may read. A configured per-database policy may tighten that floor but cannot
loosen it. Unlike `directory`, ACL materialization stays **on** so extra denies
still apply.

The same database also holds each person's **personal documents** — private data
that roams between their devices, currently the workspace and application list
under the id prefix `wks_`. Those are sealed to their owner, so no rule that
reads the payload could be enforced on the server; ownership is instead the
person who signed `doc_create`, resolved through grants. Any granted device may
create one, only the owning person may change it, and the owning person **or**
the admin may delete it (`docs/userkeys.md` §7.6). The prefix is the
discriminator, so `PERSONAL_DOC_ID_PREFIXES` in `builtinDbInvariants.ts` is the
one place that decides which id space this applies to.

> **ID constraint.** Custom document IDs must match
> `^[a-z][a-z0-9_]*$` (`CUSTOM_DOC_ID_REGEX` in `types.ts`), because IDs are
> embedded in store-entry IDs and on-disk filenames — and those filenames land on
> case-insensitive file systems, hence lowercase only. All fixed ACL IDs therefore
> use underscores, and any embedded `<dbid>`/`<ruleId>`/`<fingerprint>` is passed
> through `encodeAclIdComponent`, which keeps `[a-z0-9]` and escapes every other
> byte — uppercase included — as `_` plus two hex digits. Escaping rather than
> lowercasing keeps the mapping injective, so the databases `Sales` and `sales`
> cannot end up sharing one policy document.

| Purpose | Fixed/Pattern ID | Singleton? |
|---------|------------------|------------|
| Default tenant policy | `acl_defaultpolicy` | yes |
| Per-database policy | `acl_dbpolicy_<dbid>` | per DB |
| Trusted witness entry | `acl_trustedwitness_<fingerprint>` | per witness |
| Delegated admin key (root only, §6.13) | `acl_adminkey_<fingerprint>` | per admin key |
| ACL rule | `acl_rule_<ruleId>` | per rule |
| Tenant label + administrators | `tenantsetup` | yes |

> **`tenantsetup`.** Written at tenant creation and on every admin rename
> (`src/core/tenantSetup.ts`). The document itself is `$publicinfos`-encrypted so
> it reaches every member, but its display strings are field-encrypted under
> `default`: `label_encrypted` for the tenant label and, per entry in the
> `administrators` array, `username_encrypted` for the admin's name. Each entry
> also carries that admin's device keys in the same `userKeyPairs` shape a grant
> uses (§6.5), so the same extractors read both. An admin has no grant document
> of its own, so this list is what lets a member name the administration key
> instead of showing a fingerprint. Delegated admins (§6.13) are recorded here
> too, in the same step that writes their admin-key document. The list is for
> display only: what makes a key an admin is its `acl_adminkey_*` document.
>
> **Healing older tenants.** Tenants created before the `administrators` field
> have no entry. `approveJoinRequest` therefore calls
> `ensureTenantSetupAdministrator` with the `adminUsername` it was given: a grant
> is where the admin supplies both its name and its keys anyway. The write only
> happens when the entry is missing or incomplete, so repeated grants add no
> no-op revision, and a failure is logged without failing the approval.

> **Encryption choice.** Every field the **server** must evaluate for Tier 1
> (`users_hashes`, `dbid`, `type`, `action`, group `members_hashes`, witness keys,
> the default/DB policies) is encrypted with the **`$publicinfos`** key,
> never the `default` key — so the server can read it without holding the default tenant key.
> The rest of a rule is in the same document, so the server can also read its `description` and
> its `withfields` clauses, with the fields and values they check. What it cannot read is the
> document a clause is about, so it cannot evaluate Tier 2. Names of users and groups that a
> rule targets are encrypted once more, with the `default` key (`users_encrypted`). Do not put
> confidential values into a clause or a description.

> **Atomic strings.** In the `directory` database, hashes (`*_hash`, `*_hashes`), encrypted
> values (`*_encrypted`) and wrapped keys (`pushto_users_keys`) are stored as atomic strings
> (`core/accesscontrol/atomicFields.ts`). Of two that are written at the same time one wins;
> as collaborative text, long ones could be merged letter by letter and nobody could decrypt
> the result. Documents from earlier versions may hold text there, also next to atomic
> strings in one list. Both read as plain strings, and the directory treats them alike.

> **Identity resolution for the revoked-key blacklist.** The server resolves the
> caller from the **authenticated device signing key** (carried in the JWT as
> `deviceSigningKey`), not a cleartext username — the challenge username is
> optional and may be omitted entirely. It looks up the grant document for that
> signing key and reads its precomputed, `$publicinfos`-readable `identity_hashes`
> bundle (the v1+v2 hashes of every DN wildcard variant of the name, written at
> grant time). The per-user revoked-key blacklist (§13.3) is then matched purely
> in hash space (set-intersection of those hashes against each key distribution's
> `pullfrom_users_hashes`), so the server never needs the cleartext name. Legacy
> grants without the bundle (`identity_hashes_v` absent/0) degrade to exact
> `username_hash` matching and are flagged for backfill; saving the user in the
> admin "Manage user" dialog (or any `updateUserGrant`) recomputes and stores the
> current bundle.

### 6.1 Default policy (`acl_defaultpolicy`)

```ts
interface DefaultAccessPolicyDoc {
  form: "accesscontrol";
  type: "defaultpolicy";

  /** Explicit master off switch. When true, ALL access checks AND rules
   *  (including standalone deny rules) are bypassed for the whole tenant.
   *  Defaults to false WHEN THIS DOCUMENT EXISTS (an admin who wrote a policy
   *  wants it enforced). A brand-new tenant has no acl_defaultpolicy document at
   *  all and therefore runs with no checks anyway — see the note below. */
  disableAllAccessChecksAndPolicies?: boolean;

  denyDocCreate: boolean;    // default false
  denyDocChange: boolean;    // default false
  denyDocDelete: boolean;    // default false
  denyDocUndelete: boolean;  // default false
  denyDocSnapshot: boolean;  // default true  (snapshots are admin-only by default)

  /** Database read/sync gate. When true, members may not open or sync the
   *  governed database(s) unless a doc_read allow rule grants them access; when
   *  false (default) reading is open and key possession alone decides what can
   *  actually be decrypted. This is the COARSE per-database gate in front of
   *  every sync operation — a denied user can neither pull nor push, so they
   *  cannot create data either (read is required to create). Layers per-db over
   *  the tenant default like the other deny* flags; admin exempt; "directory"
   *  never gated. See section 6.8. */
  denyDocRead: boolean;      // default false  (reading open unless explicitly denied)

  /** Which documents a member reads (section 6.12). "all" (default): every
   *  document. "own": only documents whose doc_create was signed by one of the
   *  member's own keys (same grant, any device); the server leaves out all
   *  others on every read path and refuses writes into them. The tenant admin
   *  and doc_read_all readers still read everything. Usually set per-db. */
  docReadScope?: "all" | "own"; // default "all"

  /** Optional default decryptionKeyId a doc_create uses when the caller does
   *  not specify one in this scope (replacing the hardcoded "default" fallback).
   *  This is a client-side convenience, NOT a security control — the server
   *  never selects keys; read/write access is governed by key possession
   *  (distribution + rotation, §13). See section 6.6. */
  defaultCreateKeyId?: string;

  /** Governs which databases tenant members may open/sync. TENANT-LEVEL ONLY —
   *  read solely from acl_defaultpolicy, never layered through a per-db policy.
   *  "open" (default) allows any valid database id. "directory-restricted"
   *  allows only "directory" (always implicit) and the ids in allowedDbIds; the
   *  tenant admin is exempt. See section 6.7. */
  databaseCreationPolicy?: "open" | "directory-restricted";

  /** The database ids permitted when databaseCreationPolicy is
   *  "directory-restricted". "directory" is always allowed and need not be
   *  listed; every other id (including "main") must appear explicitly. Ignored
   *  in "open" mode. Tenant-level only. See section 6.7. */
  allowedDbIds?: string[];

  /** Which language-model endpoints clients may send tenant data to (an AI
   *  assistant built into the client). TENANT-LEVEL ONLY, client-enforced.
   *  See section 6.9. */
  llm?: { allowedEndpoints?: string[]; defaultEndpoint?: string; denyUse?: boolean };

  /** The tenant's media gateway for calls (section 6.9a) and event gateway
   *  (section 6.9b). TENANT-LEVEL ONLY, client-read. */
  media?: { gatewayUrl?: string; mediaUrls?: string[] };
  events?: { gatewayUrl?: string };
}
```

**Two distinct "off" states — do not conflate them:**

- **No `acl_defaultpolicy` document exists** (the state of every brand-new tenant).
  Access control has never been enabled, so there is nothing to evaluate and all
  operations are allowed. This — not a field default — is why a new tenant has no
  checks. The implicit behavior is equivalent to all `deny*` set to `false` for the
  lifecycle operations and `true` for snapshot.
- **The document exists** (an admin has started configuring ACL). Now the document's
  fields govern enforcement, and any omitted field takes its stated default. In
  particular `disableAllAccessChecksAndPolicies` defaults to `false` here, because an
  admin who deliberately wrote a policy expects it to be enforced — defaulting it to
  `true` would silently bypass the very `deny*` flags they just set.

`disableAllAccessChecksAndPolicies` is the explicit master on/off switch for a tenant
that already has a policy. Setting it to `true` short-circuits the entire evaluation
algorithm (section 7), including standalone `deny` rules, which a baseline `deny*`
flip alone would **not** neutralize. Because the switch is just another revision of
the append-only `acl_defaultpolicy` document, the exact disabled window — and
therefore every entry whose trusted time falls inside it — stays fully auditable
through directory history and time travel.

### 6.2 Per-database policy (`acl_dbpolicy_<dbid>`)

Same shape as the default policy but scoped to one database. Layering order during
evaluation (section 7): tenant default → DB default → matching allow rules →
matching deny rules. Exception: `databaseCreationPolicy` / `allowedDbIds` are
tenant-level only and are ignored if set on a per-database policy (see section 6.7).

### 6.3 ACL rule (`acl_rule_<ruleId>`)

```ts
type RuleType =
  | "doc_create" | "doc_change" | "doc_delete"
  | "doc_undelete" | "doc_snapshot"
  | "doc_read"   // database-level read/sync gate (section 6.8); dbid-scoped, no withfields
  | "doc_read_all" // reads every document of a docReadScope "own" database (section 6.12); no withfields
  | "llm_use"    // may use an AI assistant with this tenant's data (section 6.9); dbid "*", no withfields
  | "llm_voice"; // may use the assistant's voice mode with this tenant's data (section 6.9); dbid "*", no withfields

type Operator =
  | "equals" | "notEquals"
  | "contains" | "containsAny" | "containsAll"
  | "exists" | "notExists"
  | "gt" | "gte" | "lt" | "lte"
  | "unchanged"            // field is deep-equal before and after the change
  | "memberOfFieldGroup";  // user is in the group named by a template + field value

/** Placeholders are resolved at evaluation time against the acting user.
 *  NOTE: there is deliberately NO "${now}" / wall-clock placeholder. ACL
 *  evaluation must be a pure, deterministic function of the entry plus directory
 *  state (see section 10); a wall-clock value would make replicas disagree. If a
 *  rule ever needs a notion of "current time", it must bind to the entry's trusted
 *  time (receivedAt) — richer time operators are deferred to future work. */
type Placeholder =
  | "${user.username}"   // acting user's canonical username
  | "${user.usernames}"  // canonical + name variants + groups (+ nested groups)
  | "${user.groups}";    // groups only

interface WithFieldClause {
  key: string;                                   // dot-path inside the document
  op: Operator;
  /** Not used by exists / notExists / unchanged. For memberOfFieldGroup: a
   *  group-name template containing "{value}" exactly once. */
  value?: string | number | boolean | string[] | Placeholder;

  /** Which document state the clause is evaluated against:
   *  - "before": the document as it currently exists, before the candidate change
   *              (authorization — "you must ALREADY satisfy this to change/delete").
   *  - "after":  the document with the candidate change applied
   *              (result constraint — "the creator must add themselves").
   *  Defaults are op-appropriate (see withfields semantics below):
   *  doc_create => "after" (no before state exists);
   *  doc_change / doc_delete / doc_undelete => "before".
   *  Not allowed on "unchanged", which always compares both states. */
  when?: "before" | "after";
}

interface AclRuleDoc {
  form: "accesscontrol";
  type: RuleType;
  ruleId: string;                 // stable; surfaced in AccessDecision.matchedRuleId
  description?: string;
  dbid: string | "*";             // "*" = all databases in the tenant
  withfields?: WithFieldClause[]; // presence makes the rule Tier 2 (client-only)
  users_hashes: string[];         // user + group hashes, plus reserved pseudo-tokens
  users_encrypted: string;        // targeted user and group names, encrypted with `default`
  action: "allow" | "deny";
}
```

**Reserved pseudo-tokens** (stored literally in `users_hashes`, they are not
secret): `$everyone` (all registered users), `$admin` (admin only), `$author` (the
original creator of the document being modified).

**`$author` — ownership rules.** `$author` is only meaningful on `doc_change`,
`doc_delete` and `doc_undelete` rules. It expresses the ownership model "only the
user who created a document may modify or delete it" (personal notes, comment
threads, drafts). It is **Tier 1 (server-enforceable)** and needs no extra
encrypted metadata, because the server resolves it from data it already has:

1. The document's `doc_create` entry carries the creator's `createdByPublicKey`
   (plaintext metadata).
2. The incoming change carries the signer's `createdByPublicKey`.
3. Grant documents (in `$publicinfos`) map both keys to a `username_hash`,
   including key arrays after rollover.

`$author` matches when the creator key and the signer key resolve to the **same
grant/user**. The alternative — storing an `owner` content field and matching it
with `("owner","equals","${user.username}")` — also works but is **Tier 2**
(client-only) and requires the app to maintain the field.

**`withfields` semantics**

- Each clause is evaluated against either the **before** state (the document as it
  currently exists, prior to the change) or the **after** state (the document with
  the candidate change applied), selected by the clause's `when` field.
- **Op-appropriate defaults**, because the two need opposite states:
  - `doc_change` / `doc_delete` / `doc_undelete` default to **before**. Authorization
    must look at the existing document: "only someone already listed in `myeditors`
    may change it". Evaluating *after* would be a security hole — a non-editor could
    add themselves to `myeditors` in the same change and authorize their own edit.
  - `doc_create` defaults to **after** (and cannot use `before`, since the document
    does not exist yet): "the creator must add themselves to `myeditors`".
- Computing each state:
  - **before** = read the current document as it stands (no change applied). During
    materialization this is the reconstructed state at the change's parents.
  - **after** = clone the document and apply the candidate change to the clone, then
    evaluate. (`Automerge.clone()` + `Automerge.loadIncremental()` are already used in
    `BaseMindooDB`, so no live-doc rollback is needed.) A rule may mix clauses with
    different `when` values (e.g. "must already be an editor" before + "must not
    remove yourself" after).
- `("myeditors", "containsAny", "${user.usernames}")` passes when the `myeditors`
  array shares any value with the acting user's resolved usernames list.
- Operators and placeholders are a **closed set**; an unknown operator or
  placeholder is a validation error at rule-creation time. No regex in v1.

**Operators**

`key` is a dot path into the document (`meta.owner`); a missing path segment
reads as "absent". Every operator except `unchanged` reads the field from the one
state selected by `when` (default as above); `unchanged` always compares both
states and rejects `when`. An operator that meets a value of the wrong type
(e.g. `gt` on a string) does not match — a deny rule then does not fire, an allow
rule does not grant.

| Operator | Passes when | `value` | Placeholders | Example |
|---|---|---|---|---|
| `equals` | the field is strictly equal (`===`) to `value` | string, number or boolean | `${user.username}` | `{ key: "owner", op: "equals", value: "${user.username}" }` |
| `notEquals` | the field is not strictly equal to `value` (also when the field is absent) | string, number or boolean | `${user.username}` | `{ key: "status", op: "notEquals", value: "archived" }` |
| `contains` | the field is an array that includes `value`, or a string that contains `value` as a substring | string, number or boolean | `${user.username}` | `{ key: "myeditors", op: "contains", value: "${user.username}" }` |
| `containsAny` | the field is an array that shares at least one element with `value` | string or string array | all three | `{ key: "myeditors", op: "containsAny", value: "${user.usernames}" }` |
| `containsAll` | the field is an array that includes every element of `value` | string or string array | all three | `{ key: "tags", op: "containsAll", value: ["approved", "public"] }` |
| `exists` | the field is present (any value, including `null`) | not used | — | `{ key: "approvedBy", op: "exists" }` |
| `notExists` | the field is absent | not used | — | `{ key: "lockedBy", op: "notExists" }` |
| `gt` / `gte` / `lt` / `lte` | the field and `value` are numbers and the comparison holds (`field > value`, …) | number | — | `{ key: "amount", op: "lte", value: 1000 }` |
| `unchanged` | the field is deep-equal in the before and the after state; absent on both sides counts as equal. On `doc_create` (no before state) it passes only when the field is absent after | not used | — | `{ key: "status", op: "unchanged" }` |
| `memberOfFieldGroup` | the field is a non-empty string, or an array of strings, and the acting user is a member of a group whose name is `value` with `{value}` replaced by one of those strings | template string with `{value}` exactly once | — | `{ key: "roomId", op: "memberOfFieldGroup", value: "roomapprovers-{value}", when: "before" }` |

Details:

- `${user.usernames}` and `${user.groups}` resolve to lists, so they only make
  sense with `containsAny` / `containsAll`. With `equals` or `contains` a list
  placeholder never matches, and with `notEquals` it always passes.
- `unchanged` compares deterministically: arrays are order-sensitive, objects
  compare by key and value regardless of key order, values of different types are
  never equal (`1` ≠ `"1"`, `null` ≠ absent). Its verdict needs both states; an
  evaluation path that cannot supply them (e.g. a prediction without a candidate
  document) fails closed — the clause does not pass.
- `memberOfFieldGroup` compares group names the way the directory stores them:
  NFKC-normalized and lowercased, on both sides. Group membership is the acting
  user's resolved `${user.groups}`, so nested groups count, and a group that lists
  the member `*` contains every registered user. A missing, empty or non-string
  field (and non-string array elements) never matches. The template is validated
  at rule-creation time: it must be a string, must not be a placeholder and must
  contain `{value}` exactly once.

**Example — room bookings.** Bookings live in database `rooms`; changes are denied
by default. The author of a booking may edit it, but not the decision fields; the
approvers of a room are the members of the directory group
`roomapprovers-<roomId>` (group names are stored lowercase, so the room ids in
`roomId` match case-insensitively) and may change anything, including the
decision:

```ts
await directory.setDatabaseAccessPolicy("rooms", { denyDocChange: true }, adminKey, adminPw);

// The author may change the booking, but not the decision.
await directory.createAccessRule({
  ruleId: "booking-author",
  type: "doc_change",
  dbid: "rooms",
  action: "allow",
  users_hashes: ["$author"],
  withfields: [
    { key: "status", op: "unchanged" },
    { key: "decidedBy", op: "unchanged" },
  ],
}, adminKey, adminPw);

// Approvers of the booked room may change anything. `when: "before"` reads the
// room from the existing booking, so moving a booking to another room needs an
// approver of the room it is in now.
await directory.createAccessRule({
  ruleId: "room-approvers",
  type: "doc_change",
  dbid: "rooms",
  action: "allow",
  users_hashes: ["$everyone"],
  withfields: [
    { key: "roomId", op: "memberOfFieldGroup", value: "roomapprovers-{value}", when: "before" },
  ],
}, adminKey, adminPw);

await directory.addUsersToGroup("roomapprovers-r1", ["CN=alice/O=acme"], adminKey, adminPw);
```

Alice may now approve bookings of room `r1`. The author of a booking may rename it,
but a change that sets `status` is quarantined on every honest client unless the
signer is an approver of the room.

### 6.4 Trusted witness (`acl_trustedwitness_<fingerprint>`)

```ts
interface TrustedWitnessDoc {
  form: "accesscontrol";
  type: "trustedwitness";
  witnessPublicKey: string;  // Ed25519 PEM
  serverUrl?: string;
}
```

`publishToServer()` adds the server as a witness when the tenant is published: it
reads the server's signing key (`signingPublicKey` in
`/.well-known/mindoodb-server-info`) and writes this document with the
administration key, which it takes from `adminSigningKey` / `adminPassword` or from
`systemAdminUser` when that is the tenant admin. Without an administration key it
only logs a warning; `skipTrustedWitness: true` skips the step on purpose. Witnesses
can also be added/removed manually via `MindooTenantDirectory` (section 9).
Rotation is "add the new witness doc, drop the old one".

Trust is evaluated at the receipt's `receivedAt` (`getTrustedWitnessKeysAt`), so a
witness must be in the directory **before** the server stamps the first entry. A
witness added later does not make earlier receipts trusted: with access control
switched on, those entries stay quarantined as "receipt from an untrusted witness
key".

### 6.5 Grants, groups, and revocation-by-key-removal

User registration and group membership reuse the existing directory documents, with
two refinements.

**Key arrays instead of separate revocation docs.** The grant document holds
**arrays** of the user's public keys:

```ts
// grantaccess document (form "useroperation")
{
  form: "useroperation",
  type: "grantaccess",
  username_hash: string,                 // see hashing note below
  user_details_encrypted: string,        // JSON user details
  user_details_encrypted_key: string,    // key id; defaults to "default"

  // Current form: one object per ACTIVE device, pairing its signing and
  // encryption keys and carrying an optional human-readable label (e.g. a date
  // or a note about the device type). The label is editable by the admin later.
  // This list holds active devices ONLY — a revoked device is moved to the
  // separate `revokedUserKeyPairs` list below — so any reader that treats
  // `userKeyPairs` as "the keys with access" is correct without understanding
  // revocation.
  userKeyPairs: Array<{
    signingPublicKey: string,
    encryptionPublicKey: string,
    label?: string,
    addedAt?: number,                    // trusted-time ms when the device was granted
  }>,

  // Retained revoked devices: a revoked device is moved here (not deleted) with
  // its `revokedAt` timestamp (trusted-time ms), so admin UIs can list "devices
  // with revoked access" and optionally restore them. Membership in this list —
  // not a per-entry flag — is what marks a device revoked. Revoked pairs are
  // EXCLUDED from `userKeyPairs` and the mirrored active-key arrays below, so the
  // server/auth never treat them as granting access. `addedAt` is retained so
  // admins can still see when the device was originally granted.
  revokedUserKeyPairs?: Array<{
    signingPublicKey: string,
    encryptionPublicKey: string,
    label?: string,
    addedAt?: number,
    revokedAt?: number,
  }>,

  // Mirrored legacy forms, kept in sync on every write so that older clients
  // (which predate userKeyPairs) keep working. These mirror only the ACTIVE
  // pairs:
  userSigningPublicKeys: string[],       // mirror of userKeyPairs[].signingPublicKey
  userEncryptionPublicKeys: string[],    // mirror of userKeyPairs[].encryptionPublicKey

  // Precomputed, $publicinfos-readable identity-hash bundle: the v1+v2 hashes of
  // every DN-hierarchy username variant (e.g. for "cn=alice/ou=ceo/o=acme":
  // self, "*/ou=ceo/o=acme", "*/o=acme", "*"), computed from the cleartext name
  // at grant time. Lets the server resolve wildcard/group targets (e.g. the
  // per-user revoked-key blacklist, §13.3) purely in hash space from the
  // authenticated device key, without ever seeing the
  // cleartext username. `identity_hashes_v` versions the variant-generation
  // algorithm (starts at 1); absent/0 means a legacy grant (exact-match only,
  // flagged for backfill).
  identity_hashes?: string[],
  identity_hashes_v?: number,

  // Remote-wipe directive: signing public keys whose device must delete the whole
  // local tenant (all local DBs incl. the directory DB) on next connect, after it
  // has synced the directory and discovered this directive (stolen device, departed
  // user). Explicit/opt-in: NOT implied by key removal. Self-contained copies of the
  // key values, NOT references into userKeyPairs.
  wipeRequestedForSigningKeys?: string[],

  // Device self-grant (userkeys.md §9.4): the person may vouch for their own
  // devices with this Ed25519 key (device certificates, userkeys.md §9.6), and
  // it may sign their User-Key generations.
  // The private half was generated on the person's device. Revoking sets
  // `revokedAt` and keeps the key, so what was signed before stays valid.
  // Granting also makes the person's unsigned User-Key generations stop
  // counting from `grantedAt` (userkeys.md §9.3).
  deviceSelfGrant?: {
    signingPublicKey: string,
    grantedAt: number,
    revokedAt?: number,
  },
}
```

Because the grant doc is an admin-signed CRDT, the admin **edits `userKeyPairs`**
instead of writing separate revocation documents:

- **Add a key pair** → key rollover or a new device (a returning user can re-run
  the join-request flow with a freshly generated key pair; the admin appends the
  new pair, optionally with a label). This is the v1 answer to per-user key
  rollover.
- **Set/clear a label** → annotate a device (`setKeyPairLabel`), identified by
  its signing public key.
- **Revoke a key pair** → move that device's pair from `userKeyPairs` into
  `revokedUserKeyPairs` with a `revokedAt` timestamp (identified by signing key).
  The pair is **retained** on the grant doc (for the admin "devices with revoked
  access" list) but excluded from the active key arrays, so the server stops
  accepting it.
- **Restore a key pair** → move the pair back from `revokedUserKeyPairs` into
  `userKeyPairs` (dropping its `revokedAt` and any pending wipe flag).
- **Revoke all key pairs** → fully revoke the user (no active pairs remain);
  they can rejoin later with new keys.
- **Grant or revoke device self-grant** → `setDeviceSelfGrant(username, key | null)`
  writes `deviceSelfGrant` (userkeys.md §9.4); `approveJoinRequest` does the same
  for a new person with `allowDeviceSelfGrant: true`. Devices the person then
  certifies (userkeys.md §9.6) are not added to `userKeyPairs`; every reader
  resolves them through `resolveSignerToGrant`. Revoking or wiping one works
  like for a listed device: `updateUserGrant` puts its key into
  `revokedUserKeyPairs` or `wipeRequestedForSigningKeys`.
- **Batch edit** → `updateUserGrant` applies a whole staged diff in one
  admin-signed change: rewrite user details, recompute `identity_hashes`, set
  per-device labels, revoke/restore devices, set the remote-wipe set, and
  grant or revoke device self-grant (`deviceSelfGrant`). This
  backs the admin "Manage user" dialog's single Save and is the per-user
  `identity_hashes` backfill trigger.

> **Compatibility.** Active devices are read most-specific first: (1)
> `userKeyPairs`; (2) the parallel `userSigningPublicKeys` /
> `userEncryptionPublicKeys` arrays; (3) the oldest scalar `userSigningPublicKey`
> / `userEncryptionPublicKey`. Revoked devices are read from
> `revokedUserKeyPairs`. A present-but-**empty** higher form is authoritative —
> an empty `userKeyPairs` (and the mirrored empty arrays) is exactly how a grant
> with no active devices is represented, so a leftover lower form must never
> resurrect access. New writes always emit both `userKeyPairs` and
> `revokedUserKeyPairs` and keep the parallel arrays/scalars mirrored (active
> pairs only). The old standalone `revokeaccess` document model has been
> **removed**: revocation is now performed by moving the pair into
> `revokedUserKeyPairs` (with `revokedAt`) on the grant document — the pair is
> retained for admin display but dropped from the active arrays the server reads.

**Remote wipe (`wipeRequestedForSigningKeys`).** To handle a stolen device or a
departed employee, the admin can list **signing public keys** whose device must drop
its local copy of the tenant the next time it connects. The signing key is the right
identifier because it is the per-device identity already present on every store entry
(`createdByPublicKey`) and the key the device presents during sync — the encryption
(RSA-OAEP) key is about decrypting key material, not identity, so it is a poor wipe
target. Targeting by signing key wipes exactly one device and leaves the user's other
devices intact; list several keys to wipe several devices.

**Letting a wiped device in again.** `registerUser` and `approveJoinRequest` drop
the wipe directive for the device they admit, on all grants of the person; the
directives for the person's other devices stay. Without that, the directive of the
earlier removal would delete the tenant right after the device joined again.
Until it is admitted, `/device/discover` does not name the tenant to a person without any active device or to a
wipe-targeted device, so a device that waits for its admission does not join early
and wipe itself.

The wipe is an **explicit, opt-in directive** — it is deliberately **not** triggered
automatically when a signing key disappears from `userSigningPublicKeys`. Revocation
(removing keys) and wipe (this field) are independent: an admin can revoke without
wiping (e.g. re-provisioning a device) or wipe without revoking, and must set this
field on purpose for any data to be destroyed.

Three properties are essential:

- **A wipe hits every installation with that key.** A device is its key pair, not
  its hardware. A restored backup, a paper recovery or an exported identity carries
  the same signing key, so the wipe — like revocation — hits the original and every
  copy alike. Individual copies cannot be told apart (userkeys.md §9.5).
- **Self-contained key values.** The wipe list stores the actual signing public key,
  not a reference into `userSigningPublicKeys`. Revocation removes keys from those
  arrays, so a reference would vanish exactly when it is needed; a copied value
  survives.
- **The directive is delivered without exposing the rest of the directory.** Rather
  than letting a wipe-targeted (and likely revoked) device pull the whole **directory
  database**, the **sync protocol returns only the admin-signed grant document** that
  carries `wipeRequestedForSigningKeys` — and no other directory data. The client
  **verifies the admin signature** on that document (so it knows the directive is
  genuine and was not injected by the server), confirms its **own signing key** is
  listed, and then deletes **all local databases for that tenant, including the
  directory database itself** — removing the entire local tenant from the device.
  (There is no need to wipe data databases selectively; once the directive is read,
  the tenant goes away as a unit.) Because only the signed grant document is served,
  revocation does not leak ongoing directory metadata to the targeted/revoked key.
  Only that tenant is removed; other tenants on the same device (Haven is
  multi-tenant) are untouched.
- **Best-effort.** A device kept permanently offline can never be reached, consistent
  with the revocation trade-offs in the README and the limitations section. The wipe
  is also idempotent: once the local tenant is gone there is nothing left to delete.

**What a revoked device sees.** Opening a database on a device whose signing key is
kept on the person's grant only as a revoked pair, or is wipe-targeted, throws
`DeviceAccessRevokedError` (`isDeviceAccessRevokedError()` also recognises it after
a network hop, by its `"Device access revoked"` message prefix). Its
`wipeRequested` flag says whether a wipe directive is pending. A device that was
never granted keeps the "does not have tenant access yet" error, so apps can tell
the user that access was taken away instead of asking them to request it. The
sync server does the same: a revoked device that is not wipe-targeted cannot sign
in, and its challenge is refused with a `USER_REVOKED` error whose message starts
with `"Device access revoked"` (the directory reports such keys in the optional
`revoked` list of `getUserSigningKeyUniverse`). Apps
apply the directive with `tenant.checkAndApplyRemoteWipe()` after a directory sync
(or `tenant.wipeLocalTenant(dbIds)` to also clear databases this tenant object has
not opened).

**Username hashing (backward compatible).** Today usernames are hashed as unsalted
`SHA-256(lowercase(canonicalUsername))` (hex). Going forward we add a tenant salt:

```
hashV2 = SHA-256(tenantId + "/" + lowercase(canonicalUsername))   // hex
```

Lookups must match against **both** the legacy unsalted hash and `hashV2` so that
pre-existing directory data keeps working; new documents write `hashV2`. Record the
hash version on the document (e.g. `username_hash_v: 1 | 2`) to avoid ambiguity.

**Group mail addresses.** A group can carry a mail address, which makes it a
distribution list for the mail gateway (MindooMail): `setGroupMailAddress(groupName,
address | null, adminKey, adminPassword)`, `getGroupMailAddress(groupName)`,
`listGroupMailAddresses()`. The address is stored on the group document as
`mail_encrypted`, encrypted with the tenant `default` key like the member names, so
members read it and the sync server does not. It carries no rights; who receives
mail for it is decided by whoever expands the group's members (Haven writes the
expanded list into the gateway's sealed configuration).

### 6.6 Default create key (`defaultCreateKeyId`)

A policy may also set a single `defaultCreateKeyId`: the `decryptionKeyId` a
`doc_create` uses when the caller does not pass one. It replaces the historical
hardcoded `"default"` fallback, so `createDocument()` (no key) under a policy
that sets `defaultCreateKeyId: "projkey"` creates the document under `projkey`.

This is a **client-side create-time convenience, not a security control**. The
sync server never selects keys; read/write access is governed by key possession
(§13). The resolution order at create time is:

1. the caller's explicit `decryptionKeyId`, else
2. the effective policy's `defaultCreateKeyId` for the database, else
3. the literal `"default"`.

**Where to set it (tenant-wide or a single database).** The default key can be
configured at either scope, on the same policy documents as every other field:

- **Tenant-wide** — applies to every database that has no per-db default:

  ```ts
  await directory.setDefaultAccessPolicy(
    { defaultCreateKeyId: "tenantkey" },
    adminPrivateKey, adminPassword,
  );
  ```

- **A single database** — applies only to `dbid`:

  ```ts
  await directory.setDatabaseAccessPolicy(
    "crm",
    { defaultCreateKeyId: "crmkey" },
    adminPrivateKey, adminPassword,
  );
  ```

**Layering.** Like every policy field, a per-database `defaultCreateKeyId` fully
overrides the tenant default's for that database (it is not merged). So a tenant
can set a tenant-wide default and let individual databases opt into their own.

### 6.7 Directory-restricted database policy (`databaseCreationPolicy` / `allowedDbIds`)

By default any tenant member may open — and therefore implicitly create — a
database with any syntactically valid id, which is convenient for experimentation
but undesirable in a locked-down enterprise tenant. The tenant default policy can
switch this off with two **tenant-level** fields on `acl_defaultpolicy`:

- `databaseCreationPolicy: "open" | "directory-restricted"` — defaults to
  `"open"` (today's behavior).
- `allowedDbIds: string[]` — the databases permitted in restricted mode.

In `"directory-restricted"` mode only the `"directory"` database (always
implicitly allowed, since every participant must sync it to evaluate access
control at all) and the ids listed in `allowedDbIds` may be opened or synced.
Every other id must be listed explicitly. The tenant
**admin is exempt** and may open/sync any id.

Unlike most policy fields, these fields are **never** layered through a per-db
`acl_dbpolicy_<dbid>` document (a per-db restriction would be circular — you would
have to be allowed into the database to read its own gate). They are read only
from the tenant `acl_defaultpolicy`, which is `$publicinfos`-encrypted, so the
sync server can evaluate them without the tenant key — no new sync plumbing.

**Enforcement points (defense in depth):**

1. **Client open path** — `MindooTenant.openDB` (via
   `assertCurrentUserCanOpenDB`) rejects opening a non-allowed database for a
   granted, non-admin user. Reading the policy opens `"directory"`, which is
   short-circuited before the check, so there is no recursion.
2. **Server sync choke point** — every authenticated sync operation (reads and
   writes) passes through `ServerNetworkContentAddressedStore`; a non-allowed
   database is rejected with `NetworkError(ACCESS_DENIED)`. Admin bypass is
   resolved from the request principal's device signing key against the
   administration key. The `"directory"` store is never gated.
3. **Haven UI** — the open/add dialogs render a strict dropdown of `allowedDbIds`
   in restricted mode instead of free-text input.

**Validation & history.** `setDefaultAccessPolicy` validates the enum and that
every `allowedDbIds` entry is a valid database id. Like every policy field, the
restriction is just another append-only revision of `acl_defaultpolicy`, so
tightening or relaxing the allowlist is fully auditable through directory history.

**Backward compatibility.** Tenants with no `acl_defaultpolicy`, or whose policy
omits these fields, behave exactly as before (`"open"`). Local "play" tenants
created by users carry no restrictive policy, so they remain the intended escape
hatch for ad-hoc data.

**Out of scope: peer replication.** A trusted peer syncing on a peer token is
not gated by this policy, and that is deliberate rather than a gap. The policy
answers "which databases may this *person* open"; a mirror is not a person and
holds no key to any of it. Gating it would not withhold anything from a reader,
it would only produce a silently incomplete replica. What bounds a peer is trust
itself: it must be in `trusted-servers.json`, and every entry it pushes is
validated exactly as a client's would be. See
[network-sync-protocol.md §5.10](network-sync-protocol.md).

### 6.8 Database read/sync access (`denyDocRead` + `doc_read` rules)

§6.7 decides *which database ids exist* tenant-wide. This section decides *who*
may open and sync a given database. It is **not** about decryption key ids
(what a user can decrypt is still governed by key possession, §13) — it is a
membership gate: which users and groups may read/sync a database at all.

It reuses the ordinary policy + rule machinery, so it behaves exactly like the
write side:

- **Default policy.** `denyDocRead` on `acl_defaultpolicy` (and, layered per-db,
  on `acl_dbpolicy_<dbid>`) sets the baseline. It defaults to `false` (reading
  open), so existing tenants are unaffected until an admin opts in to
  default-deny.
- **Rules.** A `doc_read` rule (`acl_rule_<ruleId>`, `action: "allow" | "deny"`,
  `dbid`, `users_hashes` + groups + `$everyone`) grants or revokes read access to
  specific users/groups. `doc_read` is a database-level decision, so its rules
  are always Tier 1 and **may not** carry `withfields` (rejected at authoring).
  `deny` overrides `allow` like everywhere else.

**Read is the master per-database gate, so it also gates writes.** Because the
check sits in front of *every* sync operation for a database, a user denied read
access can neither pull nor push it — which means they cannot create data in it
either. This is intentional: a user who could write but not read would create
documents they can never see. So **read access is required to create data**, and
no separate coupling is needed — the read gate is simply the precondition for
all sync on that database; write rules (§6.3) then apply on top for users who
pass it. The one deliberate exception is the deposit right (§6.10): a writer
that may *only* add documents sealed to other people, such as a mail gateway.

**Enforcement points (defense in depth)** — the same two choke points as §6.7,
plus the admin/`"directory"` exemptions:

1. **Client open path** — `MindooTenant.openDB` (via `assertCurrentUserCanOpenDB`
   → `MindooTenantDirectory.canReadDatabase`) refuses to open a database the
   current user has no read access to. `"directory"` and the tenant admin are
   exempt.
2. **Server sync choke point** — the database-open gate
   (`evaluateDbAccessForSigningKey`, the same hook §6.7 uses) additionally
   evaluates `doc_read` for the request principal's signing key and rejects
   serving *and* accepting pushes when it denies. Evaluated server-side at
   acceptance time (Tier 1) from the `$publicinfos`-readable policy/rules — no
   tenant key, no new plumbing. The `"directory"` store is never gated; the admin
   is exempt.

The §6.7 database-id allowlist and the §6.8 read gate are **orthogonal**: a
database must clear *both* — the id must be permitted, and the user must have
read access to it.

### 6.9 Language-model endpoints (`llm`)

Clients with a built-in AI assistant (Haven's) send what the assistant reads —
messages, page context, document content returned by tools — to a language
model the user configures. A tenant admin can restrict where that may go with a
**tenant-level** block on `acl_defaultpolicy`:

```ts
llm?: {
  /** Endpoint patterns clients may use: a whole URL, `*` as the only wildcard,
   *  case-insensitive, matched against the endpoint's base URL
   *  (e.g. "https://api.openai.com/v1"). ["*"] allows any; [] allows none;
   *  absent allows any. */
  allowedEndpoints?: string[];
  /** Endpoint clients should suggest: http(s), no credentials/query/fragment. */
  defaultEndpoint?: string;
  /** Baseline for llm_use rules: true = members may not use the assistant with
   *  this tenant's data unless an llm_use allow rule matches them. */
  denyUse?: boolean;
  /** The assistant's voice mode (realtime voice models), see below. */
  voice?: {
    /** Provider kinds, e.g. "openai-live", "gemini-live", "gemini-duplex",
     *  "local". [] switches voice off; absent allows any. */
    allowedProviders?: string[];
    /** Endpoint patterns for voice models (same syntax as allowedEndpoints);
     *  absent = llm.allowedEndpoints applies to them too. */
    allowedEndpoints?: string[];
    /** Where speech may be processed: region tokens ("eu", "us", "local").
     *  Absent allows any. */
    allowedRegions?: string[];
    /** Only local speech processing; no cloud voice model. */
    localOnly?: boolean;
    /** Baseline for llm_voice rules (like denyUse for llm_use). */
    denyUse?: boolean;
  };
}
```

- **Read** with `MindooTenantDirectory.getLlmEndpointPolicy()`, which returns
  the block at the directory head, or `null` when there is no default policy or
  no `llm` block. The directory only accepts admin-signed entries, so the result
  is what the admin wrote.
- **Independent of the master switch**: like `requireMetadataSignatureSince`,
  the block applies even while `disableAllAccessChecksAndPolicies` is on. That
  switch turns off access *checks*, and new tenants are created with it on (only
  the storage-format floor active), so following it would make `llm` inert.
- **Write** with `setDefaultAccessPolicy({ llm })`. The block is replaced as a
  whole; `{ llm: {} }` lifts a restriction again. `setDefaultAccessPolicy`
  validates it (`validateLlmEndpointPolicy`); `setDatabaseAccessPolicy` rejects
  `llm`, since it is never layered per-db.
- **Enforcement is the client's job**: the client decides where it sends data,
  so the sync server does not interpret this block. A client whose user belongs
  to several tenants should require an endpoint to be allowed by every tenant
  that sets `allowedEndpoints` (Haven does).
- **Backward compatibility**: absent means unrestricted, so existing tenants and
  older clients are unaffected; older clients simply ignore the field.

**Who may use the assistant (`llm_use`).** The endpoint list says *where* data
may go; `denyUse` plus `llm_use` rules say *who* may send this tenant's data to
a language model at all. It follows the same pattern as the database read gate
(§6.8):

- **Baseline** `llm.denyUse` (default `false`). With `true`, members are denied
  unless an `llm_use` allow rule matches them.
- **Rules** are ordinary `acl_rule_<ruleId>` documents with `type: "llm_use"`,
  `action: "allow" | "deny"` and `users_hashes` (users, groups incl. nested,
  DN wildcards, `$everyone`). `dbid` must be `"*"` and `withfields` is rejected,
  because the decision is about the tenant, not a database or its content.
  Deny overrides allow, and rules apply even without a default policy.
- **Read** with `MindooTenantDirectory.canUseLlm()`, which evaluates the current
  user at the directory head (`evaluateLlmUse`). The tenant admin is always
  allowed. Like the endpoint list it ignores the master switch.
- **Scope is this tenant's data.** A client that is denied for one tenant must
  send none of that tenant's data to a model, but may keep using the assistant
  with the data of other tenants the user belongs to (for example a private
  tenant). A typical setup is `{ llm: { denyUse: true } }` plus one allow rule
  for a group such as `ai-users`.
- **Client-enforced**, like the rest of the block: a modified client can ignore
  it. Older clients ignore unknown rule types, so they do not apply it either.
- **In Haven** a denied tenant disappears from every agent, the built-in
  assistant as well as WebMCP and Haven Desktop agents: it is left out of the
  tenant list and sync tools, apps whose mappings touch it are hidden together
  with their tools, context and embedded components, and its workspace tiles
  are listed as `hidden`. A tenant counts as allowed only once its policy has
  been read. The built-in assistant starts a conversation over when a tenant
  whose data it may already hold forbids agents.

**Voice mode (`llm.voice`, `llm_voice`).** Talking to the assistant sends the
user's voice, not only text, to a realtime voice model (OpenAI GPT-Live, Gemini
Live …), often of another provider than the chat model. The `voice` part lets an
admin decide that separately:

- `allowedProviders`: the provider kinds a client may use (lowercase letters,
  digits and `-`). `[]` switches the voice mode off for this tenant's data.
- `allowedEndpoints`: endpoint patterns for voice models; without it, the
  general `allowedEndpoints` apply to voice endpoints too.
- `allowedRegions`: region tokens (2–12 lowercase letters) such as `"eu"`. A
  client sends speech only to an endpoint it can attribute to one of them, for
  example OpenAI's EU data-residency host for `"eu"`; one it cannot attribute
  counts as not allowed. `"local"` stands for this device and the local network.
- `localOnly`: only local speech processing (local recognition and synthesis),
  no cloud voice model.
- **Who** may use the voice mode: `llm_voice` rules over the baseline
  `voice.denyUse`, exactly like `llm_use` (tenant-wide, no `withfields`, deny
  overrides allow, admin exempt). It comes on top of `llm_use`: a user who may
  not use the assistant may not talk to it either. Read with
  `MindooTenantDirectory.canUseVoice()` (`evaluateLlmVoice`).
- Validated with `validateLlmVoicePolicy` as part of `validateLlmEndpointPolicy`;
  read leniently (malformed entries dropped). Client-enforced like the rest of
  the block; older clients ignore it, older MindooDB versions refuse to write it
  (unknown field `llm.voice`).

### 6.9a Media gateway for calls (`media`)

A tenant can name the **media gateway** its members' clients use for calls. The
gateway is a service that has joined the tenant with `$publicinfos` only (like a
mail bridge) and hands out short-lived access tokens for a media server to
members who may read the chat a call belongs to. Naming it in the directory
means members do not have to enter an address, and a client knows exactly which
two services an app needs to reach for a call.

```ts
media?: {
  gatewayUrl?: string;   // e.g. "https://calls.example.com"
  mediaUrls?: string[];  // e.g. ["wss://media.example.com"]
}
```

- **Tenant-level only**, read from `acl_defaultpolicy`, like `llm`.
- **Origins only.** `gatewayUrl` is an `https` origin, `mediaUrls` are `wss` or
  `https` origins (`http`/`ws` are accepted on a loopback host for local
  development). No path, credentials, query or fragment, and no wildcard: the
  values are meant to be used as a network allowlist, so `wss://*.example.com`
  is refused. At most 10 media origins. `mediaUrls` needs a `gatewayUrl`.
- **Read** with `MindooTenantDirectory.getMediaGatewayPolicy()`. It returns
  `null` when the tenant names no gateway, and leaves out entries that are not
  valid origins, so a value written past another client's validation cannot
  widen what a reader allows. Like `llm` it ignores the master switch.
- **Write** with `setDefaultAccessPolicy({ media })`. The block is replaced as a
  whole; `{ media: {} }` clears it. `setDatabaseAccessPolicy` rejects `media`.
- **Not interpreted by the sync server.** The directory only accepts
  admin-signed entries, so a client can trust that an admin chose the gateway.
  What the gateway may see is decided by its own membership, not by this block.
- **Backward compatibility**: absent means "none named". Older clients ignore
  the field.

### 6.9b Event gateway (`events`)

A tenant can name the **event gateway** an events app (Mindoo Events) works
with: the service that publishes event websites, takes registrations and sends
participant mail. Like the media gateway it is a member of the tenant that
joined with `$publicinfos` only; the keys of the website and operations
databases reach it through key distribution (§13.6).

```ts
events?: {
  gatewayUrl?: string;   // e.g. "https://eventgw1.example.com"
  eventsUrl?: string;    // the Mindoo Events website, e.g. "https://e-acme.eventgw1.example.com"
  bookingUrl?: string;   // the Mindoo Booking website, e.g. "https://booking.acme.org"
}
```

- **Tenant-level only**, read from `acl_defaultpolicy`, like `media`.
- **Origin only**, for all three: `https`, or `http` on a loopback host
  (`localhost`, `127.0.0.1`, `[::1]`) or on a `*.localhost` name, with no path,
  credentials, query, fragment or wildcard. `*.localhost` names resolve to the
  loopback address and serve local test gateways: an admin host such as
  `http://gw.localhost:4780` for `gatewayUrl`, the fixed site names
  `http://e-<tenantId>.localhost:4780` for `eventsUrl` / `bookingUrl`.
  `isValidEventGatewayUrl()` checks `gatewayUrl`, `isValidEventSiteUrl()` the
  two site addresses (today the same rule). The media gateway (§6.9a) keeps
  `http` on exact loopback hosts only.
- **`eventsUrl` / `bookingUrl`** are the addresses apps link to ("Open", "Copy
  link", QR codes) for the tenant's Events and Booking websites: the fixed names
  a shared gateway gives every tenant (`e-<tenantId>.<base host>`,
  `b-<tenantId>.<base host>`), or an own domain behind a reverse proxy. Both are
  optional and need `gatewayUrl`; without them apps compute the fixed names.
  Tenant admin clients write the effective address here (an own domain, or the
  fixed name) and the same own domain as `publicUrl` into the gateway's sealed
  configuration, which the gateway uses for links in mails.
  Booking shares this block ("event and booking gateway").
- **Read** with `MindooTenantDirectory.getEventGatewayPolicy()`: `null` when
  the tenant names no gateway or `gatewayUrl` is not a valid origin; an invalid
  `eventsUrl` or `bookingUrl` is left out. It ignores the master switch.
- **Write** with `setDefaultAccessPolicy({ events })`. The block is replaced as
  a whole; `{ events: {} }` clears it. `setDatabaseAccessPolicy` rejects it.
- **Not interpreted by the sync server**, and it grants the gateway nothing:
  what it may read is decided by the keys distributed to it.

### 6.10 Deposit without read access (`doc_deposit`)

Some writers should be able to add data to a database they must never read. A
mail gateway is the example this was built for: it receives a message for Jane,
stores it as a document sealed to Jane, and must not be able to read Jane's
mailbox, neither that message nor anything else in it. §6.8 alone cannot
express that, because there the read gate is also the write gate.

A **`doc_deposit` rule** grants exactly this:

```ts
await directory.createAccessRule({
  ruleId: "gateway_deposits_mail",
  type: "doc_deposit",
  dbid: "mmail_*",          // exact id, "*" or a prefix pattern
  action: "allow",
  usernames: ["cn=mail-gateway/o=acme"],
  maxRecipients: 1,         // optional, 1..100, default 1
  docIdPrefixes: ["memo_"], // optional: allowed document ids (absent/empty: any)
}, adminKey, adminPassword);
```

Example, a **proposal box**: members may drop proposals into a database they
cannot read, and only proposals, no other kind of document:

```ts
await directory.setDatabaseAccessPolicy("proposals", { denyDocRead: true }, adminKey, adminPassword);
await directory.createAccessRule({
  ruleId: "everyone_proposes",
  type: "doc_deposit",
  dbid: "proposals",
  action: "allow",
  users_hashes: ["$everyone"],
  docIdPrefixes: ["proposal_"],   // createDocument({ idPrefix: "proposal", recipients: [board] })
}, adminKey, adminPassword);
```

- **Only explicit allow rules grant it.** There is no baseline flag; without an
  allow rule the right does not exist, and a matching deny rule wins as usual.
  `withfields` is rejected (the decision is about the database, Tier 1 only).
- **`dbid` may be a prefix pattern** (`"mmail_*"`), so one rule covers a family
  of per-person databases. So may `doc_read` rules (`"mbusy_*"`, §6.11
  free/busy); other rule types keep exact ids and `"*"`.
- **`docIdPrefixes` fixes what a depositor may create.** With the field set,
  every deposited entry (create and attachment chunks) must belong to a
  document id that starts with one of the prefixes, otherwise it is refused as
  `policy`. The owner's own documents use other prefixes (events, settings,
  folders), so a depositor can never plant one of those. Absent or empty: any
  id.
- **It only matters where read is denied.** A user who passes the read gate
  syncs normally and the deposit rule is not consulted. So it takes effect on
  databases with `denyDocRead` (per database or tenant-wide) whose `doc_read`
  rules do not include the depositor. The §6.7 id allowlist applies to
  depositors as well.

**What the server lets a depositor do.** The database-open gate reports one of
three modes (`evaluateDbAccessModeForSigningKey`): `read`, `deposit` or `none`.
A depositor may call only what a push needs: `putEntries`, the existence check
`hasEntries`, and the capability probe. Pull, change feeds, entry and
attachment reads, id listings and the bloom summary are all refused, on the
document store and on the attachment store.

Within `putEntries` the server accepts from a depositor only:

| Entry | Condition |
|---|---|
| `doc_create` | `decryptionKeyId` is `$sealed:<docId>`; the entry carries a recipient block with 1..`maxRecipients` wraps; it is signed by the depositing device; the store does not hold `docId` yet; `docId` matches `docIdPrefixes` when set |
| `attachment_chunk` | on the attachment store, under `$sealed:<docId>`, signed by the depositing device; `docId` matches `docIdPrefixes` when set |

Everything else is refused as `policy`: `doc_change`, `doc_delete`,
`doc_undelete`, `doc_snapshot`, and any entry under a named key. A
`doc_create` for an id the store already holds is refused with the rejection
class **`exists`**, which a depositor reads as "already delivered": a retried
delivery from a device that lost its local copy cannot file a second document.
The deposit check replaces Tier 1 for the depositor's entries (the deposit
rule is what authorizes them); the signature, trust, revocation and purge
checks run as for everyone.

**On the client** `openDB` lets a depositor open such a database although
`canReadDatabase` is false (`canDepositDatabase`). Writing works locally; the
document is created with `recipients` and `recipientOptions.includeSelf:
false`, and attachments go into the create entry (`createDocument({
attachments })`), since the depositor cannot change the document afterwards.
`pushChangesTo` works unchanged: the refused bloom summary makes it fall back
to `hasEntries`.

**What the readers check.** Readers decrypt a deposited document through the
wraps addressed to them, like any sealed document (docs/userkeys.md §6). A
wrap they cannot open, or a document sealed to someone else, leaves the
document inaccessible, never an error, so a depositor cannot break a mailbox by
sealing to the wrong person.

**Limits.** The server can count wraps but cannot see whom they address (the
recipient list is encrypted). A depositor could therefore seal a document to
another tenant member and drop it into Jane's database; Jane would not see it,
the other member would only see it if they could read that database. Binding
deposits to the database owner needs the server to know the owner's key
fingerprint, for instance from the grant (`$publicinfos`), and a `$recipient`
condition on the rule. That is noted as an option (§15), not implemented.
A depositor also learns whether an id it guesses exists (`exists`, `hasEntries`);
document ids it picks itself are the intended use. Like the other write rules,
Configured `doc_deposit` rules belong to the Enterprise access-control layer;
the deposit right into personal databases (§6.11) does not.

### 6.11 Personal databases (`<prefix><grantDocId>`, built in)

Some databases belong to one person by their name. MindooMail keeps each
person's mailbox in `mmail_<grantDocId>`, where `grantDocId` is the id of that
person's `grantaccess` document (Haven fills it in as
`mmail_${user.persondocid}`). For those databases MindooDB has a **built-in
rule**, like the `directory` and `userdirectory` invariants: it holds without
any configured policy and even while the master switch is on.

| Who | May |
|---|---|
| a device on the grant `<grantDocId>` (every device of the owner) | open, pull, push, as usual |
| an identity whose grant lists the prefix in `accessPrefixes` | open, pull, push in **every** person's database with that prefix (a service such as the mail gateway serving each outbox) |
| an identity whose grant lists the prefix in `depositPrefixes` | deposit only (§6.10 semantics, at most one recipient wrap per document; document ids: see below) |
| the tenant admin | open, pull, push (exempt, see below); in `mbusy_` open and pull only (read-only, see "Free/busy") |
| everyone else | nothing; the server refuses every sync call, the client refuses to open |

- **Prefixes.** Built in: `mmail_` (MindooMail's mailbox; the mail gateway
  deposits incoming mail), `mmailout_` (MindooMail's outbox; the person
  writes outgoing mail sealed to themselves and the gateway, the gateway reads
  it with `accessPrefixes`, sends it and answers with status documents),
  `mbusy_` (free/busy, readable by other members, see below), `mcal_` (the
  calendar; depositors deliver invitation requests, `cinv_` ids) and `mcon_`
  (contacts; nobody deposits), `mshare_` (things the person shares with
  guests outside the tenant; a read guest ticket opens one document there,
  §6.14), `mshelf_` (Haven's shelf: files and texts the person puts aside
  to take into another app on any of their devices; taken-off and expired
  items are removed with a purge request; nobody deposits) and `majob_`
  (background jobs of Haven's built-in assistant with the worker's
  transcript, so a job can be followed and resumed on another device;
  deleted jobs are removed with a purge request; nobody deposits)
  (`BUILTIN_PERSONAL_DATABASE_PREFIXES`). The
  tenant default policy can add more with `personalDatabasePrefixes`
  (`["notes_"]`); adding one only ever makes databases more private. A prefix
  is lowercase letters and digits ending in `_`.
- **Owner resolution is Tier 1.** Grants are `$publicinfos`-readable, so the
  server looks up the grant by id and compares its active device keys with the
  caller's signing key. A database id whose remainder is not a grant id is open
  to the admin only.
- **Deposit and access rights** are part of the service's grant:
  `depositPrefixes: ["mmail_"]`, `accessPrefixes: ["mmailout_"]`, admin-signed.
  The admin sets them when approving the gateway's join request
  (`approveJoinRequest({ ..., depositPrefixes: ["mmail_"], accessPrefixes: ["mmailout_"] })`)
  or later with `directory.setGrantPersonalDatabaseRights(username, { depositPrefixes, accessPrefixes }, …)`;
  an empty list takes a right away.
- **Deposited documents are messages.** In `mmail_` a depositor may only
  create documents whose id starts with `memo_` (MindooMail's message id
  prefix; `BUILTIN_PERSONAL_DEPOSIT_DOC_ID_PREFIXES`), in `mcal_` only
  invitation requests (`cinv_`). Everything else in a
  mailbox (events, status, folders, settings) therefore is always the owner's
  own, and a client can rely on that without checking authors. The grant can
  set other prefixes per database prefix:
  `setGrantPersonalDatabaseRights(username, { depositDocIdPrefixes: { mmail_: ["memo_"] } }, …)`
  (an empty list allows any id). `accessPrefixes` is the stronger right
  (it can read everything in those databases that is sealed to it, and write
  there), so grant it only to the service that needs it. Admin UIs should show it as its own decision ("this identity
  may deliver into every person's mailbox"), not as part of the key choice.
- **One named database.** `depositDatabases` on a grant lets an identity
  deposit into single personal databases only, with the document-id prefixes
  named per database:
  `setGrantPersonalDatabaseRights(gateway, { depositDatabases: { "mmail_<grantDocId>": ["evdraft_"] } }, …)`.
  Mindoo Events uses it for "send manually": the event gateway puts finished
  mails as drafts (`evdraft_`) into the mailbox of the person who sends them,
  and can neither read them back nor reach anyone else's mailbox. Prefixes
  are required here; an empty list takes that database's right away. It does
  not depend on the tenant's `internalMail` setting. Which folder a deposited
  document shows in is the reading client's decision (the server cannot see
  the sealed fields): it goes by document-id prefix and signer, never by
  fields inside the deposit.
- **A configured policy tightens, never loosens.** The built-in rule decides
  first; for the owner, the configured read gate (§6.8) still applies on top,
  and for a depositor a matching `doc_deposit` **deny** rule wins. A `doc_read`
  or `doc_deposit` **allow** rule cannot open someone else's personal database
  (except where a tenant setting says so: `internalMail: "rules"` and
  `freeBusy: "rules"`, below).
- **The admin is exempt**, as everywhere in the read gate: tenant-wide backup,
  export and purge keep working, and the content stays sealed to the owner
  (MindooMail seals every document to its user), so the admin syncs ciphertext
  and metadata (document count, sizes, timing) but cannot read mail. A tenant
  that wants the admin out as well needs a further, not yet implemented switch.

**Edition: Community, not Enterprise.** Like the `directory` and
`userdirectory` invariants, this rule is part of the open core and holds on
every server and tenant, Community Edition included: it needs no policy, no
license and no Enterprise access-control layer, and it applies even while the
master switch is on. Only the configurable parts on top of it belong to
Enterprise: `doc_read`/`doc_deposit` rules that tighten it further (§6.8,
§6.10). The deposit semantics it uses (§6.10: push of sealed creates only,
`exists`) are part of the open core with it.

**Migration of existing databases.** Before this rule a `mmail_` database was
open to every member's sync. Once the server enforces it:

- other members' devices stop receiving it and can no longer push into it;
- copies they already synced stay on their devices. MindooMail seals its
  documents to the owner (`recipients: []`), so those copies are ciphertext they
  cannot open. Documents written with the shared mode of MindooMail
  (`decryptionKeyId`, for example `default`) are readable by every holder of
  that key and should be rewritten as sealed documents;
- clients that open the database find it refused and should drop their local
  copy (not implemented yet).

**Internal mail.** Members can mail each other without a mail server: the
sender's client deposits a MindooMail message, sealed to the recipient only
(or to the recipient's deposit key, see "Delegation"),
into the recipient's `mmail_<grantDocId>` (the same deposit semantics as the
mail gateway, §6.10), and invitation requests (`cinv_`) into their
`mcal_<grantDocId>`. It is part of the built-in rule (open core):

- **Who.** The tenant default policy's `internalMail`: `"members"` (default:
  every member with a grant, so two users of a new tenant can write to each
  other right away), `"rules"` (only members matched by a `doc_deposit` allow
  rule for the mailbox, e.g. `{ dbid: "mmail_*", groups: ["staff"] }`; needs
  access control switched on) or `"off"` (only grants with `depositPrefixes`,
  such as the gateway). A `doc_deposit` deny rule for `mmail_*` always takes
  the right away from that member or group.
- **What.** Deposit only: sealed creates under `memo_` ids (messages, never
  events, status or folders), at most one recipient wrap, no read, change or
  delete. A depositor sees nothing of the mailbox.
- **Limits** per sender and mailbox, enforced by the server
  (`internalMailLimits` on the default policy): `maxBytesPerMail` (default
  25 MiB; the document and its attachment chunks, each store counting its own)
  and `maxMailsPerHour` (default 200, sliding hour). Over a limit the entry is
  refused as `policy`. The counters live in the server's memory and restart
  with it.
  The limits apply only to deposits that `internalMail` alone allows: a grant
  with a matching `depositPrefixes` (the mail gateway, which delivers all
  external mail under its own signature) is never throttled by them; its mail
  server sets its own limits.
- **Sender.** The `doc_create` is signed by the sender's device, so the
  recipient's client can always tell who wrote the message; it should check
  that `from` belongs to the signer and quarantine the message otherwise.

```ts
await directory.setDefaultAccessPolicy({
  internalMail: "rules",
  internalMailLimits: { maxBytesPerMail: 10 * 1024 * 1024, maxMailsPerHour: 100 },
}, adminKey, adminPassword);
await directory.createAccessRule({
  ruleId: "staff_mail", type: "doc_deposit", dbid: "mmail_*", action: "allow", groups: ["staff"],
}, adminKey, adminPassword);
```

**Delegation.** The owner can let colleagues, or a service identity such as
an IMAP bridge they run, sync their mailbox, calendar and contacts, and send on
their behalf. The owner publishes one **record** in `userdirectory`, a personal
document `pbox_…` encrypted with `$publicinfos`, so the sync server enforces it
and depositors read it:

```ts
await tenant.publishPersonalShares({
  delegates: [
    { grant: bobGrantDocId, rights: { mmail_: "edit", mcal_: "read", mmailout_: "send" } },
    { grant: imapServiceGrantDocId, rights: { mmail_: "edit" } },
  ],
  depositKeys: { mmail_: { publicKey, fingerprint } },   // userkeys.md §6.8
});
const record = await directory.getPersonalShares(janeGrantDocId);
```

- **Rights.** In `mmail_`, `mcal_` and `mcon_`: `"read"` (pull, every push
  refused) or `"edit"` (pull and push, including purge requests, except
  group documents and deposit keys, see below). In
  `mmailout_`: `"send"` (pull, and create only `mout_` documents: sending
  jobs the mail gateway sends on the owner's behalf; nothing else). Other
  personal databases cannot be delegated.
- **Who decides.** Only records created by a device of the person whose grant
  the record names count; anyone else's record for them is ignored. Records
  are written once; a new record (`revision` + 1) replaces the old one, which
  the owner deletes. Among several, the highest revision wins, then the later
  trusted time.
- **Access is not decryption.** The record says who may sync; who can read is
  decided by the keys. A delegate whose grant is listed but who is not a member
  of the mailbox's group documents syncs ciphertext. Clients change both
  together: add to the group and list in the record, or rotate the group and
  remove from the record.
- **Only the owner changes the groups.** An `"edit"` delegate may push
  anything in `mmail_`, `mcal_` and `mcon_` except the documents that decide
  who can decrypt: the account group documents (`mgrp_…`, `cgrp_…`,
  `kgrp_…`) and the deposit keys (`dkey_…`, userkeys.md §6.8). The server
  refuses creates, changes and deletes of those ids from a delegate, and
  purge requests that name them (`DELEGATE_PROTECTED_DOC_ID_PREFIXES`).
  Otherwise a delegate could remove the owner or another delegate from a
  group (the key rotation locks them out of new content), add strangers, or
  plant a deposit key. The owner's devices and the tenant admin are not
  affected. Team databases (below) are different: there every member keeps
  the key document in step with the directory group.
- **Revocation.** Takes effect on the server with the next record: the delegate
  is refused on the next sync call. Because they are refused, their device never receives the
  group key rotation that would hide the owner's documents. MindooDB therefore
  removes the replica itself when a pull of someone else's personal database
  is refused and its own `userdirectory` shows that the record no longer lists
  the user (`canReadDatabase` is false): every document's entries, attachments
  and caches (`db.dropReplicaIfAccessRevoked()`, also callable directly). A
  device that stays offline shows the old copy until its next sync attempt;
  a modified client can skip the removal, and what was copied out (export,
  screenshot, forwarded mail) stays where it went (§13: ciphertext already
  held cannot be taken back cryptographically).
- **Policy.** The tenant default policy's `mailDelegation`: `"members"`
  (default), `"rules"` (only to members matched by a `doc_read` allow rule
  for the database) or `"off"` (records ignored). Open core, like the rest of
  this section.
- **What the server sees:** who delegates to whom (grant ids, no names) with
  which right, and the deposit keys' public halves.

**Team databases.** A team mailbox (`tmail_<mailboxId>`) and its team calendar
(`tcal_<mailboxId>`) belong to a directory group, not to a person. The admin
gives the group a fixed, random id (8 to 40 lowercase letters and digits),
stored in clear in the group document so the server can match database ids to
groups:

```ts
await directory.setGroupTeamMailboxId("support", "k3v9x2m7q1", adminKey, adminPassword);
await directory.listTeamMailboxes();   // [{ groupName: "support", mailboxId: "k3v9x2m7q1" }]
```

- **Members** of the group, also through nested groups, pull and push both
  databases, including purge requests. The check uses the group as it is on
  the server now: a member taken out of the group is refused on the next call,
  and their replica is dropped as for revoked delegates (above).
- **Depositors.** The mail gateway (`depositPrefixes` with `tmail_` or `tcal_`)
  and, under `internalMail`, every other member deposit messages (`memo_…`) into
  the mailbox and invitation requests (`cinv_…`) into the calendar, sealed to a
  deposit key of the team's key document (userkeys.md §6.8). Depositors cannot
  read the team databases, so a member publishes the public halves in a
  `tbox_…` record in `userdirectory` (`tenant.publishTeamShares(mailboxId,
  { tmail_: key, tcal_: key })`, read with `directory.getTeamShares(mailboxId)`).
  Only records created by a current member of the group count; the highest
  revision wins.
- **The admin** syncs ciphertext, as for personal databases. Nobody else gets
  anything; without a group carrying the id, nobody but the admin does.
- **Keys.** As for personal databases, access is not decryption: the team's
  key document in the database is sealed to the members. Clients keep it in
  step with the group (add the new members, remove the ones who left, which
  rotates the key), and repair it after concurrent changes
  (`recipientsNeedRepair` / `repairRecipients`, userkeys.md §7.5).
- **Renaming** a group keeps its databases only when the id moves with it:
  `setGroupTeamMailboxId` on the new name. Ending the team mailbox (`null`)
  leaves the databases in place, readable only by the admin.

**Free/busy.** Colleagues see when someone is busy without any access to
their mailbox: the person's client (Haven) publishes only the busy times of
their calendar, one document per ISO week, into `mbusy_<grantDocId>`. The
rights are the other way round than in a mailbox, and part of the built-in
rule (open core):

- **Owner.** The devices on the grant create, change, delete and purge, as in
  every personal database. Nobody else writes, the tenant admin included.
- **Readers.** The tenant default policy's `freeBusy`: `"members"` (default:
  every member with a grant may pull, read-only), `"rules"` (only members
  matched by a `doc_read` allow rule for the database, e.g.
  `{ dbid: "mbusy_*", groups: ["staff"] }`; needs access control switched on)
  or `"off"` (nobody but the owner and the tenant admin). A `doc_read` deny
  rule for `mbusy_*` always takes the right away. `doc_read` rules accept a
  prefix pattern (`"mbusy_*"`) for this, like `doc_deposit` rules.
- **Tenant admin.** Reads every person's `mbusy_` whatever `freeBusy` says
  (backup, export), but read-only like any other reader: its pushes are
  refused. Busy times are the owner's statement, so not even the admin
  rewrites them. The admin's tenant-wide history purge through the directory
  (`publishDocHistoryPurge`) is not a push into the database and still works.
  Only if the admin key is itself a device on the owner's grant does it write,
  as owner.
- **Read-only on the server.** A reader passes every read call; every entry
  it pushes is refused as `policy` ("may read … but not write it"), purge
  requests included.
- **Content.** The documents are encrypted with the tenant `default` key, not
  sealed, so every member can read them and the server sees ciphertext. They
  carry times and a status (busy, tentative, out of office), never subjects,
  places or attendees.
- **`freeBusyWeeksAhead`** (default 12, 1 to 52) tells clients how far ahead
  to publish (`effectiveFreeBusyWeeksAhead(policy)`); the server does not
  enforce it.

```ts
await directory.setDefaultAccessPolicy({ freeBusy: "rules", freeBusyWeeksAhead: 8 }, adminKey, adminPassword);
await directory.createAccessRule({
  ruleId: "staff_free_busy", type: "doc_read", dbid: "mbusy_*", action: "allow", groups: ["staff"],
}, adminKey, adminPassword);
```

**Calendar sharing.** On top of free/busy a member can show colleagues their
appointments, at a level per colleague: nothing, free/busy only, business
appointments (title, time, place) or all appointments including private
ones. Appointments that are not shared at a colleague's level show to that
colleague as busy. The client publishes into the same `mbusy_<grantDocId>`,
with the same owner-only write rule:

- **Group keys per level.** One group document per level (§6.6 of
  userkeys.md, `groupKeyDocId`), sealed to the colleagues of that level; the
  week documents of the level use its key. The groups nest (whoever sees all
  appointments is also in the business group). Removing a colleague rotates
  the group key, and the client republishes the level's weeks with the new key
  and purges the old ones.
- **No history**, as for free/busy: a changed week is a new document, the old
  one is deleted and purged.
- **"Nothing" for some colleagues.** Plain free/busy (`default` key) cannot
  keep a single member out, so once a member shares nothing with someone, the
  busy times move into a sealed group as well.
- **Policy.** `calendarShareMax` (`"busy"`, `"business"`, `"all"`, default
  `"all"`) caps the level a member may choose; `calendarShareDefault`
  (`"none"`, `"busy"` (default), `"business"`, `"all"`) is the level for all
  colleagues until a member chooses one (`effectiveCalendarShareMax`,
  `effectiveCalendarShareDefault`). The server cannot read the documents and
  does not enforce either; clients read them from the policy.
- **What the server sees:** document ids per week and level, their sizes and
  times, and the fingerprints of each group's members, never what is in them.

```ts
await directory.setDefaultAccessPolicy({ calendarShareMax: "business", calendarShareDefault: "busy" }, adminKey, adminPassword);
```

**Purge (hard delete) in personal databases.** Deleting only writes a
tombstone; the history stays in the append-only store. A personal database
carries its own purge requests, so the owner (and a service working on it)
can remove deleted documents for good without an admin and without the
directory. This holds for the built-in prefixes and for those the tenant's
default policy adds with `personalDatabasePrefixes`; client and server read
the added ones from the directory head (`resolvePersonalDatabaseOwner`), the
server through the `getDirectoryStateHead` forward of its composite directory:

- **Request.** `db.requestPurgeOfDeletedDocuments(docIds)` writes a document
  `purgereq_<id>` into the personal database: `$publicinfos`-encrypted (so the
  server can read the ids), fields `form: "purgerequest"`, `docIds`,
  `requestedAt`. It is pushed like any change; the sync pushes purge requests
  in a phase of their own after the other entries of a page, so the deletes
  written before them reach the server first. The client refuses ids that are
  not deleted locally.
- **Server check on push** (open core, independent of the master switch, like
  the rule above):
  - only a `doc_create` (purge requests cannot be changed or deleted);
  - signed by someone with **read** access to the database: a device of the
    owner, a service whose grant has a matching `accessPrefixes` entry (the mail
    gateway for `mmailout_`), or the tenant admin. Depositors cannot purge:
    their pushes must be sealed creates;
  - every named document is **deleted** (its last delete/undelete is a delete,
    on the server or in the same push); purge requests themselves cannot be
    named.

  Otherwise the entry is refused with `rejectionClass: "policy"`.
- **Execution.** After an accepted write to a personal database the server
  executes its unprocessed requests (`TenantManager.executePersonalPurges`): it
  puts each document on the per-database denylist first, then removes its
  docs and attachment entries (attachment chunks other documents still
  reference stay). From then on pushes of the document are refused as
  `"purged"`, exactly like an admin purge from the directory.
- **Replicas.** After every docs pull of a personal database, a client removes
  the documents that **accepted** requests name (those whose `doc_create`
  carries the server's witness receipt): `applyPurgeRequests()`. A request that
  is still local, or that the server refused, removes nothing, so a refused
  request never loses data that stays on the server. Pulls also refuse incoming
  entries of documents any local request names.
- The requests themselves stay in the database (small, ids only); they are what
  keeps a purged history out of every replica.
- Not covered yet: the Cloudflare Worker server and servers that only receive
  the request through peer replication do not execute personal purges (they run
  the directory purge requests only); the Node server executes them when the
  request is pushed to it.
### 6.12 Author-scoped read (`docReadScope: "own"` + `doc_read_all` rules)

**Edition: Enterprise** (like the rest of the access-control layer).

§6.8 decides *whether* a member may sync a database at all. This section
narrows *which documents* a member gets from it: in a database with
`docReadScope: "own"` every member reads **only the documents they created
themselves**, and the sync server enforces it. Typical uses: a shared outbox
or request queue where each person files their own items and one service or
team processes all of them; forms, applications or tickets that people should
not see from each other.

- **Policy.** `docReadScope` on `acl_dbpolicy_<dbid>` (or the tenant default,
  layered like the `deny*` flags). `"all"` is the default; nothing changes for
  existing databases.
- **Own document.** A document is a member's own when its `doc_create` was
  signed by a key of the **same person** at grant level (`isSamePerson`, the same
  resolver as `$author` in §6.3): any of that person's devices, also after a key
  rollover. The server decides from metadata alone (`createdByPublicKey`,
  receipt time); it needs no key and reads no content.
- **Who reads everything.** The tenant admin, and members matched by a
  `doc_read_all` allow rule for the database (or `"*"`): users, groups,
  `$everyone`, deny overrides allow, no `withfields`. Example: the mail gateway
  service account for a queue, or the help desk group for tickets.
- **Master switch / no policy.** With the master switch on (or no
  `acl_defaultpolicy`), the scope is off and everyone reads everything, as with
  every other check.

**Enforcement (server, every transport that uses `ServerNetworkContentAddressedStore`: HTTP and Iroh).**
The request principal's scope is resolved per request (`evaluateReadScopeForSigningKey`,
forwarded through `CompositeMindooDirectory`). A scoped principal:

1. **Reads** only entries of own documents on every path that returns entries,
   metadata or ids: `findNewEntries(ForDoc)`, `findEntries`, `scanEntriesSince`
   (a page may come back empty while the cursor moves on), `getEntries` (both
   formats), `getEntryMetadata`, `getAllIds`, `resolveDependencies`,
   `planDocumentMaterialization(Batch)` (a hidden document looks unknown) and
   attachment read planning. The attachments store resolves a chunk's document
   in the docs store of the same database. A document whose `doc_create` is not
   on the server yet is hidden (fail-closed).
2. **Writes** only own documents: a `doc_create` must be signed by the principal's
   person; any other entry must belong to an own document (its `doc_create` in
   the same batch or on the server). Pushes into other documents are rejected per
   entry with `rejectionClass: "policy"`. Attachment chunks pushed before their
   document are judged by their own author.
3. **Gets its own cursor lineage.** `getStoreHead` returns `<epoch>:scope:own` for
   a scoped principal, so when the scope changes (mode switched, reader rule added
   or removed) the epoch differs and the client re-scans from the start instead
   of trusting a cursor that skipped entries it could not see.

**Deliberately not filtered** (they reveal nothing a member does not already
hold, and filtering them would make clients re-push entries endlessly):
`hasEntries` and the id bloom summary answer for ids the caller already knows;
a duplicate push is acknowledged with the stored receipt; `getStoreHead`'s
`maxReceiptOrder`/`entryCount` and the change feed (§10) are store-wide, so a
member can see *that* the database changed, not *what*. Peers (server-to-server
replication) and the `directory`/`userdirectory` databases are never scoped.

**Not covered yet:** the Cloudflare Worker server (`MindooDatabaseObject`) does not
apply the scope. A tenant that relies on it must sync such databases only through
the Node or Iroh server until it does.

**Clients** need no change; `MindooTenantDirectory.getReadScope(dbid)` tells an app
that a list only shows the user's own documents. Local copies a member already holds
from before the scope was set stay on that device (as with §6.8 and §13: the server
cannot reach into a device); combine with a key change if that matters.

A possible later extension is **recipient-scoped read** (serve sealed documents only
to their recipients, using the recipients block in the entry metadata); not part of
this mode.

**With deposits and personal databases.** A depositor (§6.10) creates its own
documents, so a deposit into an own-scoped database passes the write check; it
still cannot read anything (deposit mode). The built-in personal databases
(§6.11) are owner-only already; `docReadScope` adds nothing there.


### 6.13 Delegated administrators (`acl_adminkey_<fingerprint>`)

The root admin key can make further keys administrators, and switch them off
again as of a date. Each delegated admin key gets one document in `directory`,
encrypted under `$publicinfos` so the server can read it:

```ts
interface AdminKeyDoc {
  form: "accesscontrol";
  type: "adminkey";
  signingPublicKey: string;      // Ed25519 PEM of the admin identity
  encryptionPublicKey: string;   // RSA-OAEP PEM
  name_encrypted: string;        // the admin's name, field-encrypted under "default"
  label?: string;                // device label
  validFrom?: number;            // witness time (ms); absent = this revision's receivedAt
  validUntil?: number;           // witness time (ms); absent = no end
}
```

The id is `acl_adminkey_` plus the hex SHA-256 of the whitespace-free PEM, passed
through `encodeAclIdComponent`. The directory-state chain projects these
documents into `DirectoryStateNode.adminKeys`.

**The rule.** `isAdminAt(key, T)` is true when `key` is the root, or when the
directory state at `T` holds an admin-key document for `key` with
`validFrom ≤ T < validUntil`. `T` is the witness time (`receivedAt`) of a stored
entry; for live decisions — server sign-in, the read gate, the push check — it is
the server's clock now. Wherever the code used to compare a key with the root
key, it now asks this question.

| Who | May write | Notes |
|-----|-----------|-------|
| Root admin key | everything in `directory`, including `acl_adminkey_*` and `acl_trustedwitness_*` | unchanged; Join responses keep naming the root |
| Delegated admin, inside its window | everything in `directory` except `acl_adminkey_*` and `acl_trustedwitness_*` | grants, groups, rules, policies, purge, wipe, key and app distribution |
| Delegated admin, outside its window | nothing in `directory` | the server refuses with rejection class `policy` |

Delegated admins get the same exceptions as the root: `$admin` in rules, reading
personal databases (§6.11) and therefore a full tenant backup, the read gate
(§6.8) and the database allowlist (§6.7). Deleting the tenant on a server
(`SystemAdminAuth`) stays with the root. The feature exists in Community and
Enterprise.

**Rules that keep witness time honest.**

1. **No stamp, no effect elsewhere.** A directory entry signed by a delegated
   admin counts on another replica only with a valid receipt of a witness that
   was trusted at `receivedAt`, and only if the key was an admin at
   `receivedAt`. Without a receipt it is visible on the device that wrote it
   only. A backdated `createdAt` therefore helps nothing, and an entry relayed
   peer to peer before any server saw it does not count. This holds whatever
   the ACL master switch says, in both editions. Root entries keep their
   previous behavior.
2. **The server refuses.** A push into `directory` whose signer is not an admin
   at the server's clock is refused per entry with rejection class `policy`; so
   is any write to a root-only document by a non-root key.
3. **No retroactive effect.** A `validUntil` before the witness time of the
   deactivating revision is raised to that time. Entries accepted before keep
   counting, and deactivation in the future is allowed. This covers the
   pending `userkey_*` documents (`userdirectory`) a delegated admin creates
   when it approves a join request: their `doc_create` is judged at its witness
   time, so the person's user key stays valid after the admin's deactivation.
4. **Reactivation is a new window.** A revision that finds the key ended starts
   a new window at its own witness time. Entries stamped in the gap stay
   invalid, because at their `T` the deactivating revision is in effect. A
   revision that finds the key active keeps its start (a deactivation does not
   move `validFrom`).
5. **Only the root manages admins.** `acl_adminkey_*` and
   `acl_trustedwitness_*` are root-only on the client and on the server. A
   delegated admin who could trust another witness could backdate its own
   entries.

The directory's own load path cannot ask the materialized directory whether a
signer is an admin (that would recurse into the load being decided). It reads
the root-signed `acl_adminkey_*` and `acl_trustedwitness_*` entries straight from
the store instead (`DirectoryAdminKeyResolver`); the same resolver answers the
server's live checks.

**API** (`MindooTenantDirectory`, root key only where noted):

| Method | Purpose |
|--------|---------|
| `addAdminKey({ signingPublicKey, encryptionPublicKey, name, label?, validFrom?, validUntil? }, rootKey, password)` | root only; writes the admin-key document and the `tenantsetup` entry. `validUntil` must be in the future; adding the same key after its end opens a new window |
| `setAdminKeyValidity(signingPublicKey, { validUntil?, validFrom? }, rootKey, password)` | root only; deactivate as of a date (future allowed), `validUntil: null` reactivates |
| `listAdminKeys()` | delegated keys at the head: window, name, `status` (`active`, `ending`, `ended`, `scheduled`), `pending` while the latest revision awaits a witness |
| `getAdminKeysAt(T)` | the same, as of trusted time `T` |
| `isAdminAt(signingKey, T)` | the rule above |
| `isAdminSignedEntry(entry, dbid)` | whether a stored entry's signer counts as admin for it: root, or a delegated admin at the entry's verified witness time (an un-stamped entry only on the device that wrote it) |

**Handing over.** The future admin creates a dedicated admin identity and sends
an admin request; the root approves it and returns an admin response:

- `factory.createAdminRequest(adminIdentity, { tenantId, name, label, format: "uri" })`
  → `mdb://admin-request/...` with public keys only.
- `tenant.approveAdminRequest(request, { adminSigningKey, adminPassword, ... })`
  (root) writes the documents and returns `mdb://admin-response/...`, which names
  the root as `adminSigningPublicKey` and wraps `default` and `$publicinfos`
  RSA-OAEP to the new admin key, like a v3 join response. For somebody who only
  helps for a while, `validUntil` ends the admin by itself. The end concerns the
  admin key only: the person stays a member until they are removed.
- `factory.acceptAdminResponse(response, { adminIdentity, password, keyBag? })`
  checks the response belongs to this identity and, given a KeyBag, imports the keys.

The new admin's directory writes count elsewhere once the server has stamped
the admin-key document and then their own entries; until then a UI shows
"waiting for server" (`pending`).

### 6.14 Guest tickets (`ptkt_<ticketId>`, built in)

People outside the tenant sometimes need to put something into a member's
mailbox, or read one thing a member prepared for them: a tax adviser sends
documents, a patient answers a form, a customer opens a secured message. They
have no grant, no key and no account. A **guest ticket** lets them in for a
limited time and amount, without the mail gateway: it is a throw-away
depositor (§6.10) that the owner of the mailbox issues, not the admin.

**The ticket.** A personal document `ptkt_<ticketId>` in `userdirectory`,
`$publicinfos`-encrypted so the sync server can read it, written by a device
of the owner (personal-document rule: only its creator changes it):

| Field | Meaning |
|---|---|
| `publicKey` | Ed25519 key made only for this ticket; the private half goes to the guest in the link fragment |
| `mode` | `"deposit"` or `"read"` |
| `dbId` | deposit: the mailbox, `mmail_<grantDocId>` or a team mailbox `tmail_<mailboxId>`, or a shared ticket database; read: any personal or team database of the owner (built in for this: `mshare_<grantDocId>`), or a shared ticket database |
| `docIdPrefix` | deposit: always `memo_t<ticketId>` |
| `docId` | read: the one document |
| `maxDocs` / `maxUses` | deposit: documents in all (default 1); read: sign-ins in all (default 1) |
| `maxBytes` | deposit: bytes of all entries, both stores (default and cap from the policy) |
| `expiresAt` | judged by the server's clock |
| `pin` | Argon2id hash: `salt`, `hash`, `memoryKiB`, `iterations`, `parallelism` |
| `pinKind`, `pinHint` | how the PIN was chosen (generated, shared knowledge, password) and a hint the guest's page shows ("Your date of birth") |
| `displayName` | shown to the guest ("Message to Jane Doe") and in the owner's mail client |
| `revoked` | set by the owner |

A ticket counts only if its creator acts for the owner of `dbId`: a device of
the person the personal database is named after, or a current member of a
team mailbox's group. The server checks that again on every use, so a ticket
dies with the owner's access (a revoked device, a member who left the team).
Anyone else's `ptkt_` document for the same database counts for nothing.

**Shared ticket databases** (`GUEST_TICKET_SHARED_DATABASE_PREFIXES`, built
in: `gfolders_<name>`, guest folders a team keeps for outside people, e.g. the
speakers of Mindoo Events in `gfolders_events`) belong to no person.
Any current member who may read such a database (`doc_read` allowed) issues
deposit and read tickets for it, like knock tickets for calls (§6.15), and
the server checks that again on every use; the tenant's `guestTickets` policy
applies as for mailboxes. Every member who reads the database sees its
tickets (`listGuestTickets`). Deposits are sealed to a deposit key of a group
document in that database (the team), so only the team opens them; a
read ticket opens one folder document encrypted with a guest share key.

```ts
const ticket = await directory.createGuestTicket({
  mode: "deposit",
  dbId: `mmail_${myGrantDocId}`,
  displayName: "Jane Doe",
  pin: "K7Q-29X",                // the guest gets it over another channel
  expiresAt: Date.now() + 7 * 86400000,
  maxDocs: 3,
  maxBytes: 20 * 1024 * 1024,
});
await pushUserDirectory();       // the server must know the ticket
// link: https://haven-ext.mindoodb.com/upload#<server>|<tenant>|<ticket.ticketId>|<ticket.privateKeyPkcs8>|<deposit key>
await directory.revokeGuestTicket(ticket.ticketId);
await directory.setGuestTicketPin(ticket.ticketId, "new PIN");   // also lifts a lock
await directory.listGuestTickets();                               // mine, and my teams'
```

**Signing in.** The guest signs in like a device, by signing a challenge with
the ticket key (`POST /:tenantId/auth/challenge` with `signingPublicKey`,
then `/auth/authenticate`), and sends the **PIN** and an RSA-OAEP transport
key with the signature. The server checks, in this order: the ticket is
valid now (not revoked or deleted, not expired, owner still owns the
database, policy allows it), not locked, not used up (read), the signature,
then the PIN. Only someone with the private key from the link can spend PIN
attempts. A wrong PIN counts; after **5 wrong PINs** (in total, not in a
row) the ticket is locked, even for the right PIN. The lock belongs to the PIN
hash: a new PIN from the owner (`setGuestTicketPin`) starts over. The token
carries the ticket id and holds only while the ticket stays valid and
unlocked; revoking it ends sessions already signed in.

**Content key wrapped with the password (`kw`).** A read link normally carries
the document's content key (`r.c`): link plus a copy of the server's ciphertext
would read it without the PIN. For links whose secret is a real password the
issuer can put `r.kw` instead (`wrapGuestContentKey`): Argon2id over the
secret, normalized like the PIN check, then AES-256-GCM. The page unwraps it with
what the guest typed (`unwrapGuestContentKey`) after the sign-in. Not for PINs or
dates: those can be tried offline. The Argon2id cost in `kw` must stay within the
PIN bounds (1 to 64 MiB, 1 to 10 passes), else the link's read part is dropped.

**Remember this device.** A read or deposit ticket may set `rememberDays`
(1 to 30). Then the guest page can create a browser key (ECDSA P-256, the
private half not extractable, `createGuestDeviceKey`) and send its public
half with the PIN (`rememberDevice`). The server keeps it with the ticket's
state (not in the token, so it survives restarts) until `min(now +
rememberDays, expiresAt)` and answers `guestRememberedUntil`. Later
`GuestTicketSession.renew` signs in without the PIN: the ticket key signs the
challenge as always (the link), and the device key signs
`mindoodb-guest-device-renewal-v1\n<challenge>` (this browser). A copied link
alone is not enough, and a renewal counts no use. A new PIN, the lock,
revoking or expiry end remembered devices; at most 10 per ticket, the oldest
goes first. The link carries `rd` (the days) only so the page knows whether to
offer it; the server decides.

**The guest's side: `mindoodb/guest`.** A slim entry point for pages such as
haven-ext, without tenant, key bag or directory sync:

```ts
import { GuestTicketSession, depositGuestMessage, readGuestDocument } from "mindoodb/guest";

const session = await GuestTicketSession.signIn({ serverUrl, tenantId, privateKeyPkcs8, pin, cryptoAdapter });

// Deposit ticket: a MindooMail message (format version 1), sealed to the
// mailbox's deposit key from the link, attachments as chunks.
await depositGuestMessage(session, {
  dbId: mailboxDbId,
  depositPublicKey,
  message: { from: { name, email }, subject, textBody, attachments: [{ name, type, data }] },
});

// Read ticket: the one document, decrypted with the content key from the link.
const { data, attachments } = await readGuestDocument(session, { dbId, docId, contentKey });
```

A deposited message carries `delivery: { by: "guest-ticket", ticketId,
ticketDisplayName, envelopeFrom, receivedAt }` and `localOnly: true`; `from`
is what the guest typed (not verified; the ticket and PIN are). The owner's
client reads it like any delivery. For a read ticket the owner encrypts the
shared document with a key of its own: `tenant.createGuestShareKey()` puts a
fresh key into the key bag and returns `{ keyId, contentKey }`; create the
document with `decryptionKeyId: keyId` (in `mshare_<grantDocId>`) and put
`contentKey` into the link.

**What a deposit ticket may do.** Exactly the deposit semantics of §6.10, on
its one database: `putEntries` and `hasEntries` (and the capability probe);
`doc_create` entries sealed with exactly one recipient wrap, signed with the
ticket key, under `memo_t<ticketId>`, for ids the store does not hold, plus
their attachment chunks. At most `maxDocs` creates and `maxBytes` bytes,
counted by the server across both stores. No reads, no listing, no change
feed, no other database, no directory sync.

**What a read ticket may do.** Read the entries and attachment chunks of its
one document (`findNewEntriesForDoc`, `findNewEntries`/`scanEntriesSince`
filtered to it, `getEntries`, `getEntryMetadata`), wrapped to the transport
key it sent. Every write is refused, as are id listings, bloom summaries,
store heads, change feeds and every other database. Each sign-in is one of
`maxUses`. The document's content is the owner's business: for a secured
message it is encrypted with a key that only the link carries.

**Readers.** Entries a ticket signed are trusted like grant-signed ones, but
only as what a ticket may write: sealed creates and attachment chunks under
its prefix in its database (`directory.isGuestTicketEntry`). So they always
count as deliveries, never as events, folders or settings. Clients resolve
the signer with `directory.getGuestTicketForSigningKey(createdByPublicKey)`
(ticket id, display name) and can show "via secured link, PIN confirmed".
Other servers and the owner's devices pushing such entries elsewhere are
accepted only with the receipt of a trusted server that took them from the
guest.

**Status for the owner.** The PIN counters and usage live on the server
(`<tenant>/guest-tickets.json` in its data directory), not in the ticket.
`POST /:tenantId/guest-tickets/status` with `{ ticketIds }` returns, for the
tickets the caller owns, `failedPinAttempts`, `locked`, `lockedAt`, `uses`,
`docs`, `bytes` (`ClientNetworkContentAddressedStore.getGuestTicketStatus`).

**Policy** (tenant default policy, `$publicinfos` like the rest):

```ts
await directory.setDefaultAccessPolicy({
  guestTickets: "members",                                   // "off" (default) | "members" | "rules"
  guestTicketLimits: { maxLifetimeMs: 30 * 86400000, maxBytes: 50 * 1024 * 1024 },
}, adminKey, adminPassword);
```

- `"off"` (default): tickets count for nothing; nobody signs in with one.
- `"members"`: every member may issue tickets for their own databases.
- `"rules"`: only owners matched by an allow rule for the ticket's database:
  `doc_deposit` for deposit tickets, `doc_read` for read tickets
  (`{ type: "doc_deposit", dbid: "mmail_*", groups: ["staff"] }`). Needs
  access control switched on.
- `guestTicketLimits.maxLifetimeMs` (default 90 days) caps `expiresAt` minus
  the ticket's creation; `maxBytes` (default 25 MiB) caps and defaults a
  deposit ticket's bytes. Clients refuse to write tickets beyond them; the
  server refuses to honour them.

Open core, like §6.11; the policy holds while the master switch is on.

**CORS.** A guest page served from another origin needs the server to allow
it. `https://haven-ext.mindoodb.com` is one of the built-in origins
(`src/server/corsOrigins.ts`); a server that sets `MINDOODB_CORS_ORIGIN`
replaces them and has to list it again, as does a tenant hosting the guest
pages on a domain of its own.

**Limits.**

- Whoever has the link can deposit up to the quota, but read nothing: an
  intercepted upload link is a spam risk, not a leak. A read link needs the
  PIN as well.
- The server and every member can read the PIN hash. That does not let them
  sign in: they lack the ticket's private key. A weak PIN (a date of birth)
  is guessable only within the 5 attempts.
- PIN checks run Argon2id on the server (default 19 MiB, 2 passes, about half
  a second in JavaScript); the server accepts parameters between 1 and 64 MiB
  and 1 to 10 passes. The Node server computes them in worker threads, so a
  PIN check does not block other requests; sign-ins of one ticket run one
  after the other, so parallel guesses cannot pass the lock. The Cloudflare
  Worker computes them inline (a Durable Object handles one request at a time
  anyway; the CPU time counts against the request's limit).
- Counters live on the server that took the sign-in or deposit. Two servers of
  a cluster count separately, and a guest could sign in on each.
- On the Cloudflare Worker the tenant's `directory` object signs guests in and
  keeps the PIN counters, while the database's own object counts deposited
  documents and bytes. `/guest-tickets/status` (answered by the directory
  object) therefore reports wrong PINs, lock and sign-ins there, but `docs`
  and `bytes` stay 0; and a lock reaches the database object only with the
  next sign-in (a session that was already signed in runs until its token
  expires, at most an hour).

### 6.15 Guests in calls (knock tickets, `pgst_`, `pgrv_`, built in)

People outside the tenant join a call through a link, without an account and
without any tenant key. Two keys keep the link from being enough:

1. **The knock ticket** is a guest ticket (§6.14) with `mode: "knock"` for the
   database of the call's room. Its private key travels in the link. It only
   lets the guest knock: send a waiting-room message on the database's live
   channel (sub-channel `lobby`) and receive the answers addressed to it. It
   opens no documents. The PIN is optional (`pin` may be absent): a member
   letting the guest in is the second factor. `validFrom` keeps it closed
   before a meeting; `maxUses` counts sign-ins (default 50); `maxCallMs`
   carries the inviter's call limit for the guest's page.
2. **The guest's own key.** The guest's browser makes an Ed25519 and an
   RSA-OAEP key pair (`createGuestCallKeys` in `mindoodb/guest`) and sends the
   public halves with its knock. A member who lets the guest in writes an
   **admission** `pgst_<admissionId>` into `userdirectory` (`$publicinfos`)
   naming exactly these keys (`createGuestAdmission`). The guest then signs in
   with its own key (`signInAdmittedGuest`); whoever only has the link and the
   PIN gets nothing but another knock.

| Field of `pgst_` | Meaning |
|---|---|
| `ticketId`, `dbId` | the knock ticket and its database |
| `guestSigningKey`, `guestEncryptionKey` | the guest's public keys (SPKI PEM) |
| `rights` | `call` (the call's sub-channels `call:<id>`); `chatRead`, `chatWrite`, `attachments` (the chat of a meeting, below) |
| `readFrom` | for the chat rights: entries witnessed before stay out of reach |
| `chat` | for the chat rights: `groupDocId` (the chat's group document), `readPrefixes` (ids of the documents to read), `writePrefix` (with `chatWrite`: the guest's own documents, ending in `<admissionId>_`) |
| `expiresAt` | at most 24 hours after the admission, with chat rights 31 days |

No name is stored: the name the guest typed stays inside the room, encrypted
with the room's key.

**Who may.** A knock ticket counts while its issuer is a member who can read
the database (`doc_read`), the same for an admission and its writer. Any
member who can read the database may end an admission with a revocation
`pgrv_<admissionId>_<random>`: letting someone in needs the rule, putting
them out does not. The tenant default policy switches this off with
`guestMeetings: "off"` (default `"members"`), independent of `guestTickets`.

**What the server lets a guest do.** A knock ticket's token and an admission
without chat rights open no documents (every store operation is refused). On
the live channel:

| Token | Listen | Publish |
|---|---|---|
| knock ticket | messages addressed to its stream (`to`) in its database | `lobby` of its database, to all listeners, never `to` someone |
| admitted guest (`guestAdmissionId`) | `call:<id>` of its database, and messages addressed to it | `call:<id>` of its database |
| member | main channel (`?live=`), `lobby` and `call:<id>` (`?livech=<db>|<channel>`) after the read gate | any of them, optionally `to` one stream |

A guest's event stream carries live messages only, no change hints. Each
message names the publisher's stream id (`from`) so members can answer a guest
with `to`. Payloads stay opaque: knocks are sealed to a key of the room
(`sealForPublicKey`), answers to the guest's RSA key; the server sees who
knocked where and when. A revocation ends the guest's token at its next use;
rotating the call's media key so the guest cannot follow is the clients' part.

**Chat from admission** (`chatRead`, optional `chatWrite`, `attachments`). For
a meeting's chat the member also adds the guest's RSA key as a reader of the
chat's group document without the earlier history (`addRecipients(group,
[{ devicePem }], { history: "none" })`): the key rotates and the guest holds
only the new generation. The admitted guest's token then reaches the
database's stores, served through the same read gate as members' with one
filter (`guestChatMayRead`): every entry of the group document (its recipient
blocks carry the key series), and entries of documents under `readPrefixes`
the server witnessed at or after `readFrom`. Older entries, and documents
under other prefixes (a chat's lobby keys, settings), never reach the guest,
not even as metadata. Payloads are wrapped to the admission's
`guestEncryptionKey`.

A guest with `chatWrite` pushes only entries it signed itself: creates and
changes of documents under its `writePrefix`, with `attachments` their chunks,
all under the group's key series (`$sealed:<groupDocId>`). Every other push is
refused. Since the prefix names the admission, whose a message is follows from
its id: an app shows `writePrefix` documents as the guest's and never takes an
author field inside them for a member. Members' replicas trust such entries
like grant-signed ones (`isGuestTicketEntry`, `isGuestChatEntryShape`): signed
by the admission's key, its database, its prefix, the group's key, witnessed
while the admission lasted. `mindoodb/guest` reads and writes such a chat
without a tenant (`GuestChat`): it opens the generations wrapped to its key,
decrypts, replays with Automerge and builds its own entries like BaseMindooDB.
The guest does not check members' signatures itself (it holds no directory);
the server checked them on push, and only holders of the group key produce
entries that decrypt.

### 6.16 External people in single chats (chat invitations, `pgex_`)

The same mechanism as §6.15, for a person who takes part in one chat over
weeks instead of one meeting:

- **Chat invitation:** a knock ticket with `purpose: "chat"`. Its PIN is
  required (the link lives long); the ticket's lifetime follows
  `guestTicketLimits.maxLifetimeMs` (default 90 days). The tenant policy
  `guestChats: "members"` must allow it; the default `"off"` makes such
  tickets and every admission from them count for nothing (`guestMeetings:
  "off"` switches them off too).
- **Longer admissions:** an admission from a chat invitation with `chatRead`
  lasts up to `MAX_GUEST_CHAT_INVITE_LIFETIME_MS` (90 days) instead of 31.
  Rights, `readFrom` and the read filter are those of §6.15. A moderator who
  shares earlier history picks an earlier `readFrom` and adds the guest's key
  with `history: "all"`.
- **Extending:** `extendGuestAdmission(admissionId, expiresAt)` writes
  `pgex_<admissionId>_<random>` (`$publicinfos`) with the new end. Any member
  who can read the database may write one (an app may allow only
  moderators); the latest one the server witnessed counts, and the lifetime
  limit is measured from it. An end in the past ends the admission; a later
  extension can renew it, a revocation (`pgrv_`) cannot be undone. A guest
  key still belongs to exactly one admission, so renewing never needs a new
  key and the guest's `writePrefix` stays.

## 7. Evaluation algorithm

For an operation `op` on database `dbid` by user `U`, evaluated at time `T`:

0. **Master switch.** If the effective default policy at `T` has
   `disableAllAccessChecksAndPolicies === true`, return **allowed** immediately
   (`tier: "tier1"`) without evaluating the baseline or any rules. This is what makes
   a true disable safe: a baseline `deny*` flip alone would not neutralize standalone
   `deny` rules, but the master switch bypasses them too.
1. **Resolve the directory state at `T`** (section 8) — default policy, DB policy,
   rules, groups, grants as they were at `T`.
2. **Baseline** = the effective `deny<Op>` from the DB policy if present, else the
   tenant default policy. `deny = true` means "denied unless an allow rule matches".
3. **Resolve `U`'s identity set**: `username_hash` (legacy + v2), all group hashes
   (including nested groups), plus applicable pseudo-tokens (`$everyone`, and
   `$admin`/`$author` when they apply).
4. **Collect matching rules** of type `op` whose `dbid` is `dbid` or `"*"` and whose
   `users_hashes` intersect `U`'s identity set. For Tier 2 rules, also require all
   `withfields` clauses to pass, each evaluated against the document state selected by
   its `when` (the **before** state for `doc_change`/`doc_delete`/`doc_undelete` by
   default; the **after** state for `doc_create`).
5. **Decide with deny-overrides-allow** (set-based, order-independent):
   - if any matching **deny** rule → **denied**;
   - else if any matching **allow** rule → **allowed**;
   - else → the **baseline** decides.

Deny-overrides-allow is a single, well-known security model and needs no rule
ordering, which matters because rule documents merge across replicas via Automerge.

**Return type** (used by the SDK, server, and Haven UI):

```ts
interface AccessDecision {
  allowed: boolean;
  reason: string;            // human-readable
  matchedRuleId?: string;    // set for the rule that decided
  tier: "tier1" | "tier2";
}
```

Servers can only reach a Tier 1 decision; if the only thing standing between
allow/deny is a Tier 2 rule, the server treats the entry as Tier 1-allowed and
leaves the Tier 2 check to clients.

## 8. Time-travel directory state

To answer "what was allowed at time `T`?" quickly — including while materializing a
database from scratch — we keep an in-memory, copy-on-write chain of directory
snapshots keyed by the **trusted time** of directory changes.

```ts
interface DirectoryStateNode {
  /** Covers all directory entries whose trusted time ≤ this bound. */
  trustedTimeUpperBound: number;

  defaultPolicy: DefaultAccessPolicyDoc | null;
  dbPolicies: Map<string, DefaultAccessPolicyDoc>;
  rulesByType: Map<RuleType, AclRuleDoc[]>;
  groupsByName: Map<string, GroupDoc>;
  usersByHash: Map<string, UserGrant>;     // includes key arrays
  trustedWitnessKeys: Set<string>;

  prev: DirectoryStateNode | null;         // unchanged lists point back to prev
}
```

- **Trusted time of an entry** = its `receivedAt` if set, otherwise its `createdAt`
  (a local, not-yet-synced entry). This single definition is reused everywhere.
- The chain is built incrementally from `iterateChangesSince(cursor)`; the cursor and
  the latest node are serialized to disk between sessions and only the delta is
  replayed on startup.
- Memory stays compact because unchanged lists are shared by pointer with `prev`.
- `doc_snapshot` entries are treated as trusted checkpoints during materialization
  (see snapshot rule in section 10), so replay does not have to revisit full history.

This structure answers audit questions directly:

- *Has user X ever had write access to this document?* — walk the chain.
- *How did a user's access level change over time?* — diff successive nodes.

### 8.1 Reimplementing `BaseMindooTenantDirectory` on the unified chain

The existing `BaseMindooTenantDirectory` keeps several **flat, latest-state-only**
caches that are **rebuilt from scratch on every write** and held **only in memory**.
The `DirectoryStateNode` chain above is intended to **subsume all of them**: instead
of a handful of ad-hoc maps plus a single rewind-to-zero cursor, there is one
incrementally-built, copy-on-write chain that additionally gives us time travel and
on-disk persistence. The current per-type caches then become simple **reads over the
head node** (the node covering "now"), and historic checks (sections 7 and 11) read
an **earlier node** instead.

**Cache → chain-derived view.** Each structure in `BaseMindooTenantDirectory` maps
onto the unified chain as follows:

- `trustedKeysCache` (key → active bool) → derived from the head node's `usersByHash`
  (the per-user signing-key arrays). "Trusted" means the key appears in a non-revoked
  grant. The admin key and `getAdditionalTrustedKeys()` stay special-cased and are
  checked first, exactly as today.
- `grantDocIdToSigningKeys` (grant doc id → its current signing keys) → the source
  of truth from which `trustedKeysCache` is rebuilt as the union of all grants'
  current keys. Revocation is **key removal from the grant arrays** (section 6.5);
  the legacy standalone `revokeaccess` document model has been removed.
- `userLookupCache` (signing key → `DirectoryUserLookup`) → the head node's
  `usersByHash` plus a reverse `bySigningKey` index built alongside it.
- `groupsCache` → the node's `groupsByName`, preserving today's offline-merge of
  same-named group docs and case-insensitive name normalization.
- `tenantSettingsCache` / `dbSettingsCache` → folded into the **same single-pass chain
  builder**; they already ride the same `iterateChangesSince` loop that the current
  `updateUnifiedCache` uses, so they cost nothing extra to carry on the node.
- `unifiedCacheLastCursor` → the chain's **persisted cursor**. The key behavioral
  change: writes stop resetting the cursor to `null` (which today forces a full
  rebuild on the next read) and instead **append a new node incrementally**.

**Public methods become thin reads over the head node.** With the chain in place, the
current API surface keeps the same behavior but is implemented as lookups against the
head node:

- `validatePublicSigningKey`, `getUserPublicKeys`, `getUserBySigningPublicKey`,
  `isUserRevoked`, `findGrantAccessDocuments` → head-node `usersByHash` / reverse
  index.
- `getGroups`, `getGroupMembers`, `getUserNamesList`, `resolveGroupsForUser` →
  head-node `groupsByName`.
- `getTenantSettings` / `getDBSettings` / `changeTenantSettings` / `changeDBSettings`
  → node-held settings.
- **New capability:** time-travel variants of these lookups — evaluating against the
  node that covers an arbitrary `T` rather than the head — are what the evaluation
  algorithm (section 7) and the audit query `wasAllowedAt` (section 9) consume.

**Prerequisites.** A full migration is partly blocked on work that does not exist yet,
so it is staged:

- Witness-receipt fields `receivedAt` / `receivedByPublicKey` / `receivedDateSignature`
  on `StoreEntryMetadata` (section 5) supply the **trusted time** used to order nodes.
  Until they land, the chain falls back to `createdAt` / current iteration order, so
  the structure can be introduced **before** witness receipts exist (with no
  time-travel guarantees yet).
- The ACL rule/policy/witness document types (sections 6.1–6.4) are needed to populate
  `defaultPolicy`, `dbPolicies`, `rulesByType`, and `trustedWitnessKeys`. Before they
  exist those node fields are simply empty.
- Grant key arrays and the salted `hashV2` (section 6.5).
- A serialized on-disk format for the persisted chain node plus its cursor.

**Compatibility invariants to preserve.** The rewrite must keep today's observable
behavior:

- the admin key is always trusted, and `getAdditionalTrustedKeys()` is honored first;
- legacy scalar `userSigningPublicKey` / `userEncryptionPublicKey` fields are still
  read, but only when no key array is present (an empty array means fully revoked);
- group documents with the same name are merged across offline edits;
- grantaccess documents that share a `username_hash` union their device keys
  (matching `trustedKeysCache` / `getUserGrantOverview`);
- group names are case-insensitive (normalized to lowercase);
- username wildcard variants (`generateUsernameVariants`, e.g. `*/o=org`) continue to
  participate in group/rule matching.

## 9. Public API (`MindooTenantDirectory`)

All mutating calls are admin-signed.

```ts
// Enable / configure / disable (no separate enable/disable call needed)
setDefaultAccessPolicy(policy: Partial<DefaultAccessPolicyDoc>,
                       adminKey: EncryptedPrivateKey, adminPassword: string): Promise<void>;
setDbAccessPolicy(dbid: string, policy: Partial<DefaultAccessPolicyDoc>,
                  adminKey, adminPassword): Promise<void>;

// Rules
createRule(rule: Omit<AclRuleDoc, "form">, adminKey, adminPassword): Promise<string /*ruleId*/>;
deleteRule(ruleId: string, adminKey, adminPassword): Promise<void>;
listRules(filter?: { type?: RuleType; dbid?: string }): Promise<AclRuleDoc[]>;

// Trusted witnesses
addTrustedWitness(witness: Omit<TrustedWitnessDoc, "form" | "type">,
                  adminKey, adminPassword): Promise<void>;
removeTrustedWitness(fingerprint: string, adminKey, adminPassword): Promise<void>;

// Grants (key arrays)
addUserKeys(username: string, signingKeys: string[], encryptionKeys: string[],
            adminKey, adminPassword): Promise<void>;
removeUserKeys(username: string, signingKeys: string[], encryptionKeys: string[],
               adminKey, adminPassword): Promise<void>;

// Remote wipe: target devices by signing public key; cancel clears the directive.
requestDeviceWipe(username: string, signingKeys: string[],
                  adminKey, adminPassword): Promise<void>;
cancelDeviceWipe(username: string, signingKeys: string[],
                 adminKey, adminPassword): Promise<void>;

// Prediction for UIs (no mutation)
canDo(op: RuleType, dbid: string, candidateDoc?: unknown): Promise<AccessDecision>;

// Audit / time travel. Reproduces the access verdict for `op` as decided at `at`.
wasAllowedAt(op: RuleType, username: string, dbid: string,
             at: number, candidateDoc?: unknown): Promise<AccessDecision>;
```

There is no dedicated enable/disable call: `setDefaultAccessPolicy` is the single
mechanism. Setting one or more `deny*` flags enables enforcement; setting
`disableAllAccessChecksAndPolicies: true` is the explicit master off switch (and
reverting it re-enables). Every such change is just another revision of the
append-only `acl_defaultpolicy` document, so the full enable/disable timeline is
auditable via time travel.

`MindooDB.createDocument()` gains optional **initial values** so a `doc_create`
Tier 2 rule (e.g. "the creator must put themselves into `myeditors`") can be
evaluated against the very first change.

### 9.1 Client-side write prechecks (immediate feedback)

`MindooDB.createDocument()`, `changeDoc()`, `deleteDocument()`, and
`undeleteDocument()` evaluate the **full Tier 1 + Tier 2 ruleset synchronously at
the call site**, before persisting locally, and throw `AccessDeniedError` when the
write is denied. This gives applications immediate, meaningful feedback (for
example, a database-browser editor that lets the user edit a document's JSON can
catch the error and show `decision.reason`) instead of an optimistic local write
that is only rejected later by the server witness or quarantined on
materialization.

```ts
class AccessDeniedError extends Error {
  readonly op: RuleType;          // doc_create | doc_change | doc_delete | doc_undelete
  readonly dbid: string;
  readonly decision: AccessDecision; // { allowed: false, reason, matchedRuleId?, tier }
}
```

The precheck reuses the cached directory head state, evaluates against
`trustedTime = now`, resolves `$author` from the document's `doc_create` signer,
and only materializes the before/after document (Automerge → JS) when the active
policy actually has a Tier 2 (`withfields`) content rule for that operation and
database. It **fails open** on any directory/infra error — the server witness
(Tier 1) and quarantine-on-materialization (Tier 2) remain the authoritative
enforcers, so a transient directory error never blocks a legitimate local write.

Each write method accepts `bypassAccessControlPrecheck?: boolean` (default
`false`) on its options for trusted/bulk paths; it skips only the local precheck
and does **not** weaken server/materialization enforcement.

Three non-throwing prediction helpers let a UI disable actions and surface the
reason up front (they return an `allowed: true` decision when access control is
not enforced):

```ts
canCreate(options?: CreateOptions): Promise<AccessDecision>;
canChange(doc: MindooDoc, candidateAfter: Record<string, unknown>,
          signingKeyPair?: SigningKeyPair): Promise<AccessDecision>;
canDelete(doc: MindooDoc, signingKeyPair?: SigningKeyPair): Promise<AccessDecision>;
canUndelete(doc: MindooDoc, signingKeyPair?: SigningKeyPair): Promise<AccessDecision>;
```

Note on custom-id documents: they cannot take `initialValues` (their first change
is a deterministic, content-free seed for hash convergence), so a `doc_create`
content rule sees an empty "after" state. For create-time content validation use a
generated id with `initialValues` (the default, or `idPrefix` for readable prefixed
ids); otherwise the meaningful content check lands on the first `changeDoc` (which
also throws synchronously).

## 10. Sync and materialization behavior

- **Client precheck (honest client, immediate):** `createDocument` / `changeDoc` /
  `deleteDocument` / `undeleteDocument` evaluate the full ruleset before writing and
  throw `AccessDeniedError` (section 9.1) when denied, so a denied write never lands
  locally in the first place. This is a UX/early-feedback layer only — it fails open
  on infra errors and can be bypassed — so the server and materialization checks
  below remain the authoritative enforcers against tampered or offline clients.
- **Push violation (Tier 1, server):** the entry is refused **per entry**, classified
  as `"policy"`, and reported in the `putEntries` response
  (`RejectedPutEntry.rejectionClass`, see network-sync-protocol.md §5.7.6). The push
  itself completes and the scan cursor advances, so one withdrawn right cannot block
  a database's sync. Advancing has a price the caller must pay: the sync will not
  offer the entry again, so it is written to the quarantine log (§10.1) instead.
  Entries are judged one by one: when a document's `doc_create` is refused, a later
  `doc_change` of it that no rule denies is still accepted. Replicas only list a
  document once they hold its `doc_create` (or a snapshot), so such changes stay
  inert, and they complete the document should the create be accepted later.
  Syncs transfer the `doc_create` entries of each scan page before the rest, so
  parallel transfer batches cannot deliver a change ahead of its create.
- **Materialization violation (Tier 2, client):** the entry is **not materialized**;
  its bytes remain in the append-only store but are excluded from queries and from
  re-sync, and the event is added to a per-tenant quarantine/audit log that Haven can
  display (§10.1).
- **Tier 2 is a pure, deterministic function** — this is what keeps "quarantine on
  receipt" compatible with eventual consistency. The verdict for an entry is computed
  purely from:
  1. the **entry** itself (its decoded change and signed metadata),
  2. the **directory state at the entry's trusted time** (`receivedAt`), obtained
     from the directory-state node covering that time (section 8), and
  3. the set of **causally-prior _accepted_ entries** (which defines the `before`
     state for `when: "before"` clauses).

  Group memberships are part of (2), nested groups and wildcard members included,
  for rules that name a group as well as for `memberOfFieldGroup`, `${user.groups}`
  and `${user.usernames}`. Somebody who leaves a group keeps the changes accepted
  while they were a member, and joining a group does not validate changes that were
  rejected before. An entry without a receipt is judged with the current members, so
  a removed member cannot bring in changes with an old local clock.

  Because all three inputs are identical on every honest replica that has synced up
  to the same point, every replica computes the **same accepted set** and the **same
  `before` state**, and therefore the same verdict. There is no wall-clock input
  (`${now}` was removed for exactly this reason): any time notion is pinned to the
  entry's trusted time.
- **Dependent handling (cascade-quarantine).** When an entry is quarantined, every
  entry that **causally depends on** it (transitively, via Automerge change deps) is
  also quarantined — a replica never materializes a change whose ancestor it rejected.
  The accepted set is thus always a causally-closed prefix, identical across replicas.
  (We cascade rather than try to rebase the subtree; rebasing would not be
  deterministic across replicas.)
- **Snapshots (`doc_snapshot`).** A snapshot adds no new information — it just
  combines already-verified heads. A snapshot is **trusted** iff **both**: (a) every
  head it covers (`snapshotHeadHashes` / `snapshotHeadEntryIds`, already present in
  `StoreEntryMetadata`) maps to an **already-trusted** entry, **and** (b) when the
  client decodes the `doc_snapshot` payload, the **Automerge heads of the decoded
  snapshot equal the covered dep heads declared in the store entry**. This head-match
  check is **mandatory** (not an optional setting): it guarantees the snapshot is a
  faithful checkpoint of exactly the verified history and cannot smuggle content the
  author was not allowed to write. A snapshot that fails either check is quarantined,
  and the underlying heads are materialized from their individual trusted entries
  instead. Authoring a snapshot is governed by `denyDocSnapshot` (admin-only by
  default).
- **What uses the current members instead.** Whatever decides what somebody may do
  *now*: the read gate (`doc_read`), the read scope (`doc_read_all`), deposits
  (`doc_deposit`), the server's check of a push, team databases, guest tickets,
  assistant use, and the recipients of keys, apps and setup policies. Leaving a group
  takes effect there at once.
- **Update from versions that judged with the current members.** The first open of a
  database finds the entries whose signer was in other groups at their trusted time
  than today and judges only their documents again: cached copies are dropped and the
  documents are emitted again, so views, the summary and the full-text index follow,
  and the quarantine log is corrected when they are read. Changes that were rejected
  only because their author left a group later come back; changes that were visible
  only because their author joined a group later are quarantined.
- **Lists.** Document ids, queries, totals, views, the changefeed and full text agree
  with `getDocument()` about what is deleted, in the live database and in time travel:
  a refused deletion does not remove a document from them, a refused undeletion does
  not bring one back. The index behind them is built from metadata; only documents
  with a deletion or undeletion are judged from their contents when they arrive.
- **History index.** Trends, spans, agent runs and past states from the history
  index only know entries that pass this judgment; when a change of the directory
  can alter a verdict, the affected documents are judged again
  ([History index, "Access control"](history-index.md#access-control)).
- **Purge.** Purging document history (`purgeDocHistory()` /
  `publishDocHistoryPurge()`) is an inherently admin-only operation: a purge
  request is only honored when it carries the tenant admin's signature, so it
  is authorized by the admin key directly rather than by a policy `deny*` flag or
  ACL rule. A purge request from a non-authorized signer is ignored. A purge
  request is published as an access-control document
  (`acl_dochistorypurge_<requestId>`) whose `dbId` and `docIds` are stored in
  cleartext inside the `$publicinfos` envelope so the sync server can execute the
  purge and reject re-pushes of the removed documents; the optional `reason` is
  encrypted with the tenant key. Anyone may prepare a request (and export an
  `mdb://doc-history-purge/...` URI), but only the admin signature makes it
  effective. Use `listDocHistoryPurges()` to enumerate pending requests and
  `deleteDocHistoryPurge(requestId, ...)` to withdraw one before it is acted on.
  Executing a request (server: `executePendingPurges`; client:
  `MindooDB.purgeDocumentHistory()`) removes the document's docs-store entries
  and those of its attachment chunks no other document still references: an
  in-place copy's history keeps pointing at the source's chunks (visible in the
  signed cleartext `attachmentRefs`), and content blobs shared through
  deterministic attachment encryption stay while another entry uses them. On a
  client it also drops cached documents, summary values, full-text tokens and
  time-travel snapshots of the document. Entries of a purged document are
  refused wherever they would be stored again: server pushes, client pulls
  (`pullChangesFrom`, via `MindooTenant.getPurgedDocumentIds()`), server pull
  replication (which also executes purge requests that arrive with a pulled
  directory) and Haven's Iroh peer listener.

### 10.1 The quarantine log

Both refusals above leave a device holding a change that exists nowhere else. The
same situation from two directions:

- **Outbound** — the device wrote it (or received it over peer-to-peer sync and
  merged it), tried to push it, and the server said no. The push advanced past it,
  so nothing will offer it again.
- **Inbound** — it arrived from another device and Tier 2 refused to materialize it,
  so it sits in the local store without appearing in any query.

From the user's side those are one complaint — *a change that exists but has not
arrived* — so they are read through one view, `QuarantineViewRecord`, discriminated
by a `direction` field. They are *stored* differently, because they are different
kinds of fact.

**Inbound records are local.** A materialization verdict is a local computation over
local inputs (§10), so every replica recomputes it independently and there is nothing
to distribute. The log lives in memory and rides along in the metadata checkpoint, so
it survives a restart without a rebuild. Recording it is **group replacement per
document**: a re-materialization pass replaces that document's records wholesale
rather than appending, which makes it idempotent by construction and self-healing
when the verdict changes. Bounded at 200 records per document and 500 documents,
oldest document evicted first.

**Outbound records are documents.** A refusal by the server is a fact about the
tenant that belongs in the tenant's history, not in one device's cache — and the
whole point is to be able to act on it later, possibly from Haven on another device.
Each one is a `qtn_`-prefixed document in `userdirectory`; see the module
documentation of `core/quarantine/QuarantineDocument.ts` for why that database,
why the `default` key rather than `$publicinfos`, why the doc id folds in the
author's key fingerprint, and why a record **must be verified on read** before it is
believed. In short: the record must not live in the database whose write right was
just withdrawn, every tenant member may audit it, the hoster may not read it, and
since any member can write a `qtn_` document saying anything, an unverified record is
a way to put words in someone else's mouth.

Caps on both sides exist because a refused write normally drags its causal dependents
along (§10), so one refusal can mean a long list. One record per (author, database,
document, class) carries up to `MAX_QUARANTINED_ENTRY_IDS` = 200 entry ids plus an
`omittedEntryCount`; the list is there to find the entries again, and a bounded one
does that just as well.

**Re-submitting.** `resubmitQuarantinedEntries()` offers the recorded entries to the
target store directly rather than rewinding a cursor, and only for the classes where
trying again can succeed (`isResubmittableRejection`: `"policy"` and
`"untrusted-key"`). Two exclusions are worth stating explicitly because they are not
about saving a round trip:

- **`"purged"` is never re-offered.** The history was erased on purpose, so pushing
  the entry again is an attempt to undo an erasure — a re-submit here works against
  the person who asked for it. This is enforced in the taxonomy, in the core
  re-submit, and again in Haven's UI, so no single missing check re-opens it.
- **`"revoked-key"` and `"signature"` cannot pass.** A retired key needs a
  re-encryption, which is a new entry, and a payload that does not verify never will.

A record is withdrawn only when *nothing* it names is refused again, or when its
entries are gone locally. A partial acceptance deliberately leaves the record
standing: rewriting it would itself be a write, and a write is one more thing to
push. Haven re-submits automatically after a new directory version arrives — that
being the event that can have restored the right — and offers a manual button for the
impatient case.

This walks one realistic policy end-to-end so the moving parts line up. The tenant
has a `crm` database. The rules we want:

1. Everyone in the tenant may **create** CRM contacts, but the creator must put
   themselves into the document's `myeditors` list (checked on the **after** state).
2. A contact may only be **changed** by someone **already** listed in its `myeditors`
   (checked on the **before** state, so a non-editor cannot add themselves in the
   same change).
3. A contact may only be **deleted** by its original creator.
4. The HR group may change anything in `crm` (an escape hatch / supervisor role).

### Setup (admin, once)

```ts
// Enable access control: deny doc lifecycle ops by default in crm.
await directory.setDbAccessPolicy("crm", {
  denyDocCreate: true,
  denyDocChange: true,
  denyDocDelete: true,
}, adminKey, adminPassword);

// Rule 1 — anyone may create, IF they add themselves to myeditors (Tier 2).
// "after" (the default for doc_create): the new doc must include the creator.
await directory.createRule({
  type: "doc_create",
  ruleId: "crm_create_self_editor",
  dbid: "crm",
  withfields: [{ key: "myeditors", op: "containsAny", value: "${user.usernames}",
                when: "after" }],
  users_hashes: ["$everyone"],
  users_encrypted: encryptForDefaultKey(["$everyone"]),
  action: "allow",
}, adminKey, adminPassword);

// Rule 2 — only ALREADY-listed editors may change (Tier 2).
// "before" (the default for doc_change): the editor check runs against the existing
// doc, so a non-editor cannot add themselves in the same change to authorize it.
await directory.createRule({
  type: "doc_change",
  ruleId: "crm_change_if_editor",
  dbid: "crm",
  withfields: [{ key: "myeditors", op: "containsAny", value: "${user.usernames}",
                when: "before" }],
  users_hashes: ["$everyone"],
  users_encrypted: encryptForDefaultKey(["$everyone"]),
  action: "allow",
}, adminKey, adminPassword);

// Rule 3 — only the creator may delete (Tier 1 via $author).
await directory.createRule({
  type: "doc_delete",
  ruleId: "crm_delete_by_author",
  dbid: "crm",
  users_hashes: ["$author"],
  users_encrypted: encryptForDefaultKey(["$author"]),
  action: "allow",
}, adminKey, adminPassword);

// Rule 4 — HR supervisor escape hatch (Tier 1, no withfields).
await directory.createRule({
  type: "doc_change",
  ruleId: "crm_change_hr",
  dbid: "crm",
  users_hashes: [hashGroup("hr")],
  users_encrypted: encryptForDefaultKey(["hr"]),
  action: "allow",
}, adminKey, adminPassword);
```

### Alice creates a contact

```ts
// createDocument with initial values lets the doc_create Tier 2 rule see myeditors.
const contact = await crm.createDocument({
  initialValues: { form: "CRMContact", name: "ACME GmbH",
                   myeditors: ["cn=alice/o=acme"] },
});
```

- **Local check (Scenario A):** baseline is *deny*. Rule 1 matches (`$everyone`),
  and its `withfields` passes because the **after** state's `myeditors` contains
  Alice → **allowed**.
- **Push (Scenario B):** Rule 1 is Tier 2, so the server only confirms Tier 1
  (`$everyone`, db `crm`, op `doc_create`) is not denied, then witnesses the entry.
- If Alice had forgotten to add herself, the local create would have been **denied**
  with `matchedRuleId: "crm_create_self_editor"` and never reached the server.

### Bob (not an editor) tries to change it

- **Local check:** Rule 2 matches by `$everyone`, but its `withfields` fails because
  the **before** state's `myeditors` does not contain Bob → no allow rule applies →
  baseline *deny* → **denied** locally; the SDK greys out the edit via
  `canDo("doc_change", "crm", contact)`. Note this holds even if Bob's change tries to
  add himself to `myeditors`: the editor check runs against the document *before* the
  change, so self-insertion cannot authorize the edit.
- If a tampered client authored the change anyway, the **server** lets it through
  Tier 1 (it can't see content), but **every honest receiver** (Scenario C) re-checks
  Tier 2 on materialization, fails it, and routes the change to quarantine instead of
  applying it. Bob's edit never becomes visible to anyone.

### Alice deletes her contact

- **Server check (Tier 1):** Rule 3 matches via `$author` — the `doc_create` entry's
  `createdByPublicKey` resolves to Alice, and so does the delete's signer → **allowed**
  and witnessed. A delete signed by anyone else fails Tier 1 at the server and is
  rejected on push.

### A member of HR changes any contact

- **Server check (Tier 1):** Rule 4 matches the `hr` group hash with no `withfields`,
  so it is fully server-enforced → **allowed** regardless of `myeditors`.

This example shows the division of labor: Tier 1 rules (`$author`, group `hr`) are
enforced at the server and survive a malicious client; Tier 2 rules (the `myeditors`
content checks) are enforced by every honest client and quarantined on receipt if
violated.

## 12. Migration and rollout

- **Enabling, disabling, and pre-existing data.** There is no separate epoch
  marker. The append-only history of `acl_defaultpolicy` (and the per-DB policies) is
  itself the source of truth for when access control was active:
  - The **first policy revision that sets a `deny*` flag** is the de-facto
    activation point. Its trusted time is derivable from directory history, so
    nothing extra needs to be stored.
  - An entry whose **trusted time precedes any restrictive policy** resolves against
    the implicit all-allow default — so pre-existing data created before ACL was
    enabled is allowed automatically, with no grandfathering logic.
  - **Temporary disable** = set `disableAllAccessChecksAndPolicies: true`, then
    revert it later. Every entry whose trusted time falls in that window is judged by
    the disabled policy and the window is fully reconstructable (and auditable) from
    the append-only directory history.
  - This relies on the **trusted-time** definition (`receivedAt` if present, else
    `createdAt`): each entry is evaluated against the policy state as of its trusted
    time. Because a not-yet-witnessed local entry uses `createdAt` only until it is
    pushed — at which point the witness stamps a real `receivedAt` — a malicious early
    `createdAt` cannot be used to slip a change past a restrictive policy.
- **Capability negotiation.** `GET /sync/capabilities` advertises
  `supportsAccessControlV1` and `serverTime`. Older clients may still pull (the
  server enforces Tier 1 on push regardless). A per-tenant **strict mode** can refuse
  pushes from clients that do not understand witness fields; new tenants may start in
  strict mode.

## 13. Read access control

Sections 1–12 govern **writes** (who may create/change/delete). Read access is the
mirror image: who may *see* already-encrypted data. In the current model read access is
**key possession**: a document is readable iff the reader's `KeyBag` holds a key that
decrypts it. There is no read-policy / read-rule subsystem and no per-entry server read
evaluator — those were removed. Two mechanisms remain, both admin-signed and
`$publicinfos`-encrypted so the sync server can read the metadata it needs:

1. **Key distribution** (`acl_keydistribution_<keyId>`, §13.2/§13.6) — the authoritative
   `pushto` / `pullfrom` lists and version manifest per key. Clients **reconcile** their
   KeyBag against the directory head: import keys pushed to them, remove keys revoked from
   them.
2. **Per-user revoked-key blacklist** (§13.3) — derived from the `pullfrom` lists, the
   sync server silently withholds entries for a user's revoked `decryptionKeyId`s and
   rejects pushes carrying them. This is a defence-in-depth bandwidth/forward-secrecy
   gate, **not** the confidentiality boundary — ciphertext without the key is unreadable
   regardless of the server.

### 13.1 What read revocation can and cannot do

The author's Ed25519 signature is computed over the **ciphertext** (`signPayload`
runs on the encrypted payload; verification checks the encrypted bytes). History
therefore **cannot be re-encrypted in place** without destroying authorship. Read
revocation is consequently forward-looking and has three mechanisms:

1. **Remove the key from the user** — `pullfrom` causes the client to drop the key from
   its KeyBag; the server stops delivering (and rejects pushes of) entries under that
   key id for that user. A removed-but-dishonest client that kept a key copy can still
   decrypt *old* ciphertext it already holds — see rotation below.
2. **Cooperative local purge** — dropping the key triggers `reconcileKeyVisibility`,
   which forgets the now-inaccessible documents (purges materialized plaintext, marks the
   index entries inaccessible) so they leave caches and views.
3. **Rotate (the only cryptographic cutoff)** — mint a new key version and distribute it
   to the remaining recipients only, so future writes use a version the removed user
   never received. Destroying a symmetric key entirely (crypto-shred) makes every entry
   under it permanently unreadable everywhere (tenant-wide erasure; designed separately).

There is no in-place re-encryption of history, and field-level read control remains
future work (section 15).

### 13.2 Schema (all `form: "accesscontrol"`, `$publicinfos`-encrypted)

So the sync server can read the metadata it needs, every read document is encrypted with
`$publicinfos` (the server holds that key) and carries only **metadata** — never
plaintext document content. There is a single read document type:

- **Key distribution** — id `acl_keydistribution_<keyId>` (one singleton document
  per key; supersedes the former per-recipient `acl_keydelivery_*` model). Publish
  is always an upsert of the key's full desired distribution state. See §13.6 for
  the authoring flow and the reconcile contract.
  - `type: "keydistribution"`, `keyId`, `preparedByPublicKey` (the key-holder who
    wrapped the material; audit trail).
  - `keyVersions: Array<{ createdAt, fingerprint }>` — the **manifest** of
    distributed versions. `fingerprint` = SHA-256 hex of the raw key bytes. It is
    the authoritative list of what this distribution delivers on **push**: imports
    verify unwrapped bytes against the fingerprint. (On **pull**, revocation is
    whole-key — see §13.6 — so the manifest is not consulted for removal.)
    `createdAt` is the version's cross-device identity and may be absent; the
    KeyBag's `addedAt` stamp is per-device local state and is never distributed
    (both timestamps: `specification.md` → KeyBag).
  - `title_encrypted` / `comment_encrypted` (+ `_key: "default"`) — display
    metadata encrypted with the **tenant default key**, opaque to the sync server.
  - `pushto_users_hashes: string[]` — users whose KeyBags receive the key.
    `pushto_users_encrypted` (+ `_key: "default"`) is an index-aligned encrypted
    JSON array of the plaintext usernames (display aid; hashes stay authoritative).
  - `pushto_users_keys: Record<"<userHash>|<deviceEncKeyFingerprint>",
    Record<versionFingerprint, wrappedKey>>` — the wrapped material, one entry per
    **active device** of each pushto user, with `wrappedKey = RSA-OAEP(keyBytes,
    device encryption public key)`. **Every device entry covers all manifest
    versions** (validated at publish): a recipient must be able to materialize any
    document encrypted under any distributed version.
  - `pullfrom_users_hashes: string[]` (+ optional `pullfrom_users_encrypted`) —
    users whose KeyBags must **not** hold the manifest's versions. No device keys
    are needed for a revocation. `pushto` and `pullfrom` are disjoint within the
    doc (validated; pull wins as the merge tie-break).

### 13.3 Server-side per-user revoked-key blacklist

The sync server derives, per principal, the set of **revoked decryption key ids** from
the `pullfrom_users_hashes` lists at the directory head (matched against the
authenticated user's `usernameHashCandidates`, excluding the protected key id
`$publicinfos`). This set is the only read-side enforcement the server performs — there
is no general read-policy evaluator. It is computed from the cached distribution state
(see §13.6 cache), so it is O(cache size) with no per-request document scans. The tenant
`default` key may appear on the blacklist when a distribution pulls it from a user.

- **Pull (silent omit).** All read endpoints — `handleFindNewEntries(ForDoc)`,
  `handleFindEntries`, `handleScanEntriesSince`, `handleGetEntries`, `handleGetAllIds`,
  `handleHasEntries`, `handleResolveDependencies` — drop any entry/id whose cleartext
  `decryptionKeyId` is in the caller's revoked set. Omission is silent (not an error) so
  a revoked entry simply ceases to exist for that user. `handleGetEntryMetadata` **fails
  closed**: it refuses metadata for a revoked entry rather than returning it.
- **Push (reject).** `handlePutEntries` rejects any entry whose `decryptionKeyId` is in
  the caller's revoked set with `ACCESS_DENIED`, so a revoked-but-dishonest client cannot
  re-upload data under a key it lost.
- **Directory is exempt.** The `directory` database is never blacklisted — it carries the
  distribution documents the blacklist itself is derived from and must always sync.

Wiring: `TenantManager.buildRevokedKeyResolver()` provides a `ServerRevokedKeyResolver`
to `ServerNetworkContentAddressedStore` (skipped for `dbId === "directory"`), which calls
`directory.getRevokedDecryptionKeyIdsForSigningKey(signingKey)`.

This gate is **not** the confidentiality boundary. Ciphertext without the key is
unreadable, so the blacklist is a forward-secrecy / bandwidth measure layered on top of
the cryptographic cutoff (key removal + rotation, §13.1).

### 13.4 SDK-driven reconcile (automatic, after every directory pull and on bring-up)

Reconcile lives **in the SDK**, not just the Haven UI, so standalone apps using the
`mindoodb` npm package get it for free. `BaseMindooTenant.reconcileKeyDistributionsForCurrentUser()`
runs two independent passes against the directory head:

- **Revoke pass (no key required).** Take the revoked key-id list from the head cache
  (`directory.getRevokedDecryptionKeyIdsForUser(username)`) and bulk-call
  `removeNamedDecryptionKey(keyId)` for each. This is a no-op when the key is absent, so
  it is idempotent and needs no bag-vs-head fingerprint diff. Removing a key drives
  `reconcileKeyVisibility`, which forgets now-inaccessible documents.
- **Import pass (needs the encryption private key).** For `pushto` entries addressed to
  this user's devices, unwrap each manifest version, verify the bytes against the
  fingerprint, and merge the missing versions (idempotent, never destructive). The key
  comes from `getEncryptionPrivateKeyForReconcile()` — an injected session key
  (`setSessionEncryptionKey`, used by live-session hosts like Haven) or the
  password-derived key. If neither is available (locked), imports are skipped with a
  warning; the revoke pass still runs.

**Triggers (run-always, idempotent).** A directory-only "dirty" check is insufficient:
the regression to defend against is a user restoring an *older KeyBag backup that still
contains revoked keys*, which happens with no directory change — and `KeyBag.load()`
replaces keys silently (no `onChanges`, no cursor bump). So reconcile runs:

- on directory **bring-up / open** (first `getDirectoryDB` use), and
- after each directory **`pullChangesFrom`** (including a no-op pull that transfers
  0 new entries — Device 2 often already has the distribution document from
  bootstrap, then imports the User-Key later from `userdirectory`), and
- after each **`userdirectory` `pullChangesFrom`**, once the User-Key is in the
  session, so `default` can be unwrapped from `acl_keydistribution_default`
  without requiring a second directory transfer.

`reconcileKeyDistributionsForCurrentUserSafe()` wraps it with a single-flight in-flight
flag (the only guard) so reconcile's own `getDirectoryDB` / `updateUnifiedCache` /
`syncStoreChanges` calls do not recurse. It is best-effort (`try/catch`) and never blocks
or fails sync.

**Persistence.** Key mutations from reconcile fire `keyBag.onChanges`. Hosts must persist
the in-memory bag on that signal — the SDK holds it in memory only. Haven subscribes via
`registerKeyBagPersistence` (debounced save onto the identity record); this also
self-heals a restored backup, because the revoke pass's removal emits `onChanges` and the
cleaned bag is re-saved over the restored one.

**Backfill ordering.** A grant surfaces without an explicit re-pull by the natural sync
sequence: sync `directory` → reconcile imports the key → the next content-DB pull (the
server no longer blacklists it) delivers the previously-withheld entries → reveal-on-add
surfaces them. Hosts that sync the directory and content DBs in one cycle therefore see
newly granted documents on the following content-DB pull.

### 13.5 Changefeed: inaccessible vs deleted

Dropping a key marks the affected index entries **inaccessible** (plaintext purged). Both
changefeeds emit a removal signal so consumers (e.g. virtual views) drop the documents:

- `iterateChangeMetadataSince` already yields every index entry with `isDeleted: true`
  for inaccessible rows — `MindooDBVirtualViewDataProvider.update()` calls
  `removeEntry(docId)` on those, so views update with no extra refresh.
- `iterateChangesSince` (full-body feed) previously **skipped** a now-inaccessible doc,
  giving incremental consumers no removal signal. It now emits an **inaccessible
  tombstone** instead: `isDeleted() === true`, `isAccessible() === false`,
  `getData() === {}`, `getHeads() === []`, no attachments. `getData()` returns `{}`
  (rather than throwing) so full-scan consumers that branch on `data.form` / `data.type`
  simply skip it.

`MindooDoc.isAccessible()` lets consumers distinguish a genuine deletion
(`isDeleted && isAccessible`) from a missing-key situation (`isDeleted && !isAccessible`).
Normally-loaded docs report `true`.

### 13.6 Admin-blind key distribution

Granting read access usually means giving a user a key. The **key distribution** model
(`acl_keydistribution_<keyId>`, §13.2) is a declarative, auditable evolution of the old
key-push: one admin-signed document per key holds the authoritative `pushto` / `pullfrom`
lists and a version manifest, and every syncing client **reconciles** its KeyBag against
the directory head. A single unified dialog authors a distribution; the admin step and
the key-holder prepare step are the same form.

**Authoring (any user).** Pick a `keyId` (locked after first save), set title/comment,
and choose recipients. A key-versions section reads `createdAt` + `fingerprint` from the
caller's KeyBag (refreshable). If the current identity **holds** the key,
`wrapKeyForUserDevices(keyId, username)` RSA-OAEP-wraps **every** manifest version to
**each** of the recipient's active device encryption keys, producing the
`"<userHash>|<deviceFingerprint>" → { versionFingerprint → wrappedKey }` map; if not, the
versions are read-only and only **removal** (move to `pullfrom`) is possible.

**Finalize, two paths from the same form:**

1. **Has admin id + password** → `publishKeyDistribution(input, adminKey, adminPassword)`
   signs and upserts the `acl_keydistribution_<keyId>` document. The admin only ever
   handles the **wrapped** bytes — an admin outside the recipient set can never unwrap
   the key (admin-blind).
2. **No admin rights** → export the full unsigned document (incl. the locally wrapped
   material) as an `mdb://key-distribution/...` **request URI**
   (`encodeKeyDistributionRequest`). An admin imports it
   (`decodeKeyDistributionRequest`), reviews/edits, then signs and saves — letting a
   normal key-holder do the heavy lifting and hand a ready-to-sign request to the admin.

**Reconcile (every syncing client, after each directory pull and on bring-up; §13.4).**
A pure, idempotent function of (directory head cache, local bag). Driven from the cached
distribution state, matched against the user's `usernameHashCandidates`:

- **Me in `pullfrom`** → remove the whole key id from the bag via
  `removeNamedDecryptionKey(keyId)` (a no-op when absent; refuses `$publicinfos`).
  This purges the local scope (plaintext + index
  tombstones) through the existing key-visibility machinery. Pull wins on any list
  overlap. (The revoke pass takes its key-id list straight from
  `getRevokedDecryptionKeyIdsForUser`, so it needs no per-doc scan or fingerprint diff.)
- **Me in `pushto`** → look up my `"<myHash>|<myDeviceFingerprint>"` entries, RSA-unwrap
  each version, **verify the bytes against the manifest fingerprint** (reject + log on
  mismatch), and merge the missing versions (idempotent, never destructive). This
  triggers the existing **reveal-on-add** path so newly readable documents surface.

Push is a version merge, never destructive; destruction happens only via explicit
`pullfrom`. Self-healing: a locally deleted pushed key is re-imported on the next
reconcile. `$publicinfos` is rejected as a distribution `keyId` at publish time and
guarded again in the client reconcile. The tenant `default` key **may** be distributed
(including `pullfrom`, which strips content access). Manual key sharing (`sharePassword`)
continues to work unchanged.

**Rotating `default` (and any named key) via the distribution doc.** Because
`default` is an ordinary distribution `keyId`, a key-holder who already has it can
mint a new version in their local KeyBag (`createDocKey(tenantId, "default")`), then
republish `acl_keydistribution_default`. Publish re-reads the bag's version manifest
and RSA-wraps **every** version to **every** active device of each `pushto` user.
After the next directory sync, recipients reconcile and merge the new version
(idempotent); encrypt prefers the newest version while older versions remain for
history. Minting alone does nothing until the distribution document is republished.
Join-response URIs are not required for this push — the distribution doc is the live
channel. Forward secrecy when *removing* a recipient still needs `pullfrom` plus a
new version for the remaining set (§13.1).

**Managed status is derived, not persisted:** a key id is *managed* iff its distribution
document exists at the local directory head and lists the user in `pushto`. The KeyBag
format is unchanged; clients compute the badge and the export/duplicate/rotation
guardrails from the directory. The guardrail is **UX-level only** — there is no
cryptographic way to stop a user who legitimately holds a key from exfiltrating it.

**Rotation is the only cryptographic cutoff.** The server blacklist (§13.3) withholds
*future* delivery, but a revoked-but-dishonest client that kept a key copy can still
decrypt
*new* ciphertext encrypted under a version it already holds. The cryptographic remedy is
to **rotate**: mint a new key version and distribute it to the remaining recipients only,
so future writes use a version the removed user never received. The authoring dialog
therefore offers "remove & rotate" as the default revocation gesture.

### 13.7 Public API additions

On `MindooTenantDirectory`:

- `wrapKeyForUserDevices(keyId, username) → { username_hash, devices }` (key-holder;
  wraps every manifest version to each of the user's active device encryption keys),
  `publishKeyDistribution(input, adminKey, adminPassword)` (admin-blind upsert of
  `acl_keydistribution_<keyId>`), `listKeyDistributions() → KeyDistributionView[]`
  (decrypts the `*_encrypted` blobs when the tenant key is held; null-tolerant),
  `deleteKeyDistribution(keyId, adminKey, adminPassword)`,
  `getManagedKeyIds() → string[]` (key ids the active user receives via `pushto` at
  head). The `mdb://key-distribution/...` request
  URI is built/parsed with `encodeKeyDistributionRequest` /
  `decodeKeyDistributionRequest`. The client reconcile is NOT a directory method:
  it runs only through `MindooTenant.reconcileKeyDistributionsForCurrentUser()`
  (below), which sources the RSA session key from the tenant itself (no foreign
  key crosses the directory API) — see §13.4.
- `getRevokedDecryptionKeyIdsForUser(username) → string[]` and
  `getRevokedDecryptionKeyIdsForSigningKey(signingKey) → string[]` — the per-user
  revoked-key set the server blacklist (§13.3) and the client revoke pass (§13.4) both
  read; derived from the cached `pullfrom` lists, protected ids excluded.

On `MindooTenant`:

- `setSessionEncryptionKey(cryptoKey)` (prime the session encryption key so reconcile's
  import pass can unwrap without a password), `reconcileKeyDistributionsForCurrentUser()`
  and its single-flight wrapper `reconcileKeyDistributionsForCurrentUserSafe()` (the
  SDK-driven driver, §13.4). Hosts persist the mutated bag by subscribing to
  `keyBag.onChanges`.

On `MindooDoc`:

- `isAccessible() → boolean` — `false` only for changefeed tombstones whose key the
  current KeyBag cannot resolve (§13.5); `isDeleted()` is also `true` in that case so
  legacy consumers still drop the doc.

Server wiring (`ServerNetworkContentAddressedStore` / `TenantManager`):
`ServerRevokedKeyResolver` + `buildRevokedKeyResolver()` plumb the revoked-key set into
the read/push handlers (skipped for the `directory` database).

`listRules` (the write-side listing, section 9) carries decrypted `targets`
(usernames/groups) for display.

### 13.8 App distribution

App distribution reuses the key-distribution machinery to push **Haven
application registrations** to a tenant's members. One admin-signed document per
app (`acl_appdistribution_<appId>`, §13.2-style singleton) holds the
authoritative `pushto` / `pullfrom` lists plus the encrypted app payload, and
every Haven client reconciles its local applications list against the directory
head after the directory database syncs.

The payload is **not** key material — apps carry no secret — so there is no
RSA-wrapping and no server-side blacklist. Instead the document stores the
registration JSON in `appdata_encrypted` and the display fields
(`appid_encrypted`, `version_encrypted`, `title_encrypted`, `comment_encrypted`)
under the tenant `default` key, so the sync server sees only ciphertext. The
document envelope is `$publicinfos` like every ACL doc, which keeps the recipient
hash lists server-readable (harmless: the server never serves apps).

**Recipients support users *and* groups.** Each of `pushto` / `pullfrom` carries
a user-hash list and a group-hash list (with `*_encrypted` display companions).
Group hashes are written as the v3 hash of the normalized group name — the same
value a member's group-name candidate produces — so membership is resolved
**client-side at reconcile time** against the directory head: changing a group's
membership changes who installs the app without re-publishing. As with keys,
`pullfrom` wins on any overlap.

**Authoring (admin).** `publishAppDistribution(request, adminKey, adminPassword)`
validates the structural invariants (non-empty `appId`; `pushto`/`pullfrom`
disjoint per user and per group), checks every `pushto` user has an active grant,
encrypts the fields, hashes the user/group names, and admin-signs the upsert. The
unsigned request can also travel as an `mdb://app-distribution/...` URI
(`encodeAppDistributionRequest` / `decodeAppDistributionRequest`) so a non-admin
app author can hand a ready-to-sign request to an admin.

**Reconcile (every Haven client, after each directory sync).**
`getAppDistributionsForCurrentUser(username)` returns a plan `{ have, notHave }`:
`have` lists the apps the user is entitled to (matched by `pushto`
user/group and not by `pullfrom`) with their decrypted `version` and `appData`;
`notHave` lists every other distributed app id. Haven then installs missing apps,
replaces an app whose distributed `version` differs from the local one, and
removes any policy-managed app the user is no longer entitled to. In the local
applications list the registration's app id is prefixed `tenantId\appId` so its
origin tenant is clear, and policy-managed apps cannot be edited or removed (only
duplicated, which produces an unmanaged local copy with a fresh random id).

**Public API additions.** On `MindooTenantDirectory`:
`publishAppDistribution`, `listAppDistributions` (decrypts the `*_encrypted`
blobs when the tenant key is held; null-tolerant), `deleteAppDistribution`,
`getAppDistributionsForCurrentUser` (the reconcile plan), and `getManagedAppIds`
(the `have` app ids; managed status is derived, never persisted).

## 14. Enterprise deployment guide and best practices

Sections 1–13 describe the *mechanism*. This section is *operational* guidance for
rolling the policy system out in a real, locked-down enterprise tenant. It introduces
no new primitives — it tells you which of the existing ones to reach for, in what
order, and which mistakes turn a strong design into a false sense of security.

### 14.1 The one rule that governs everything

Internalize the two-tier model (section 2) before you write a single policy, because
every good decision below follows from it:

> **Tier 1 is cryptographically enforced against everyone — including a tampered
> client. Tier 2 protects the integrity of your organization's data across every
> client that runs the official software, and contains, audits, and lets you reverse
> the rare violation.**

Both tiers are real protection; they simply do *different jobs*, because the
zero-trust server can never read document content.

| You want to guarantee… | Tier | Enforced by | What a tampered author can do |
|------------------------|------|-------------|-------------------------------|
| *who* may write (user/group/`$author`) | Tier 1 | server + crypto | nothing — the push is refused and cannot propagate |
| *which database* a write lands in | Tier 1 | server + crypto | nothing — refused at push |
| *which databases exist* (`databaseCreationPolicy`) | Tier 1 | server + crypto | nothing — refused at push |
| *who may read* a document | crypto | key possession | nothing — ciphertext is unreadable without the key (§13) |
| *what the content looks like* (`withfields`) | Tier 2 | every honest client, on receipt | author locally; **every honest client quarantines it on materialization**, so it never becomes visible, cascades to no dependents, is logged, and the author is revocable |

**What Tier 2 genuinely buys you.** A `withfields` violation is not "caught late" — it
is *never applied* by any honest client. On receipt the entry is routed to quarantine,
excluded from queries and from re-sync, and every change that causally depends on it is
quarantined too (section 10). Because the whole tenant is the official-app population,
this keeps the organization's shared, materialized state well-formed and authorized.
A malicious client's garbage stays inert in the append-only store, visible to no one,
surfaced in the quarantine/audit log, and the author can be cut off at Tier 1 by
revoking their keys. The blast radius is **bounded, isolated, auditable, and
reversible** — which is exactly the protection an organization wants.

**Where to reach for Tier 1 / key-scoping instead.** Two guarantees are *structurally*
outside what content rules can deliver, so model them at Tier 1:

- **Confidentiality.** Quarantine governs *writes/materialization*, not *reads*. "User
  X must never *read* Y" is a key-possession concern (section 13) — give X the key or
  not — never a `withfields` rule.
- **A guarantee the *server* must enforce, or that must hold even on the violator's own
  device.** The server cannot see content, so identity / database gates (Tier 1) are the
  lever — most powerfully by **scoping the encryption key** (section 14.4), the strongest
  control in the system.

A related subtlety to keep in mind when *designing create-time content rules*: a
`doc_create withfields` clause is evaluated against the "after" state, which is empty
for custom (fixed) document ids (their first change is a content-free convergence seed,
sections 9.1, 6.3). So create-time content validation belongs on generated-id documents
(`initialValues`, with or without `idPrefix`) or on the first `changeDoc`; for fixed-id
documents, gate creation by identity and key (Tier 1) instead.

### 14.2 Bootstrap sequence (recommended order)

Set a tenant up once, in this order, so each step rests on the previous one:

1. **Publish to your server first.** The first push registers the server's signing
   key as a trusted witness (section 6.4). Without a witness there is no trusted time,
   and Tier 1's offline-clock guarantees (section 4) do not hold.
2. **Turn on strict mode and a tight clock-skew tolerance.** New tenants should start
   in strict mode (refuse pushes from clients that do not understand witness fields,
   section 12) with a conservative `skewToleranceMs` (section 4).
3. **Define groups and the identity model** (section 14.3) before rules, so rules can
   target groups rather than individuals.
4. **Create your encryption keys and key-distribution plan** (section 14.4) before
   data is written, because keys are hard to retrofit.
5. **Write the policies and rules**, starting from deny baselines per database
   (section 14.5), validating each with a dry run (section 14.9) before enforcing.
6. **Lock down database creation** with `databaseCreationPolicy: "directory-restricted"`
   (section 6.7) once you know which databases you need.
7. **Enable defense-in-depth re-checks** (`clientSideTier1Recheck`, section 4) for
   high-security tenants.
8. **Stand up your audit process** (section 14.10) so you can answer "who could do
   what, when" from day one.

### 14.3 Model identities with groups and the DN hierarchy

- **Target rules at groups, never individuals.** A rule keyed to `hashGroup("hr")`
  keeps working as people join and leave; a rule keyed to a person's hash rots. Group
  membership lives in directory documents that merge across offline edits, names are
  case-insensitive, and nested groups are expanded at evaluation time (section 8.1).
- **Use DN-style usernames and lean on wildcard variants.** `cn=alice/ou=ceo/o=acme`
  expands to `*/ou=ceo/o=acme`, `*/o=acme`, `*` (section 6.5). A single rule targeting
  `*/ou=finance/o=acme` then covers an entire org unit without enumerating members.
- **Least privilege by default.** Start every database from a deny baseline and grant
  narrow allow rules. Reserve broad allows (e.g. an "HR may change anything" escape
  hatch, section 11) for explicit supervisor groups, and keep them Tier 1.
- **Keep `$admin` rare.** Admin bypasses many checks; it is the root of trust, not an
  everyday role.

### 14.4 Make the encryption key the primary boundary (read *and* write)

Key scoping is the strongest control in the system because it is enforced by
cryptography and the server, not by client cooperation:

- **Use a named key (not the shared default) for sensitive databases.** Set a
  per-database `defaultCreateKeyId` to a named key with a narrower audience (section 6.6)
  and distribute it only to that audience, so the documents are unreadable to everyone
  else — the lever to reach for when a `withfields` create rule would be too weak
  (section 14.1).
- **One key per sensitivity domain.** Model "who can read what" as "who holds which
  key" — read access *is* key possession (section 13). Distributing a key (`pushto`)
  grants read; revoking it (`pullfrom` + rotation) removes it, and the server's
  per-user revoked-key blacklist (section 13.3) stops delivering that key's entries.
- **Distribute keys admin-blind.** Author an `acl_keydistribution_<keyId>` document
  (section 13.6) — directly with admin credentials, or by importing a key-holder's
  `mdb://key-distribution/...` request URI — so an admin can grant read access
  without ever seeing the key. Recipients reconcile it into their KeyBags on sync;
  revoke with `pullfrom` + rotation.
- **Set `defaultCreateKeyId` for ergonomics, not security.** It removes the hardcoded
  `"default"` fallback so app code need not pass a key (section 6.6), but the server
  never selects keys — key possession (distribution + rotation) is the authority.
- **Understand the revocation limits.** Read revocation is forward-looking: `pullfrom`
  drops the key from honest clients on reconcile (which forgets the now-inaccessible
  docs) and the server blacklist withholds future delivery, but a dishonest client that
  kept a key copy can still read *old* ciphertext under a version it already holds — so
  **rotate** to mint a version it never received, and remember history cannot be
  re-encrypted in place (section 13.1). Plan key boundaries up front rather than relying
  on after-the-fact revocation.

### 14.5 Write rules that hold under a malicious client

- **Express ownership with `$author`** (Tier 1) rather than an `owner` content field
  (Tier 2) wherever the model is "only the creator may change/delete" (section 6.3).
- **Rely on deny-overrides-allow** (section 7). It is order-independent (rules merge
  via Automerge), so a standalone `deny` rule is an effective, replica-safe kill
  switch for a user or group that no ordering of allows can resurrect.
- **Keep snapshot admin-only** (its default, section 6.1). Loosen it only
  deliberately. (Purge is always admin-only: it is authorized by the admin
  signature, not by a policy flag.)
- **Use `withfields` to protect data integrity across the organization.** It greys out
  illegal edits in the UI (`canDo` / `canChange`, section 9.1) and quarantines both
  honest mistakes and a tampered client's content violations on receipt, so the shared
  state every honest client sees stays valid. Reserve Tier 1 / key-scoping for the two
  jobs content rules can't do — *confidentiality* and *server-enforced* invariants
  (section 14.1). Pair `withfields` with `clientSideTier1Recheck` where the *identity*
  decision should be double-checked too, remembering the re-check covers Tier 1 only.

### 14.6 Lock down which databases can exist

Once the database list is known, set `databaseCreationPolicy: "directory-restricted"`
with an explicit `allowedDbIds` on `acl_defaultpolicy` (section 6.7). This is enforced
both at the client open path and at the server sync choke point, with the admin
exempt. It is the difference between "anyone
can spin up an ungoverned database" and "only the databases we intended exist".

### 14.7 Server and witness trust

- **Run a witness you control** and add its key to the trusted-witness list; treat
  witness rotation as "add the new, drop the old" (section 6.4).
- **Dual-control is automatic:** a witness never stamps its own authored entries
  (section 5.1). Keep server signing keys and admin keys separate.
- **Receipt validation is on by default** (per-witness monotonicity + wall-clock
  sanity, section 5.4); do not disable it. A compromised witness that backdates
  `receivedAt` is the one thing that can subvert trusted-time, and these checks bound
  the damage.
- **p2p caveat:** with no server there is no inherently trusted witness (section 5.3).
  For serverless groups, either run a small witness peer the admin signed in, or accept
  that Tier 1 is enforced locally only.

### 14.8 Lifecycle runbook: onboarding, rollover, revocation, wipe

| Event | Action | Mechanism |
|-------|--------|-----------|
| New user | the join-request flow registers the grant and publishes the person's User-Key document; pass `allowDeviceSelfGrant: true` to also name their device self-grant key | section 6.5, userkeys.md §3, §9.4 |
| New device of an existing person | `addUserKeys` (or the join-request flow) appends a key pair, optionally labeled. It syncs, but reads only after the person approves it on one of their own devices, which wraps their User-Key to it | section 6.5, userkeys.md §4 |
| New device, person has device self-grant | nothing for the admin: one of the person's devices calls `issueDeviceCertificate`; the device syncs, writes and reads at once. It does not appear in `userKeyPairs`; `listCertifiedDevices` shows it | userkeys.md §9.6 |
| Restore from backup / copied identity | nothing: it is the **same** device (same signing key, same User-Key). Revocation and wipe hit every copy. For a separate device use the new-device path | userkeys.md §9.5 |
| Let a person vouch for their own devices | `setDeviceSelfGrant(username, key)`, key from `tenant.getDeviceSelfGrantPublicKey()` on one of their devices; `null` revokes and keeps what was signed before | userkeys.md §9.4 |
| Require signed User-Key generations (existing tenant) | once all clients sign generations: `requireUserKeyGenerationSignatures()` sets the cutoff to now; new tenants have it from creation | userkeys.md §9.3 |
| User-identity key rollover | append the new signing/encryption pair on the grant, then revoke the old | section 6.5 |
| Doc-key rotation (`default` or named) | mint a new version in the KeyBag, republish `acl_keydistribution_<keyId>` (re-wrap to all `pushto` devices); clients merge on reconcile | sections 13.1, 13.6 |
| Revoke a device | `updateUserGrant` moves the pair into `revokedUserKeyPairs` with `revokedAt` | section 6.5 |
| Fully offboard a user | revoke all pairs; they can rejoin later with fresh keys | section 6.5 |
| Stolen device | set `wipeRequestedForSigningKeys` (listed or certified device); the device drops the whole local tenant on next connect. Copies of that identity (backups) are wiped too. If the person had device self-grant, also revoke the device key on the grant (`updateUserGrant`) and the delegation (`setDeviceSelfGrant(username, null)`): a thief holding the self-grant key could otherwise certify more devices | section 6.5, userkeys.md §9.4, §9.6 |
| Add an administrator | the person sends an admin request from a dedicated admin identity; the root approves it (`approveAdminRequest` → `addAdminKey`) | section 6.13 |
| Remove an administrator | the root calls `setAdminKeyValidity` with `validUntil` (now or a later date); what the admin signed before stays valid. Optionally wipe their devices and rotate `default` | sections 6.13, 6.5, 13.6 |
| Admin key suspected compromised | deactivate now, then review and revert the admin's entries since the suspected time one by one; deactivation never reaches back | section 6.13 |
| Lose read access | move the user to `pullfrom` in `acl_keydistribution_<keyId>` and rotate; clients drop the key and forget its docs on reconcile, the server blacklist withholds them | sections 13.3, 13.4, 13.6 |

Note that **revocation and wipe are independent and both opt-in** (section 6.5): removing
keys does not wipe a device, and wiping requires explicitly listing its signing key.

### 14.9 Roll out in stages: observe before you enforce

There is no built-in "report-only" mode, so simulate one:

1. **Author the policy but do not enable it.** Keep `deny*` flags off (or the master
   `disableAllAccessChecksAndPolicies: true`) while you validate.
2. **Dry-run the decisions.** Use `wasAllowedAt` / `canDo` (section 9) against real
   users, databases, and documents to confirm the verdicts match intent *before*
   flipping any deny flag.
3. **Enable per operation, per database.** Flip one `deny*` flag on one database, then
   watch the quarantine/audit log (section 10) for unexpected Tier 2 rejections.
4. **Keep the break-glass switch ready.** `disableAllAccessChecksAndPolicies: true`
   instantly short-circuits all checks *and* standalone deny rules (section 7), and the
   exact disabled window stays auditable through directory history. A baseline `deny*`
   flip alone does **not** neutralize standalone deny rules — use the master switch for
   a true emergency stop.

Because evaluation is pinned to each entry's trusted time (section 8), tightening a
policy never retroactively quarantines already-accepted history — so you
can ratchet restrictions up safely over time.

### 14.10 Audit and compliance

- **The directory history *is* the audit trail.** Every policy, rule, grant, and group
  is an append-only, admin-signed document; the trusted-time chain (section 8) lets you
  reconstruct the exact policy in force at any moment.
- **Answer point-in-time write questions directly** with `wasAllowedAt` — "could user X
  change this at time T?" — across the join → role-change → leave lifecycle (section 9).
  Read access is key possession, so "could X read this?" reduces to "did X hold the
  key then?": the `acl_keydistribution_<keyId>` history (its `pushto` / `pullfrom`
  revisions) is the auditable record (section 13).
- **Monitor the quarantine log** (section 10) for Tier 2 rejections; a spike often
  signals either an attack or a client/policy mismatch worth investigating.
- For regulated environments, plan for the optional `acl_audit_*` records (section 15)
  once they ship, or export the quarantine log on your own cadence.

### 14.11 Anti-patterns to avoid

- **Using a `withfields` rule for *confidentiality* or as a *server-side* gate.**
  Tier 2 protects organizational data integrity well (violations are quarantined on
  receipt), but it cannot keep data secret from a reader and the server cannot evaluate
  it. Put confidentiality and server-enforced invariants on Tier 1 / key-scoping
  (section 14.1).
- **Enabling ACL with no trusted witness.** Without witnessed trusted time, the
  offline-clock guarantees collapse to local-only enforcement.
- **Targeting rules at individual users.** They rot on personnel changes; target
  groups and DN wildcards instead.
- **Relying on the shared default key for sensitive data,** then trying to revoke read
  access later. History cannot be re-encrypted in place — scope keys up front.
- **Treating revocation as a wipe** (or vice versa). They are independent, opt-in
  actions.
- **Flipping `deny*` flags blind.** Always dry-run with `wasAllowedAt` / `canDo` first
  and watch the quarantine log after.
- **Assuming a per-database policy can gate database *creation*.** `databaseCreationPolicy`
  is tenant-level only (section 6.7); a per-db gate would be circular.

## 15. Open questions and future work

- **Multi-key user identities (full).** v1 enables key rollover via grant-doc key
  arrays and the join-request flow. A complete model (per-key revocation semantics,
  whether users may self-rotate without admin approval, device naming) is a separate
  proposal.
- **p2p witnessing.** Trusted witness peers / threshold witnessing for serverless
  groups.
- **Admin out of personal databases.** A switch that also refuses the tenant
  admin (and with it tenant-wide backup of those databases).
- **Deposits bound to the database owner (`$recipient`).** §6.10 checks only how
  many wraps a deposited document carries. If grants (`$publicinfos`) also carried
  the fingerprint of the person's user key, a `doc_deposit` rule could require that
  the wraps address exactly the owner of the database (or a listed set of people),
  and the server could check it without decrypting anything. Not implemented.
- **Field-level read access.** Document- and key-level read control ships in section
  13 as **key possession** (a reader sees a document iff it holds a key that decrypts
  it). True *field*-level read control would require additional keying so different
  parts of one document can be encrypted with different keys. The intended **naming
  convention** (not yet implemented) extends the existing `<field>_encrypted` /
  `<field>_encrypted_key` pattern already used for `user_details_encrypted`
  (section 6.5): a sensitive field is stored as a `_encrypted` payload alongside a
  `_encrypted_key` field naming the key id it was encrypted with — for example
  `usernames_encrypted` + `usernames_encrypted_key`. This makes it explicit, per field,
  which key a reader needs, so a user without that key sees only ciphertext for that
  field while still reading the rest of the document — the key distribution for that
  field's key id then governs who can read it.
- **Declarative read expiry ("expires at T").** Deferred. If added, it must be enforced
  at the **server** against trusted server time, so the client evaluator stays
  clock-free; for now, scheduled expiry = an automation that flips the policy at T.
- **Regex / richer operators** in `withfields` (including time-based comparisons
  bound to the entry's trusted time) once the closed v1 set proves insufficient.
- **Independent directory timestamping witness** to further harden policy-history
  integrity against a single compromised witness (section 5.4).
- **Server-side audit docs.** Optional `acl_audit_*` directory entries (encrypted
  with `$publicinfos`) recording rejections for compliance, off by default.
