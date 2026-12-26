# Ad-hoc Queries, Ephemeral Views and Reactive Updates

## Overview

MindooDB's persistent [VirtualViews](virtualview.md) are ideal for stable, long-lived
view designs, but they require documents to be materialized (loaded and decrypted)
to compute column values. For **ad-hoc queries** — "give me all tasks owned by Alice,
sorted by due date" typed into a search UI — materializing every document would be
far too expensive.

This is solved by three layers built on top of the changefeed:

```
iterateChangesSince (cursor, tombstones)
        │
        ▼
DocumentSummaryStore          ← per-document map of queryable field values,
        │                       encrypted persistence, resumable backfill
        ├────────────► db.query()        ad-hoc filter/sort/paging
        ├────────────► db.aggregate()    facets and totals per group
        ├────────────► db.queryView()    ephemeral VirtualViews, dynamic re-sort
        └────────────► db.queryLive()    live queries (reactive)
db.addChangeListener()        ← coalesced change events feeding live views/queries
```

The key idea: ad-hoc queries **never touch documents** — they only read the summary
buffer. The summary is built once (interruptible, with progress reporting) and then
maintained incrementally from the changefeed.

The same summary path works on **time-travel instances**
(`tenant.openDB(id, { timeTravelDate })`): the changefeed of a snapshot is
filtered to the cutoff, so the summary buffer reflects the historical state and
`db.query()` / `db.queryView()` / `db.queryLive()` answer against it (a
`queryLive` on a snapshot behaves as a one-shot result — a frozen history never
emits change events). See
["Time-Travel Database Instances"](timetravel.md#time-travel-database-instances)
for details, including the optional persistent per-cutoff cache
(`persistTimeTravelCache`).

Persistent [VirtualViews](virtualview.md) benefit too: their async builds resolve
`withDB` sources **summary-first** and only fall back to materialized documents
when the view definition requires them (or `useFullDocuments` forces it) — see
"Data Sources: Summary Buffer First" in the VirtualView docs.

## The Document Summary Store

The `DocumentSummaryStore` keeps one lightweight entry per live document:

```typescript
{
  docId: string;
  fields: Record<string, unknown>;   // extracted field values
  lastModified: number;
  changeSeq: number;                 // changefeed sequence of the extraction
  decryptionKeyId: string | null;
}
```

### Configuration

```typescript
const summary = db.getSummaryStore({
  autoInclude: true,          // default: all scalar top-level fields
  maxValueBytes: 1024,        // size cap for auto-included values
  include: ["meta.owner"],    // nested/large paths, stored under the dot-path key
  exclude: ["draftBody"],     // wins over everything, covers nested paths
  includeAttachments: true,   // default: slim _attachments projection
  includeRecipients: true,    // default: slim _encryptFor projection
});
```

Passing a config in code is optional — without one, the store follows the synced
`dbsetup` design document (see below).

Extraction rules:

1. **Auto-include** (default on): every non-underscore top-level field whose value is
   a scalar (string/number/boolean/null, or a timestamp) or an array of scalars, as
   long as its JSON-serialized size stays within `maxValueBytes`. Timestamps
   (`MindooValue.timestamp()`, i.e. `Date` values) are stored as ISO 8601 UTC
   strings, also inside `include`d values, and field reads on the full-document
   path return the same strings, so filters and sorts behave identically on both
   paths. Upgrading from a build without timestamp support rebuilds persisted
   summary buffers once (the configuration fingerprint carries an extraction
   version). Fields following the
   encrypted-field convention (`*_encrypted`, `*_encrypted_key`) are skipped —
   their values are ciphertext, useless for querying, and would waste bucket
   space. (An explicit `include` still wins for the rare case that wants the
   raw ciphertext.)
2. **`include` paths**: may be nested (`"meta.owner"`), may resolve to non-scalar
   values, and bypass the size cap. Stored under the full dot-path as key.
3. **`exclude` paths**: win over both and also cover all nested paths below them.

Auto-include skips every `_`-prefixed key, so the underscore namespace is
reserved for fields MindooDB manages itself. Three of them get special treatment
so summary-backed expressions behave like their document-backed counterparts:

- **`_attachments`** (default on via `includeAttachments`): a slim projection of
  each attachment — `attachmentId`, `fileName`, `size`, `mimeType`, `createdAt` —
  is stored, so `v.attachmentNames()` / `v.attachmentLengths()` /
  `v.attachmentCount()` and queries like "has a PDF larger than 5 MB" work on
  the summary path. Internal plumbing (`lastChunkId`, `decryptionKeyId`) and
  the creator's full PEM signing key (`createdBy`, ~800 chars per attachment)
  are deliberately dropped. With `includeAttachments: false`, attachment
  expressions are rejected by the coverage guardrails instead of silently
  returning zero/empty.
- **`_encryptFor`** (default on via `includeRecipients`): for documents created
  with per-document sealed keys (`createDocument({ recipients: [...] })`), a slim
  projection of the recipient map is stored under the same keys as the document
  payload uses (canonical username for users, key fingerprint for devices), each
  entry keeping `kind`, `label`, `addedAt`, and `removedAt`. That makes "which
  documents are currently shared with X" a summary query — filter or categorize on
  `_encryptFor`, checking `removedAt` to skip withdrawn recipients exactly as you
  would on the document path. The adding/removing users' full PEM signing keys
  (`addedBy`, `removedBy`) and the internal `keyFingerprint` are dropped for the
  same reason as `_attachments.createdBy`. Documents without per-document
  recipients have no such field, so the projection costs nothing for databases
  that do not use them. For a single-document check prefer
  `doc.isEncryptedFor(user)`.
- **`_lastModified`**: always available — the summary entry's `lastModified`
  metadata is mirrored into the evaluation document, so
  `v.field("_lastModified")` filters and sort keys work without configuration.

*Plaintext* of encrypted field values is **never** stored in the summary (it only
exists inside the encrypted document payload); see `allowFullScan` below for
queries that need it.

### The "Notes problem" — changing the field selection

In HCL Notes, summary items are part of the document, so changing what is
"summary-searchable" means rewriting documents. In MindooDB the field selection is
**configuration of a derived local index**, not a document attribute:

- Changing the configuration never rewrites documents.
- A configuration change (detected via a persisted fingerprint) triggers a
  **resumable backfill**: the changefeed is re-consumed from the beginning with the
  new extraction rules, interruptible and progress-reported like any view update.
- While the backfill runs, the summary keeps serving the previous state; query
  results carry `coverage: "rebuilding"` so UIs can show a hint.
- With the auto-include default, "forgot to declare a field" is rare in the first
  place — every scalar top-level field is queryable out of the box.

### The `dbsetup` design document

So users and app developers have **one shared place** to configure the summary
fields (e.g. in the Haven UI), the configuration can live in a regular MindooDB
document with the fixed ID **`dbsetup`**, in its **`summarySetup`** field:

```typescript
import { DB_SETUP_DOC_ID, SUMMARY_SETUP_FIELD } from "mindoodb";

await db.setSummarySetup({ include: ["meta.owner"], exclude: ["draftBody"] });
const config = await db.getSummarySetup();   // null when not configured
await db.setSummarySetup(null);              // back to auto-include defaults
```

Behavior:

- **Sync-native**: `dbsetup` is an ordinary document, so the configuration syncs
  between client and server like any other data. Custom-ID documents share seeded
  Automerge ancestry, so replicas that create `dbsetup` independently merge
  cleanly (`setSummarySetup` creates it idempotently).
- **Fallback, not override**: a summary store constructed **without** an explicit
  config (e.g. plain `db.query(...)` / `db.getSummaryStore()`) reads the setup
  document before its first update and follows it from then on. A config passed
  in code always wins and detaches the store from the document.
- **Live via the changefeed**: changes to `dbsetup` — local edits or sync ingest —
  arrive through the same changefeed the summary consumes. A changed
  `summarySetup` triggers the usual resumable backfill, so after sync **every
  replica** re-extracts with the new field selection automatically.
- **Robust**: the `summarySetup` value is sanitized on read (unknown/mistyped
  properties are dropped); a malformed or deleted setup document falls back to
  the default auto-include configuration.
- The `dbsetup` document itself is not indexed into the summary (it configures
  the index instead of appearing in query results); read it via
  `db.getDocument(DB_SETUP_DOC_ID)` when needed.

### Scoping the summary by document id prefix: `idPrefixes`

A database often mixes the records its views and queries are about with bulky
documents nobody queries: spreadsheet chunks, import helpers, archived months.
Without a scope, the first summary build loads and decrypts **all** of them.
`idPrefixes` restricts the summary to documents whose id matches one of the
given prefixes:

```typescript
await db.setSummarySetup({ idPrefixes: ["m", "room"] });
```

- The filter runs on the in-memory changefeed index, **before** a document is
  loaded or decrypted, so documents outside the scope cost (almost) nothing.
  Build time scales with the share of documents inside the scope (measured:
  20k documents, 10 % in scope → about a tenth of the full-scan time).
- Matching is boundary-aware, like everywhere else ids are filtered: `"m"`
  matches `m` and `m_…`, `"m_r3"` matches `m_r3_…` but not `m_r30_…`. A prefix
  must end at a `_` segment boundary: `"m_r3_2026"` does **not** match
  `m_r3_202611_x` — list the months instead (`["m_r3_202610", "m_r3_202611"]`).
- Summary-backed reads only see documents inside the scope, so they must say
  which part they want: `db.query()` and `db.queryView()` throw a
  `MindooQueryError` unless their `idPrefix` lies inside the scope (or the query
  uses `allowFullScan`), and persistent views without a matching `idPrefix` fall
  back to the materialized-document path (with a reason in
  `getDataSourceInfo()`).
- Changing the scope triggers the usual resumable backfill; entries that fall
  out of a narrowed scope are dropped immediately. An unscoped summary keeps its
  configuration fingerprint, so existing persisted buffers stay valid.

### Persistence

The summary persists through the tenant's `LocalCacheStore` (and therefore through
the `EncryptedLocalCacheStore` wrapper — entries are encrypted at rest). Entries are
grouped into hash buckets; only dirty buckets are rewritten on flush. The changefeed
cursor, configuration fingerprint and backfill cursor are persisted alongside, so an
app restart restores the summary and continues incrementally instead of rebuilding.

While a catch-up run is in progress (initial replication, a large sync), nearly
every bucket is dirty after each batch, so every periodic flush would serialize
the whole buffer. Periodic flushes are therefore throttled to one per 30 s while
a run is active (constructor option `minFlushIntervalDuringUpdateMs`); the final
state is flushed right after the run, and shutdown flushes are never deferred.

When the cache store offers a `SummaryTable` (see
[cachesupport.md](cachesupport.md)), the entries are kept as one SQLite row per
document instead of buckets: a flush writes only the changed rows, and queries
can filter and sort in SQL (see "Cost model" below). After a restart the rows
stay in the table until something needs all of them (a view, an include lookup,
a query no index answers): a warm start no longer reads the whole summary.

The store registers with the tenant's `CacheManager` like other caches and is
restored lazily on first use. Purge paths (`purgeDocument`, key revocation) also
remove summary entries immediately, so plaintext values never outlive access.

### Auto-follow: the summary keeps up with sync

Building the summary requires materializing every document once to extract its
fields. To avoid paying that as one big stall on the **first query** (receive
10k documents via sync, then wait), the summary is pulled along automatically as
changes arrive:

- Every coalesced change event (one per sync batch, one per event-loop turn for
  local writes) schedules a **background catch-up run** of the summary store.
  Runs are single-flight; further events during a run coalesce into one
  follow-up. Compared to the network I/O of a sync, the incremental extraction
  is cheap — and the first query afterwards finds the summary already current.
  A `summary.update()` (and therefore `db.query()`) that finds a run in flight
  waits for it and runs once more if the changefeed moved on meanwhile, so it
  never resolves on an older state than the one at the call.
- A docs pull (`pullChangesFrom`) processes each transferred **scan page**
  (`pageSize`, default 1000 entries) locally before the next one: the index
  advances page by page and each page emits its own change event. Materializing
  and extracting documents thus overlaps with waiting for the network, instead
  of starting only after the complete transfer. Documents whose history spans
  several pages converge: a materialization that started before a later page
  was indexed is not cached, and the re-emitted change is picked up by the next
  run.
- **Local writes** (`createDocument(s)`, `changeDoc`) are extracted right when
  they are written, while the document is in memory. The following catch-up
  run takes that result instead of loading the document again, so a bulk import
  (which writes far more documents than the document cache holds) does not
  materialize every document a second time. 50,000 mails: 29.0 s writing plus
  11.9 s building the summary afterwards, versus 32.4 s writing with the summary
  following along. Up to 20,000 such documents wait for the next run; beyond
  that the oldest are loaded from the store as before.
- A database that has no summary store yet **auto-activates** one when its
  `dbsetup` document carries a `summarySetup` configuration — whether the
  configuration was just written locally, arrived via sync, or synced long ago
  (probed once on the first change event after opening). Databases without a
  `dbsetup` configuration and without any query/`getSummaryStore()` usage never
  build a summary. System databases (the directory, admin-only databases) are
  never auto-activated — they have their own indexing and hold no user data
  worth summarizing.
- Errors in the background runs are logged and never propagate into write/sync
  paths.

```typescript
db.setSummaryAutoUpdateEnabled(false);  // pause the background runs
// ... work that should not compete with summary extraction ...
db.setSummaryAutoUpdateEnabled(true);   // schedules one catch-up run
```

For a local bulk import, leaving auto-follow on is usually cheaper: the
documents are extracted while they are written (see above), whereas after a
pause of more than 20,000 written documents the catch-up has to load the rest
from the store.

### Cold start / initial replication

Consider a user joining an existing app with a large dataset (say a CRM with
10,000 documents): they import the app definition, replicate the data — and the
first query should be fast. If the team never persisted a `summarySetup`
configuration (the lazy `db.query()` defaults were always good enough), there is
no `dbsetup` document that would auto-activate the summary, so the whole
extraction cost would fall on that first query.

The fix is **local activation, not a persisted document**: call

```typescript
db.getSummaryStore();   // activate before / when starting the initial sync
```

once when opening an app database (or right before kicking off the initial
replication). That single call is cheap, writes nothing into the database, and
turns on the auto-follow — the summary is then extracted page by page **while
documents stream in** (see "Auto-follow" above), and it is (nearly) warm when
the sync completes.

Why this is always safe:

- **Nothing is written**, so there is nothing that could race with or overwrite
  a curated configuration another replica may have created. (Do NOT write
  default settings into `dbsetup` during provisioning/open for exactly that
  reason: a fresh replica cannot know whether a curated `dbsetup` simply has
  not synced yet, and its "defaults" would conflict with it.)
- **Self-healing**: the store starts with the auto-include defaults; if a
  curated `summarySetup` arrives mid-sync or later, it comes through the same
  changefeed, changes the config fingerprint and triggers the usual resumable
  backfill. Starting with defaults always converges to the synced
  configuration.

Reserve the `dbsetup` document for *deliberate* configuration (an app's
include/exclude needs, edits in a settings UI) — not as a provisioning
side-effect.

## Ad-hoc queries: `db.query()`

```typescript
import { createViewLanguage } from "mindoodb";

interface Task { type: string; status: string; due: string; owner: string }
const v = createViewLanguage<Task>();

const result = await db.query({
  filter: v.and(
    v.eq(v.field("type"), "task"),
    v.neq(v.field("status"), "done"),
  ),
  sortBy: [{ field: "due", direction: "ascending" }],
  limit: 50,
  offset: 0,
  fields: ["due", "owner"],       // optional projection
});

// result: { rows: [{ docId, fields, lastModified }], total, coverage, nextCursor? }
```

The filter IS an expression of the **MindooDB expression language** (the same
language used for declarative view columns) — built with `createViewLanguage()`.
Query definitions are plain JSON and can be stored or transmitted safely.

`filter` also accepts the **formula source text** of an expression, which
`query()` parses for you (the same convenience the app SDK offers, so a query
object written for one works with the other):

```typescript
await db.query({ filter: 'v.eq(v.field("type"), "task")' });
```

Anything else in a filter or sort expression — source text that does not parse,
a hand-built node with a typo'd `kind` — is rejected with a `MindooQueryError`.
The evaluator has no default case, so such a node evaluates to `undefined`,
which as a filter means "matches nothing": without the check, a mistake looks
exactly like a correct query over data that isn't there.

Sort keys are either summary field paths or expressions
(`{ expression: v.mul(v.field("amount"), -1) }`).

### Paging through large results: `after` / `nextCursor`

`offset` paging selects every skipped row again, so page 1,000 of a large
result costs a thousand pages of work. Keyset paging continues right after the
last row of the previous page instead:

```typescript
let page = await db.query({ filter, sortBy: [{ field: "due" }], limit: 100 });
while (page.nextCursor) {
  page = await db.query({ filter, sortBy: [{ field: "due" }], limit: 100, after: page.nextCursor });
}
```

- `nextCursor` is returned when the query had a `limit` and more rows follow.
  It is an opaque string; pass it back unchanged.
- The next query must use the same `sortBy` (a cursor for another order is
  rejected); `filter`, `fields` and `limit` may change.
- Rows with equal sort values are ordered by document id, so no row is skipped
  or repeated between pages. A paged query without `sortBy` is ordered by
  document id.
- Cursors stay valid while documents change: a row that moves in front of the
  cursor is not returned again, one that moves behind it shows up later.
- `total` stays the number of all matches, independent of `after`.

### Restricting a query to id prefixes: `idPrefix`

When document ids encode where a document belongs (e.g. chat messages
`m_<roomId>_<yyyymm>_<ulid>`), `idPrefix` narrows the query to one prefix or a
list of prefixes (boundary-aware, see
[the summary scope](#scoping-the-summary-by-document-id-prefix-idprefixes)):

```typescript
await db.query({ idPrefix: ["m_r3_202610", "m_r3_202611"], sortBy: [{ field: "sentAt" }] });
```

On the summary path this is a cheap pre-filter before the expression filter.
With `allowFullScan` it decides which documents are materialized at all:
non-matching documents are skipped before they are loaded or decrypted.

### Nested lookups: the `include` clause

A query can join related documents onto every row it returns — the invoice's
customer, its line items, the product each line points at — without a second
round of queries in application code:

```typescript
const result = await invoicesDb.query({
  filter: v.eq(v.field("type"), "invoice"),
  fields: ["total", "customerId"],
  include: {
    customer: {
      db: customersDb,              // omit for the same database
      cardinality: "one",
      localKey: "customerId",       // parent field holding the child's docId
      fields: ["name"],
    },
    lines: {
      cardinality: "many",
      filter: v.eq(v.field("invoiceId"), v.parentDocId()),
      sortBy: [{ field: "amount", direction: "descending" }],
      fields: ["amount"],
    },
  },
});
```

The related rows land in **one** new key on the row, `includes`:

```jsonc
{
  "docId": "inv_1",
  "lastModified": 1710000000000,
  "fields": { "total": 120, "customerId": "c_9" },
  "includes": {
    "customer": { "docId": "c_9", "lastModified": 1709000000000, "fields": { "name": "Acme" } },
    "lines": [
      { "docId": "line_a", "lastModified": 1710000000000, "fields": { "amount": 80 } }
    ]
  }
}
```

- `cardinality` is always explicit: `"one"` yields a row or `null` (more than
  one match is a `MindooQueryError`, never a silently picked first hit),
  `"many"` yields an array — empty, never `null`.
- `includes` is **absent** when a query carried no `include`, so existing
  results keep exactly the shape they always had.
- Included rows are ordinary rows, so a nested lookup reads as
  `row.includes.customer.includes.address` — the same rule at every level, up
  to a nesting depth of 3.
- Slot names are free-form. They live in their own object, so a relation may be
  called `fields` or `docId` without colliding with the row's own properties,
  and the row's top level stays available for future engine data.

TypeScript callers who want precise slot types pass them explicitly; they are
not inferred from the `include` object:

```typescript
const result = await db.query<{ customer: MindooQueryRow | null; lines: MindooQueryRow[] }>({ /* … */ });
result.rows[0].includes?.lines[0].fields.amount;
```

#### Document ids: `v.docId()` and `v.parentDocId()`

A document's id is **metadata, not a field**. The summary buffer stores the
fields a document carries, and the id travels beside them, so `v.field("docId")`
is an ordinary field path that yields `undefined` unless a document really has a
field of that name. Two helpers reach the ids instead:

- `v.docId()` — the id of the document being evaluated. Valid everywhere:
  filters, sort keys, and view columns alike.
- `v.parentDocId()` — the id of the **parent** row of a nested lookup. Valid
  only inside an include filter.

```typescript
filter: v.eq(v.docId(), "inv_1")                       // matches that document
filter: v.eq(v.field("docId"), "inv_1")                // matches nothing
```

#### `v.parent()` — reaching the parent row

`v.parent(path)` is a second evaluation context, not an operation on the current
document: inside an include filter it resolves against the **parent** row's
summary fields — including the mirrored `v.parent("_lastModified")`. It reads
fields only; `v.parentDocId()` is the id. Outside an include filter there is no
parent row, so `db.query()` rejects both in a root filter or sort key rather
than evaluating them to nothing (which as a filter would mean "matches
nothing").

Inside one include filter, the two contexts combine into the join condition:

```typescript
filter: v.eq(v.field("invoiceId"), v.parentDocId())    // child points at parent
filter: v.eq(v.docId(), v.parent("customerId"))        // parent points at child
```

The second form is exactly what `localKey: "customerId"` desugars to, so
`localKey` names a **parent field holding the child's id**. An id-to-id self
join (`v.eq(v.docId(), v.parentDocId())`) has no `localKey` spelling.

When the parent value is an **array**, every element joins, which is how "this
document references several others" is expressed. `localKey` and `filter` can be
combined — the filter then narrows the children further
(`v.eq(v.field("active"), true)`).

#### Cost model of a lookup

A slot costs **one additional summary scan**, never one query per parent row —
the reason `include` exists in the engine rather than in application code. Three
consequences follow:

- Hydration runs **after** `sortBy`/`limit`/`offset`, so only the rows actually
  returned are joined, and `total` stays the unpaged match count of the root
  query. A `limit: 20` page costs twenty rows' worth of joins no matter how many
  documents matched.
- Join keys are read from the parent's **summary entry**, not from the row that
  is handed back: projecting `fields: ["total"]` does not break a join on
  `customerId`.
- An include filter must reduce to exactly one join equality —
  `v.eq(v.field(childPath), v.parent(parentPath))` in either operand order,
  optionally ANDed with conditions that do not mention the parent. Anything else
  that references the parent (a range comparison against a parent value, an `or`
  spanning parent terms, a second parent equality) is rejected with a
  `MindooQueryError`: evaluating it would mean a nested loop over
  parents × children, which is exactly the cost `include` is meant to avoid.

Each `"many"` slot is additionally capped per parent (`limit`, default 200), so
one pathological parent cannot dominate a result.

#### Coverage and guardrails

`coverage` is the **minimum** over every involved summary: a child database
still backfilling makes the whole result `"rebuilding"`. Both sides of a join
are coverage-checked against their own summary — `v.field(…)` paths against the
database being looked up, `v.parent(…)` paths against the parent's.

`include` cannot be combined with `allowFullScan`: lookups are answered from the
summary buffer of every involved database, which is what `allowFullScan`
bypasses. Include-level `text` clauses and sorting root rows by an included
field are not supported.

Note that `include.db` is a runtime handle — the one part of a query object that
is not plain JSON. Query ASTs otherwise stay serializable.

### Full-text search: the `text` clause

Queries can combine the summary filter with the client-side full-text index
(see [Full-Text Search](fulltext-search.md)):

```typescript
const result = await db.query({
  text: { query: "solar panels" },            // full-text membership + relevance
  filter: v.eq(v.field("type"), "article"),   // ANDed with the text clause
});
// rows carry textScore; without sortBy, best score comes first
```

The `text` clause requires full-text indexing to be enabled for the database
(`db.setFulltextSetup({ enabled: true })`), otherwise the query throws a
`MindooQueryError` with `code: "fulltext-not-enabled"`. Sorting can reference
the relevance score explicitly via `{ special: "textScore", direction: "descending" }`;
`db.queryLive()` supports `text` clauses unchanged.

A `near` clause finds the documents with the nearest vectors, among those that
the rest of the query allows: see [Vector Search](vector-search.md).

A `geo` clause finds documents in a circle or box on the map and sorts them by
distance: see [Geo Search](geo-search.md).

### Cost model

- `db.query()` first brings the summary up to date (incremental changefeed
  consumption; batching/progress/cancellation options are passed through), then runs
  a **linear in-memory scan** over the summary entries.
- With a `SummaryTable`, from 2,000 entries on, and when a **field index** finds
  the rows, the query runs in SQL instead (rows not yet written to the table are
  written first). Indexes are declared in the summary configuration
  (`indexes: [["folder", "receivedAt"], "subject"]`, also in `summarySetup`);
  `type` and `_lastModified` are always indexed. An index is used when the
  filter pins its first field with `eq` (outside `or`/`not`), when the query
  sorts by its first field, for `idPrefix`, or for a `geo` clause on its first
  field. Without an index the in-memory
  scan is faster than a scan of the table, so it stays.
- The filter is compiled to an SQL condition that is never stricter than the
  filter: `and`, `or`, `not`, `eq`/`neq` against literals,
  `gt`/`gte`/`lt`/`lte`, `exists`/`notExists`, `v.docId()`, `_lastModified`
  and `idPrefix`; anything else counts as "true". When the condition is exact
  and `sortBy` names indexed top-level fields, SQL counts, sorts and pages
  (`offset`, `limit`, `after`), and only the rows of the page are built.
  Otherwise SQL narrows the candidates and the scan below runs on them. Either
  way the result is the same as the in-memory scan's.
- There is deliberately no per-field B-tree/inverted index: for the target scale
  (10k–100k documents) a linear scan over in-memory entries is fast, and it keeps
  every write path cheap (no index amplification).
- The expensive part — document materialization — never happens on this path.

### Guardrails and coverage

`db.query()` fails fast with a `MindooQueryError` instead of silently returning
wrong results:

- A referenced field that is **not covered** by the summary configuration
  (excluded, or nested without an `include`) → error naming the field.
- `decrypt` expressions (see below) → error (encrypted values are not in the
  summary).
- View-tree operations (`childCount`, `descendantCount`, …) → error (they only
  evaluate inside a materialized view; use `db.queryView()` with categories).

### `decrypt` expressions

`decrypt` is not a query option but a **node of the expression language** itself,
written into the filter/sort expression like any other helper:

```typescript
v.decryptField("notes_encrypted")            // plaintext of an encrypted field
v.decryptJson("profile_encrypted", "email")  // path into encrypted JSON
```

(Formula text: `v.decryptField("notes_encrypted")` parses the same way.)

They target MindooDB's **encrypted-field convention**: a field named
`<name>_encrypted` holds a base64 ciphertext, and the optional companion field
`<name>_encrypted_key` names the symmetric key id (default: the tenant key). Both
helpers take an optional key-id expression to override that resolution. Evaluation
yields the decrypted plaintext — or `null` when the field is missing or the key is
not in the current user's KeyBag, so unreadable values behave as absent instead of
failing the query.

Because the summary buffer never stores plaintext of encrypted fields (and skips
the ciphertext fields entirely — see the extraction rules above), expressions
containing `decrypt` nodes cannot run on the summary path — `db.query()` rejects
them with a `MindooQueryError` unless `allowFullScan` is set. The same applies to
plain `v.field("x_encrypted")` references: the field is not covered.

### Escape hatch: `allowFullScan`

```typescript
const result = await db.query(
  { filter: v.eq(v.decryptField("ssn_encrypted"), "123-45-6789") },
  { allowFullScan: true, onProgress: ... }
);
// result.coverage === "full-scan"
```

`allowFullScan: true` materializes every document via the changefeed and evaluates
expressions against the full payload. This removes the coverage requirement and
allows `decrypt` expressions — each document's `decrypt` nodes are resolved against
the tenant KeyBag during the scan — but costs a full document scan plus per-document
decryption — **expensive by design**, intended for one-off/administrative queries,
not for UI code paths.

### Facets and totals: `db.aggregate()`

For filter bars with counts ("Open 12 · Done 40"), dashboards or "revenue per
region", building a view only to read its category totals is overkill.
`db.aggregate()` groups the matching documents by the values of one or more
fields — like SQL `GROUP BY` — and returns the document count plus named
totals per group:

```typescript
const { groups, total, coverage } = await db.aggregate({
  filter: v.eq(v.field("type"), "deal"),     // as in db.query(); formula text works too
  groupBy: ["region"],
  totals: {
    revenue: { op: "sum", field: "amount" },
    average: { op: "avg", field: "amount" },
    withAmount: { op: "count", field: "amount" },
  },
  orderBy: "count",            // or "key" (default)
  direction: "descending",
  limit: 10,                   // first 10 groups after ordering
});
// groups: [{ key: ["Nord"], count: 120, totals: { revenue: 5400, average: 45, withAmount: 120 } }, …]
// total:  matching documents, each counted once
```

- **`groupBy`**: one or more summary fields; `key` holds one value per field.
  A **list** value puts the document into one group per *distinct* element
  (an empty list into none) — `groupBy: ["tags"]` counts documents per tag.
  A missing or `null` value groups under `null`. Values are compared by type
  and value: `1`, `"1"` and `true` are three groups.
- **`totals`**: `sum`, `avg`, `min`, `max` consider only numbers (`avg`
  divides by the number of documents that have one; a group without any
  number reports `null`). `count` counts documents whose field has a value
  (not missing, `null` or `""`).
- `filter`, `text` and `idPrefix` work as in `db.query()`, with the same
  coverage checks and errors; `allowFullScan` is not supported.
- **How it runs**: with the summary kept in SQLite (a `SqliteSummaryTable`,
  e.g. Haven desktop/mobile), a filter that compiles exactly to SQL and
  top-level fields, one `GROUP BY` query over `json_each` answers it (each
  document counted once per group). Otherwise — a `text` clause, a filter
  SQL cannot express exactly, nested fields, or a summary in memory — the
  matching entries are selected like `db.query()` selects them and grouped
  in JavaScript. Both paths return the same groups.

Hosted apps reach it as `db.documents.aggregate()` (SDK) → `documents.aggregate`
RPC → `db.aggregate()`; the host caps `limit` at 1000 groups, `groupBy` at 4
fields and `totals` at 16.

### Past states: `asOf` and `compareAt()`

`db.query()`, `db.aggregate()` and `db.queryView()` answer for a point in
time with `asOf` (epoch ms, `Date` or ISO string) and an optional
`timeBasis` (`"author"`, the default, or `"trusted"`, the witness time):

```typescript
const marchPipeline = await db.aggregate({
  groupBy: ["stage"],
  totals: { amount: { op: "sum", field: "amount" } },
  asOf: "2026-03-01",
  timeBasis: "trusted",
});
```

The query runs on the time-travel instance of that cutoff (the last three
stay open per database), so the same summary rules apply. `queryLive()`
rejects `asOf`. To compare two points in time in one call:

```typescript
const diff = await db.compareAt({ from: "2026-11-01", filter: v.eq(v.field("type"), "deal"), fields: ["stage", "amount"] });
// diff.added, diff.removed, diff.changed[{ docId, before, after, changedFields }], diff.unchanged
```

Details, including the two clocks: [timetravel.md](timetravel.md#which-clock-timebasis).

For many points in time (weekly series, durations, transitions) the
[history index](history-index.md#queries) answers `db.trend()`,
`db.durations()`, `db.transitions()`, `db.changeStats()` and
`db.queryHistory()` in one pass each.

### Questions about relations: the `related` clause

`include` loads related rows onto the rows of a page; it cannot ask *about*
them. `related` does: per candidate row it counts the related documents and
totals their fields, **before** the rows are filtered, sorted and paged. That
answers questions such as "customers with an open invoice", "contacts without
an appointment since September" or "customers by open amount":

```typescript
const page = await customersDb.query({
  filter: v.eq(v.field("type"), "customer"),
  related: {
    invoices: {
      db: invoicesDb,                                   // omit for the same database
      filter: v.and(v.eq(v.field("customerId"), v.parentDocId()), v.eq(v.field("status"), "open")),
      totals: { open: { op: "sum", field: "amount" } }, // as in db.aggregate()
      require: "some",                                  // or "none"; omit to keep every row
      having: 'v.gte(v.field("open"), 1000)',           // over count and the totals
    },
  },
  sortBy: [{ related: "invoices", total: "open", direction: "descending" }],
  limit: 20,
});
page.rows[0].related.invoices; // { count: 3, totals: { open: 12840.5 } }
```

- **Join**: exactly as in an include filter, one equality relates a related
  document to the row (`v.eq(v.field("customerId"), v.parentDocId())`, or
  `v.docId()` against `v.parent(path)`); `localKey: "participantIds"` is the
  shorthand for the latter. All other conditions narrow the related documents.
- **Figures**: `count` (related documents) and the named `totals` with the
  semantics of `db.aggregate()` — `sum`/`avg`/`min`/`max` over numbers, `null`
  without any, `count` totals `0` without any. A total must not be named
  `count`.
- **`require`**: `"some"` keeps rows with at least one related document,
  `"none"` rows without one. **`having`** is an expression (or formula text)
  over the fields `count` and the totals' names.
- **Sorting**: `{ related: "<entry>", total: "<name>" }`, or without `total`
  by the count. Rows whose total is `null` come last in either direction.
  Keyset paging (`after` / `nextCursor`) works as usual.
- **Lists**: a related document whose join field is a list counts for every
  element. A row whose join field is a list can only join by document id
  (`localKey`); each related document counts once. Joined on a field, a list
  on the row is an error, because a related document could be counted twice.
- At most 4 entries per query. Not supported with `allowFullScan` or in
  `queryAcross()`. Live queries also watch the related databases.
- Figures appear under `row.related`, absent when the query had no `related`.

**How it runs**: each entry is one pass over its related documents, never one
per row. Joined on a field of the related documents it is a `db.aggregate()`
grouped by that field (one `GROUP BY` where the summary is in SQLite); joined
on their id it is a query for the related documents. The rows then look their
figures up by join value. When `require: "some"` joins on the row's id, only
the rows that have related documents are read at all.

**Coverage**: only documents in the local summary count. With partial sync,
or documents this user cannot decrypt, `"none"` means "none visible" and
totals are lower bounds; the result's `coverage` is the minimum over all
summaries involved.

### Several databases in one result: `queryAcross()`

`queryAcross()` runs one ad-hoc query over several databases — also of
different tenants — and returns their rows in **one** order, counted and
paged together. Each row carries the `origin` of its source:

```typescript
import { queryAcross } from "mindoodb";

const page = await queryAcross(
  [
    { db: salesDb },                                         // origin "<tenantId>/<dbId>"
    { db: archiveDb, filter: v.eq(v.field("year"), 2025), origin: "archive" },
  ],
  {
    filter: v.eq(v.field("type"), "deal"),   // per-source filter replaces it
    sortBy: [{ field: "amount", direction: "descending" }],
    limit: 50,
  }
);
for (const row of page.rows) console.log(row.origin, row.docId, row.fields.amount);
// next page: queryAcross(sources, { ...query, after: page.nextCursor })
```

- Per source, `filter`, `idPrefix` and `text` can replace the query's.
- Rows with equal sort values are ordered by document id, then by origin, so
  the same document id in two databases yields two rows. `total` counts the
  rows of all sources; `after`/`nextCursor` keyset paging works across them.
- `include` and `allowFullScan` are not supported (query a source with
  `db.query()` for related documents).
- **How it runs**: when the sources' summaries are rows of the same SQLite
  table (their databases share a local cache), every source filter compiles
  exactly to SQL and the order is plain fields, one SQL statement selects,
  counts, orders and pages across all sources. Otherwise each source is
  queried and the rows are merged and paged in JavaScript — with the same
  rows, totals and cursors.

## Ephemeral views: `db.queryView()`

For UI grids that need categories, totals and **dynamic re-sorting**, an ephemeral
VirtualView can be built directly from the summary:

```typescript
const view = await db.queryView({
  filter: v.eq(v.field("type"), "task"),
  columns: [
    VirtualViewColumn.category("status"),
    VirtualViewColumn.sorted("due", ColumnSorting.ASCENDING),
    new VirtualViewColumn({
      name: "priorityScore",
      expression: v.mul(v.field("priority"), 10),   // declarative, JSON-serializable
    }),
  ],
});

view.getView();          // regular VirtualView: navigators, totals, entries
await view.resort({ columns: [...] });   // re-sort over the SAME summary
view.dispose();
```

- Backed by `SummaryVirtualViewDataProvider` — column values come from summary
  fields, no document materialization. Building a view over 10k summary entries is
  a pure in-memory sort.
- Columns use declarative `expression`s instead of JS `valueFunction`s (which are
  rejected — there is no materialized document to pass them). This makes the whole
  view definition JSON-serializable, the basis for view designs stored as data.
- `resort()` swaps in a new column set/filter over the same summary — dynamic
  re-sorting without reloading anything.
- Ephemeral views are not registered with the CacheManager; `dispose()` releases
  them.
- An optional **`idPrefix`** (one prefix or a list, per view or per source of
  `queryViewAcross()`) restricts the view to matching document ids — see
  [`idPrefix` on queries](#restricting-a-query-to-id-prefixes-idprefix).
- An optional **`text` clause** pre-filters the view source with a full-text
  search (ANDed with the filter), so categories/totals aggregate only the
  matching documents. Matching documents expose their relevance to
  expressions as the pseudo-fields `_textScore` (normalized 0..1) and
  `_textScoreRaw` — see
  ["Pre-filtering ephemeral views"](fulltext-search.md#pre-filtering-ephemeral-views).

The same guardrails as `db.query()` apply (coverage check, no decrypt, no view-tree
operations in filters).

### Cross-database and cross-tenant views: `queryViewAcross()`

Classic persistent VirtualViews can aggregate documents from multiple databases and
tenants by adding one data provider per source. Ephemeral summary views support the
same via the standalone `queryViewAcross()` helper — each source database contributes
entries from its **own** summary buffer under its own origin, still without
materializing a single document:

```typescript
import { queryViewAcross } from "mindoodb";

const view = await queryViewAcross(
  [
    { db: salesDb },                                        // same tenant …
    { db: archiveDb, filter: v.eq(v.field("year"), 2025) }, // … or another tenant
  ],
  {
    filter: v.eq(v.field("type"), "deal"),   // shared filter (per-source filter overrides)
    columns: [
      VirtualViewColumn.category("region"),
      VirtualViewColumn.sorted("amount", ColumnSorting.DESCENDING),
    ],
  }
);
```

- Origins default to `<tenantId>/<storeId>#ephemeral`, so sources from different
  databases/tenants never collide; pass explicit `origin`s to include the same
  database twice (e.g. with different filters).
- A per-source `filter` **replaces** the shared definition filter for that source.
- The guardrails run **per source**: every referenced field must be covered by
  that source's summary configuration.
- `view.bindTo()` subscribes to the change feeds of **all** sources; `resort()`
  rebuilds across all sources and keeps the live binding.
- Since each source reads from its own tenant's summary store, cross-tenant views
  need no key sharing — summaries only ever contain fields the local tenant could
  already read.

## Reactive updates

### Change listeners: `db.addChangeListener()`

```typescript
const unsubscribe = db.addChangeListener((event) => {
  // event.changes: Array<{ docId, isDeleted, lastModified }>
  // event.cursor:  latest changefeed cursor
});
```

- **Hook point** is `updateIndex` — the common choke point of all mutation paths
  (local writes, sync ingest, access flips, witness updates). Identical replays are
  short-circuited before the hook, so listeners only hear about actual changes.
- **Coalescing**: one event per sync batch (`syncStoreChanges` holds emission for
  the whole run), one per event-loop turn for local writes. Batch imports never fire
  per-document.
- Listener errors are caught and logged — they never propagate into write/sync
  paths.
- **No replay guarantee**: the event is a "there is news up to cursor X" signal.
  Consumers needing completeness read `iterateChangesSince(cursor)` from their own
  cursor, which also makes late-registered listeners correct.

### Live views: `view.bindTo(db)` / `view.onDidUpdate()`

```typescript
const view = new VirtualView([...]);
// ... add data provider ...

const offUpdate = view.onDidUpdate(({ addedCount, removedCount }) => {
  rerenderUI();
});
const unbind = view.bindTo(db);   // auto-update on change events
```

- `bindTo` registers a change listener and triggers `view.update()` with coalesced
  scheduling: while an update runs, further events only set a pending flag and one
  follow-up update runs afterwards — no update backlog. Providers are cursor-based
  and idempotent, so the event payload is not inspected.
- `onDidUpdate` fires after every applied change batch (including the intermediate
  batches of interruptible updates) — the hook point for UI re-rendering.
- Ephemeral views support the same: `ephemeralView.bindTo()` (subscribing to all
  source databases); the binding survives `resort()` and is released by
  `dispose()`.

### Live queries: `db.queryLive()`

```typescript
const subscription = db.queryLive(
  { filter: v.eq(v.field("type"), "task") },
  (result) => renderList(result.rows),
);

// later:
await subscription.refresh();   // force re-delivery
subscription.unsubscribe();
```

- Delivers the initial result asynchronously, keeps the summary current via the
  change listener, and re-evaluates the query after every coalesced change event.
- **Result fingerprinting**: `onResult` only fires when the result actually changed
  (docIds + `lastModified` of the matches, in order). Changes to non-matching
  documents cost only the in-memory scan — no UI cycle.
- **With `include` lookups**, the fingerprint covers the nested rows too, and the
  subscription listens on every joined database (deduplicated per instance).
  Both are needed for the same reason: editing a line item leaves the invoice's
  own `lastModified` untouched, and a changed customer on another database would
  otherwise never reach the subscriber that was handed it.
- Re-evaluations are single-flight with a pending flag (no evaluation backlog);
  evaluation errors go to the optional `onError` callback.
- React/Vue hooks (`useQuery`, `useView`) are intentionally left to the app SDK;
  the subscription signature above is the connection point.

## How bridge apps reach the query engine

Hosted apps built with `mindoodb-app-sdk` get this whole surface over the Haven
bridge — they never call `db.query()` directly:

- **`db.documents.query(query)`** (SDK) → `documents.query` RPC → `db.query()`
  on the host. Formula-string filters are parsed app-side; only the JSON
  expression AST crosses the bridge. The host caps `limit` (default 200,
  max 1000) and maps `MindooQueryError` to a `query-not-supported` bridge error
  (`fulltext-not-enabled` keeps its own code so apps can hide search UI).
  Full-text `text` clauses pass through unchanged (query strings are capped
  host-side).
- **`db.documents.aggregate(request)`** (SDK) → `documents.aggregate` RPC →
  `db.aggregate()` on the host, with the same error mapping as
  `documents.query`; the host caps `limit` (1000 groups), `groupBy` (4 fields)
  and `totals` (16).
- **`session.queryAcross(sources, query)`** (SDK) → `documents.queryAcross` RPC →
  `queryAcross()` on the host over the app's mapped databases (`read` on every
  source, `origin` defaults to the database id, no `include`, at most 20
  sources). JVM clients reach both through the `db.aggregate` and
  `db.queryAcross` methods of `mindoodb-jvm-bridge` (see [Kotlin/JVM](kotlin-jvm.md)).
- **`db.documents.liveQuery(query, onResult)`** (SDK) → `documents.liveQuery.*`
  RPCs → `db.queryLive()` on the host. Fingerprinted results are pushed to the
  app as `query-result` port messages — the coalescing and single-flight
  semantics described above apply unchanged.
- **View navigators** are built host-side via `VirtualViewFactory.withDB`
  (summary-first with automatic document fallback, `useFullDocuments` escape
  hatch) and bound to the source databases with `view.bindTo(db)`; update
  events reach the app as `view-changed` push messages
  (`navigator.onDidUpdate`).

See the `mindoodb-app-sdk` README ("Queries & Live Queries") for the app-facing
documentation.

## Deliberate non-goals

- **No per-field secondary indexes** (B-tree/inverted): the linear in-memory scan
  is sufficient for the target scale and keeps write paths cheap.
- **No general join predicates** in `include`: only equality joins are accepted,
  so a lookup stays one scan. Range or containment joins, sorting root rows by an
  included field, and sideloading shared documents instead of embedding them are
  all out.
- The `dbsetup` design document intentionally stays **minimal**: one document with
  a `summarySetup` and a `fulltextSetup` field, last-writer-wins per Automerge
  merge semantics. There is no per-user or per-device configuration layering in
  this iteration.
- **Full-text search** is not part of the summary scan itself — it runs as a
  separate derived index integrated via the `text` clause; see
  [Full-Text Search](fulltext-search.md).
