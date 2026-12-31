# Best Practices for Building MindooDB Applications

## Overview

MindooDB is not a remote SQL server with encryption bolted on. Four structural
properties — **append-only storage**, **local-first replicas**,
**client-side-only querying**, and **read access enforced by encryption rather
than by filtering** — change which application designs are cheap and which are
expensive. A design that is idiomatic against PostgreSQL or MongoDB can be an
order of magnitude slower here, or quietly less safe.

This document collects the practices that follow from those properties. Each one
states *what* to do, *why* the architecture makes it the right call, and *when*
the opposite choice is justified. It deliberately does not re-specify APIs; every
practice links to the reference document that does.

### How to read this document

| You are | Read | Skip |
|---|---|---|
| **Deciding whether to adopt MindooDB** | [1. The five properties](#1-the-five-properties-that-change-how-you-build), [2. Adoption snapshot](#2-adoption-snapshot), [5. Read access](#5-read-access-is-encryption-not-filtering) | Everything from section 6 on |
| **Shipping your first feature** | Sections [1](#1-the-five-properties-that-change-how-you-build), [3](#3-the-cost-model-you-are-optimizing-against), [4](#4-querying-summary-first)–[8](#8-building-apps-for-haven), then the [checklists](#10-review-checklists) | Section 9 |
| **Reviewing correctness, scale, failure behavior** | All of it, especially [3](#3-the-cost-model-you-are-optimizing-against), [4](#4-querying-summary-first), [9. Semantics and invariants](#9-semantics-and-invariants) | — |

---

## 1. The Five Properties That Change How You Build

Everything else in this document is a consequence of this table. If you only read
one section, read this one.

| Property | What it means | The practice it forces |
|---|---|---|
| **Append-only, hash-chained store** | Entries are immutable. Nothing is updated or deleted in place; history is the storage format, not a feature layered on top. | Plan database growth up front ([§6.3](#63-plan-for-growth-before-you-need-to)). Write small patches, not whole-document rewrites ([§6.2](#62-write-patches-not-whole-document-rewrites)). Treat history and audit as free ([§6.4](#64-history-is-free-use-it)). |
| **Local-first replicas** | Every client holds a full local replica and reads it without the network. Sync is a background transport, not a request path. | Never block the UI on sync ([§7.1](#71-never-block-the-ui-on-sync)). Work against a synced local replica, not a remote store ([§7.2](#72-sync-a-local-replica-do-not-work-against-a-remote-store)). |
| **The server cannot query** | Data is ciphertext to the server. There is no server-side index, no `WHERE` clause, no aggregation pushdown. | All querying is client-side and index-backed. The summary buffer, not the document store, is your query substrate ([§4](#4-querying-summary-first)). |
| **Materialization is the expensive operation** | Reading a document means fetching entries, verifying signatures, decrypting, and replaying an Automerge DAG. | Never materialize to answer a list, filter, sort, or count ([§4.1](#41-query-the-summary-buffer-materialize-only-what-you-display)). |
| **Read access is encryption, not filtering** | A document a user may not read is ciphertext to them. No query filter and no engine-side skip decides visibility. | Model read access as key scope, not as a predicate you must remember to apply ([§5](#5-read-access-is-encryption-not-filtering)). |

Offline clients also control their own clocks, which is why anything auditable
must key off trusted time rather than a client-supplied timestamp
([§7.4](#74-design-for-the-offline-clock)).

---

## 2. Adoption Snapshot

**Effort.** A local-only prototype is hours: create a tenant, open a database,
write documents, all client-side with no server involved. Adding sync to that
prototype is also hours if you use the reference server — deploy it with the
provided setup script and publish the tenant to it; you implement no endpoints.
The days-scale task is **writing your own store or relay implementation** — a
custom backend, a peer-to-peer transport, or a bridge into existing
infrastructure. That means implementing the `ContentAddressedStore` interface and
speaking the sync protocol (two auth endpoints, five sync endpoints, plus the
optional cursor, Bloom-filter, and SSE capabilities), which is well specified but
is real work. See [Network Sync Protocol](network-sync-protocol.md) and
[P2P Sync](p2psync.md).

**The one design decision that dominates.** Which fields are queryable from the
summary buffer. Get it right and lists, searches, and dashboards are in-memory
scans over a compact RAM structure. Get it wrong and the same screens fall back
to materializing documents, which is the slowest thing the system does. This is
reversible — the summary configuration is a derived local index, not a document
attribute, so changing it never rewrites documents
([§4.2](#42-keep-filter-and-sort-fields-summary-coverable)).

**Where MindooDB is a poor fit.** Very high write throughput against an
append-only store; workloads needing complex relational joins; anything that
requires the server to filter or aggregate on your behalf; teams that cannot
accept client-side key custody. See
[Target Audiences](usecases/target-audiences.md).

### Quick decision checklist

- [ ] Can the app's primary screens be answered by filtering and sorting **short
      scalar fields**? (If yes, the fast path covers you.)
- [ ] Is long text searched rather than filtered? (Full-text index, not summary.)
- [ ] Does the data model tolerate append-only growth, or is a sharding strategy
      needed from day one?
- [ ] Can read access be expressed as **key scope** — groups of documents sharing
      a key, or per-document recipient lists?
- [ ] Do users need to work offline, and is eventual convergence acceptable?
- [ ] Is client-side key custody acceptable — including that a lost key means
      unrecoverable data?

---

## 3. The Cost Model You Are Optimizing Against

Two operations dominate every performance question in MindooDB, and they differ
by orders of magnitude.

**Materializing a document** is expensive. It requires the document's entry
metadata, a snapshot payload, and replay of every uncovered change entry — each
verified and decrypted, then applied to an Automerge document. Against a local
store this is acceptable. Against a remote store it is network-bound: a *single*
document materialized in isolation costs roughly two to three HTTP requests.

**Reading the summary buffer** is cheap. It is a RAM-resident map of one compact
entry per live document, scanned linearly. No decryption, no DAG replay, no store
round trip.

The whole architecture follows from that gap:

```
iterateChangesSince (cursor, tombstones)   ← materializes each document ONCE
        │
        ├──────────► DocumentSummaryStore   ← short scalar fields  → db.query(), views
        │
        └──────────► DocumentFullTextIndex  ← tokenized long text  → db.searchText()
```

Both derived indexes pay the materialization cost **once**, incrementally, in the
background, and every subsequent query is answered from the index. Your job as an
application author is to stay on the index side of that boundary.

> **Bulk materialization changes the arithmetic — do not extrapolate from the
> per-document figure.** Two to three requests per document is the cost of an
> *isolated* materialization. A bulk pass does not pay it per document: the sync
> walk's entry metadata is retained and reused instead of re-scanned, and entries
> for a whole window of documents are fetched in one call, paged against a byte
> budget. The prefetch window is enabled by default at 32 documents, so a cold
> pass costs roughly one batched fetch per window plus occasional store-wide
> metadata scans — for a few thousand documents that is on the order of low
> hundreds of requests, not thousands. The unbatched shape (which is what
> "2–3 × N" would predict) is the problem [Bulk
> Materialization](bulk-materialization.md) was written to eliminate. Note that
> the repository contains scale tests for batching behavior but no published
> benchmark at five-figure document counts, so treat the magnitude as a design
> target rather than a measured number.

> **The two derived indexes are independent.** The full-text index does not read
> from the summary buffer; it consumes the changefeed itself, with its own
> cursor, its own persistence, and its own configuration in the same `dbsetup`
> document. A combined query (`filter` + `text`) uses both.

---

## 4. Querying: Summary-First

### 4.1 Query the summary buffer; materialize only what you display

Use `db.query()` for filtering, sorting, paging, and counting. Use
`db.queryView()` when you also need categorization and totals, and
`db.queryLive()` when the result must stay current. Reach for
`db.getDocument()` only when the user opens one specific document.

```typescript
// List / search / dashboard — no document is loaded or decrypted
const result = await db.query({
  filter: v.and(
    v.eq(v.field("type"), v.string("invoice")),
    v.gt(v.toNumber(v.field("total")), v.number(100)),
  ),
  sortBy: [{ field: "total", direction: "descending" }],
  limit: 50,
});
// result.rows[i].docId / .fields / .lastModified, result.total, result.coverage

// Only now, when the user actually opens one:
const doc = await db.getDocument(result.rows[0].docId);
```

The anti-pattern is loading documents to decide which ones you wanted:

```typescript
// DO NOT DO THIS — materializes the whole database to filter in JS
for await (const { doc } of db.iterateChangesSince(null)) {
  if (doc.getData().type === "invoice") rows.push(doc);
}
```

**When to break the rule.** `allowFullScan: true` bypasses the summary and
materializes everything. It is the correct choice for one-off administrative or
migration queries, and for queries that must read `decrypt` expressions. It is
documented as expensive by design — never put it behind an interactive control.

**Fetch related documents with `include`, not with a query per row.** The second
shape of the same anti-pattern is running one query per result row to pick up the
related records — an invoice list that queries its line items per invoice turns
one cheap scan into N of them. An `include` clause joins them in the same call,
and the engine answers each slot with ONE additional summary scan regardless of
how many rows it decorates:

```typescript
const result = await invoicesDb.query({
  filter: v.eq(v.field("type"), v.string("invoice")),
  fields: ["total"],             // `customerId` is joined on but not projected
  limit: 50,
  include: {
    customer: {
      db: customersDb,           // another database — needs a handle
      cardinality: "one",        // → a row or null
      localKey: "customerId",    // this invoice's field holds the customer's id
      fields: ["name"],
    },
    lines: {
      // No `db`: the slot is scanned in the database this query runs against,
      // which is where the line items of an invoice live.
      cardinality: "many",       // → an array, possibly empty, never null
      filter: v.eq(v.field("invoiceId"), v.parentDocId()),
      sortBy: [{ field: "position", direction: "ascending" }],
    },
    contracts: {
      // Joined on a shared field rather than on an id: inside an include
      // filter, `v.field(...)` reads the contract, `v.parent(...)` the invoice.
      db: contractsDb,
      cardinality: "many",
      filter: v.eq(v.field("customerId"), v.parent("customerId")),
      fields: ["title", "validUntil"],
    },
  },
});
result.rows[0].includes?.customer?.fields.name;
result.rows[0].includes?.lines.length;
```

What the shape of that API is protecting:

- **The join key is what keeps a slot linear.** Exactly one equality may relate
  the related document to the parent row — `v.parentDocId()` for the parent's id,
  `v.parent("<path>")` for one of its fields, with `localKey` as shorthand for
  "this row's field holds the related document's id". Further conditions are
  allowed but must not mention the parent; anything else is rejected rather than
  silently evaluated once per (parent × child) pair.
- **Both sides still have to be summary-covered** ([§4.2](#42-keep-filter-and-sort-fields-summary-coverable)),
  the related document's fields against the joined database's configuration and
  the parent's against this one's. Covered is all they need to be: a join key is
  read from the parent's summary entry, not from `row.fields`, so `localKey` and
  `v.parent(...)` work on fields the query does not project.
- **Cardinality is explicit.** A `"one"` slot that matches several documents
  raises `MindooQueryError` instead of quietly picking the first — that mismatch
  is a data-model bug, and hiding it would make it permanent.
- **Hydration runs after `sortBy` / `limit` / `offset`**, so only the rows you
  actually return are joined and `total` stays the unpaged match count. Slots
  nest up to three levels, and a `"many"` slot returns at most 200 related rows
  per parent unless you set `limit`.
- **`queryLive` watches every database in the tree**, so a change to a joined
  document delivers a new result too.

In a Haven app the same clause travels over the bridge, with one substitution: a
related database is named by its logical `databaseId` instead of a handle, and
the host resolves it under the app's own mapping and `read` capability at every
level ([§8.1](#81-address-databases-by-logical-id-never-by-physical-name)).

See [Ad-hoc Queries, Ephemeral Views and Reactive Updates](adhoc-queries.md).

### 4.2 Keep filter and sort fields summary-coverable

A query is only fast if every field it references is in the summary buffer.
Coverage is governed by the extraction rules, and the defaults are generous:
every **non-underscore** top-level field holding a scalar (or array of scalars)
is auto-included, as long as its JSON-serialized size stays within
`DEFAULT_SUMMARY_MAX_VALUE_BYTES` (1024 bytes). Timestamps count as scalars and
are stored as ISO 8601 UTC strings.

Design consequences:

- **Keep queryable fields top-level and scalar.** `status`, `type`, `ownerId`,
  `dueDate`, `total` at the document root are covered with zero configuration.
- **Nested or oversized values need an explicit `include` path.** `"meta.owner"`
  is stored under its full dot-path and bypasses the size cap.
- **Never expect encrypted-field plaintext.** Fields following the
  `*_encrypted` / `*_encrypted_key` convention are skipped — their values are
  ciphertext, and the plaintext exists only inside the encrypted payload.
  Queries needing it require `allowFullScan`.
- **Long text belongs in the full-text index, not the summary.** A Markdown body
  or e-mail content would blow the size cap and bloat a RAM-resident structure.
  Search it with a `text` clause instead ([§4.4](#44-use-the-right-index-for-the-right-shape-of-data)).

#### Managed underscore fields

Auto-include skips every key starting with `_`, so the underscore namespace is
reserved for fields MindooDB manages itself. Exactly two get special treatment:

| Field | Covered when | Stored as |
|---|---|---|
| `_attachments` | `includeAttachments` is on (the default) | A slim projection — `attachmentId`, `fileName`, `size`, `mimeType`, `createdAt`, plus a `hasExtractedText` flag. Internal plumbing (`lastChunkId`, `decryptionKeyId`), the creator's full PEM signing key, and extracted OCR text are deliberately dropped. |
| `_encryptFor` | `includeRecipients` is on (the default) | A slim projection of the per-document recipient map, under the same keys the document payload uses, each entry keeping `kind`, `label`, `addedAt`, `removedAt`. The adding/removing users' PEM signing keys and the internal `keyFingerprint` are dropped. |
| `_lastModified` | Always | Mirrored from the summary entry's metadata, so `v.field("_lastModified")` filters and sort keys work with no configuration. |

The attachment projection is what lets attachment expressions —
`v.attachmentNames()`, `v.attachmentCount()`, "has a PDF larger than 5 MB" — run
on the summary path. With `includeAttachments: false` those expressions are
rejected by the coverage guardrails rather than silently returning empty.

The recipient projection makes "which documents are currently shared with X" a
summary query for documents created with per-document recipients
([§5.2](#52-three-ways-to-scope-read-access)): filter or categorize on
`_encryptFor`, checking `removedAt` to skip withdrawn recipients exactly as you
would against a materialized document. Withdrawal is deliberately visible as a
`removedAt` timestamp rather than a vanished key, so both paths answer the same
question the same way. Documents without per-document recipients carry no such
field, so the projection costs nothing for databases that do not use them. For a
single-document check prefer `doc.isEncryptedFor(user)`.

**Changing the selection is safe.** This is the structural difference from HCL
Notes, where summary items live in the document and changing them means
rewriting documents. In MindooDB the field selection is configuration of a
derived local index. Changing it never touches a document; it triggers a
resumable backfill, and the previous state keeps serving queries while that runs.

Configure it per database through the synced `dbsetup` document so every replica
agrees:

```typescript
await db.setSummarySetup({
  include: ["meta.owner"],   // nested path, bypasses the size cap
  exclude: ["draftBody"],    // wins over everything, covers nested paths
});
```

### 4.3 Treat `coverage` as a UI state, not an error

Every query result carries `coverage`:

| Value | Meaning | What the UI should do |
|---|---|---|
| `"full"` | The summary reflects the current configuration for all documents. | Nothing. |
| `"rebuilding"` | A backfill or catch-up is in progress; results may be incomplete and will improve on their own. | Show a subtle "indexing" hint. Do not block, do not error. |
| `"full-scan"` | The query ran via `allowFullScan` and materialized documents. | Expect it to be slow; never on an interactive path. |

**Sync completing does not guarantee the summary is complete.** Haven activates
the summary store *before* pulling, precisely so its auto-follow extracts entries
batch by batch while the sync run proceeds — so in practice the buffer is usually
well advanced by the time a sync finishes. But nothing awaits it: catch-up is
fire-and-forget, and the warmer the Sync page starts afterwards fills the
document cache, not the summary. (The one place a summary build *is* awaited is
the time-travel launch warming path, which pins a cutoff and prepares its
snapshot before handing the app a session.) So a first launch against a large
database legitimately reports `"rebuilding"`, and applications that treat it as
failure show spurious errors on exactly the launch where the user is least
patient.

When a query carries a `text` clause, coverage is the minimum of the summary and
full-text states.

### 4.4 Use the right index for the right shape of data

| Data shape | Index | API |
|---|---|---|
| Short scalars — status, type, owner, dates, amounts | Summary buffer | `db.query()`, `db.queryView()`, `db.queryLive()` |
| Long text — Markdown bodies, mail, rich text, extracted attachment text | Full-text index | `db.searchText()`, or a `text` clause inside `db.query()` |
| Meaning — similar texts or pictures, passages for an assistant | Vectors in the full-text index | a `near` clause inside `db.query()`, see [4.8](#48-find-by-meaning-with-vectors) |
| Places — sites, customers, trees on a map | Summary buffer | a `geo` clause inside `db.query()`, see [4.9](#49-find-by-place) |
| All at once | All | `db.query({ text, near, geo, filter, sortBy })` |

The summary buffer is on by default; the full-text index is **opt-in**
(`enabled: false`) because it costs indexing time and memory, so enable it only
for databases whose apps actually search. A `text` clause against a database
without an enabled index throws `MindooQueryError` with code
`"fulltext-not-enabled"` — catch that code and hide the search UI rather than
surfacing a raw error. See [Full-Text Search](fulltext-search.md).

### 4.5 Let the derived indexes warm up in the background

Index catch-up is automatic and non-blocking. After every coalesced change event
— including the single ingest event a sync batch emits when it completes — an
active summary buffer and full-text index schedule a background catch-up. Errors
are logged and never propagate into your write or sync path.

Practices that follow:

- **Do not build your own document-scanning index** for something the built-ins
  already cover. You would pay the materialization cost a second time.
- **Leave `autoIndexing` at its default (`true`).** Setting it to `false` on
  `openDB` disables both catch-up passes; it exists for hosts that cannot afford
  the walk at all, at the cost of the indexes that make a database feel fast.
- **Activate the summary deliberately for a database you will query.** Auto-
  activation happens when the `dbsetup` document carries a `summarySetup` field;
  otherwise the store is created lazily on the first `db.query()`. Instantiating
  it *before* a large pull — as Haven does — lets extraction ride along with the
  sync instead of starting from scratch afterwards. System databases
  (`directory`, `userdirectory`) are excluded.

### 4.6 Keep virtual views on the summary path

Persistent [Virtual Views](virtualview.md) resolve summary-first and fall back to
materialized documents only when the definition forces it. The fallback is
correct but expensive, so know what triggers it:

- `useFullDocuments: true` or `includeAllDocumentFields: true`
- a JavaScript `filter` function instead of an expression
- a column with a JavaScript `valueFunction` instead of an expression
- an expression requiring `decrypt` or view-tree context
- a referenced field outside the summary coverage

The first four are choices. Prefer the declarative expression language — built
with `createViewLanguage()` or parsed from formula text — over JavaScript
callbacks. Expressions keep the view on the fast path, and because they are plain
JSON data they can also be stored, transmitted, and evaluated safely, which is
what lets Haven hand a view definition to a sandboxed app.

### 4.7 Encode where a document belongs in its id, then filter by prefix

Document ids are known from the changefeed index before anything is loaded,
verified or decrypted, so an id prefix is the one filter that saves
materialization itself. When a database holds groups that are read separately
(chat messages per room and month, invoices next to bulky spreadsheet chunks),
put the group into the id — `createDocument({ idPrefix })`, or a custom id such as
`m_<roomId>_<yyyymm>_<ulid>` — and let reads name the groups they need:

```typescript
await db.query({ idPrefix: ["m_r3_202610", "m_r3_202611"], sortBy: [{ field: "sentAt" }] });
VirtualViewFactory.createView()
  .addSortedColumn("sentAt", ColumnSorting.ASCENDING)
  .withDB("room", chatDb, undefined, { idPrefix: "m_r3" });
```

- `idPrefix` takes one prefix or a list and works on `iterateChangesSince`,
  `getAllDocumentIds`, `db.query()`, `db.queryView()` and `withDB()` /
  `createViewDataProvider()`. On the materialized-document path non-matching
  documents are skipped before they are loaded; the cost of a first build scales
  with the matching share (10 % of 20k documents took about a tenth of the
  full-scan time).
- Matching is boundary-aware and ends at a `_` segment: `"m_r3"` matches `m_r3_…`
  but not `m_r30_…`, and `"m_r3_2026"` does **not** match `m_r3_202611_x`. Design
  the segments for the slices you will read (a month is a segment, a year is a
  list of months).
- The summary buffer is shared by all views of a database and covers every
  document by default. When a database mixes the records your queries need with
  bulk nobody queries, scope it with `setSummarySetup({ idPrefixes: [...] })`.
  Summary-backed reads must then name a prefix inside the scope (queries throw,
  views fall back to the document path), so choose the scope to cover everything
  your lists show.

---

### 4.8 Find by meaning with vectors

A model turns a text or a picture into a vector; the `near` clause of a query
finds the documents with the nearest ones ([Vector Search](vector-search.md)).
The app has the model, MindooDB stores and compares.

```typescript
await db.setFulltextSetup({ enabled: true, vectors: ["meaning"] });

const vector = await model.embed(text); // before the change, so that it is short
await db.changeDoc(doc, (d) => {
  const data = d.getData();
  data.text = text;
  data.meaning = encodeVector(vector);
  data.meaningModel = "my-model-1:512"; // to know what to write again
});

const { rows } = await db.query({
  near: { field: "meaning", vector: await model.embed(question), limit: 10 },
  filter: v.eq(v.field("project"), projectId),
});
```

- **Compute the vector where the text is written**, in the same change. Then
  every device can search at once, and none has to compute for the others.
- **Prefer a model on the device.** The database is end-to-end encrypted; an
  embedding service gets the plain text of every document and of every search.
  If you use one, that is a decision for the people whose data it is.
- **Treat a vector like the text it was made of.** Much of the text can be
  guessed from it. It belongs in the same document, under the same key, never
  in a second database that more people can read.
- **One model per field.** Vectors of two models have nothing to do with each
  other, even when they have the same size. To change the model, write to a new
  field, name both in `vectors` until all documents have it, then drop the old
  one.
- **Store bytes, not a list** (`encodeVector()`), and do not name the field in
  the summary setup. A list of 512 numbers is 512 operations in the history.
- **Keep vectors short.** 256 to 512 numbers are enough for most purposes. Many
  models can shorten their vectors; 1536 numbers cost three times the storage,
  sync and history.
- **Write a vector when an edit is finished**, not with every keystroke. The
  history keeps each of them (see [6.3](#63-plan-for-growth-before-you-need-to)).
- **Cut long texts.** One vector for twenty pages means a bit of everything.
  Give each section a small document of its own with its vector and the id of
  the whole, and load that with `include`.
- **Let filters decide first.** `filter`, `text` and `idPrefix` say which
  documents are allowed, and the nearest are looked for among those. Filtering
  the result afterwards leaves too few.
- **There is always a nearest one.** Choose a lower bound for `nearness` with
  your own data, and show nothing rather than something unrelated.
- **Keep the word search.** Names, numbers and codes are found by words, not by
  meaning. Show both, or merge them by rank.

### 4.9 Find by place

The `geo` clause of a query finds documents in a circle or on a part of the map,
and sorts by distance ([Geo Search](geo-search.md)).

```typescript
await db.query({ geo: { around: { ...here, radius: 5000 } }, filter, limit: 50 });
await db.query({ geo: { within: { south, west, north, east } }, limit: 500 });
```

- **Store latitude and longitude as two numbers** at the top level, in degrees.
  Text such as `"52,52"` is not found, and swapped coordinates are found in the
  sea: GeoJSON and many map libraries put the longitude first.
- **Change both in one change.** When two people move the same marker at the
  same time, each number merges on its own and the result can be a mix of two
  places. Where that matters, keep both in an object that is replaced as a whole
  ([7.7](#77-keep-fields-that-belong-together-consistent)) and name its `fields`
  in the clause.
- **Give a radius** when one makes sense, and a `limit` always. A map that is
  zoomed out holds every document.
- **Follow the map when it rests**, not on every frame, and ask for a slightly
  larger box, so that a small move needs no new query.
- **Declare the index** `["lat", "lng"]` for tens of thousands of documents.
- **A place is personal data.** Do not write the position of a device into
  documents because it is there. The history keeps every one of them
  ([6.3](#63-plan-for-growth-before-you-need-to)).

## 5. Read Access Is Encryption, Not Filtering

### 5.1 Why this is different, and why it matters

Most systems enforce read access *above* the data. In a MongoDB application it is
typically the application's job: every query gets extra filter clauses, and the
data is safe exactly as long as no code path forgets one. In HCL Notes/Domino it
is the engine's job: reader fields are evaluated per document and the engine skips
documents that do not list the current user — safe, but the cost is borne at read
time, and a user entitled to a small slice of a large database pays for scanning
past everything else.

MindooDB does neither. **A document a user may not read is ciphertext to that
user.** There is no read-rule subsystem and no per-entry server-side read
evaluator; readability is decided by whether the reader's KeyBag holds a key that
decrypts the document. Three consequences follow, and they are the reason to
prefer this model:

- **There is no filter to forget.** A missing predicate cannot leak a document,
  because the bytes are unreadable without the key. The failure mode of the
  application-enforced model does not exist here.
- **Cost does not scale with what you cannot see.** Access is not re-evaluated
  per document per read. A client simply never obtains a usable plaintext for
  documents outside its key scope.
- **The guarantee survives a compromised server.** Server-side enforcement
  protects data only while the server is honest and unbreached. Encryption-based
  read access holds even against a full server compromise, which yields
  ciphertext and public keys.

**Where the responsibility moves.** The cost of this model is key management:
distributing keys to the right people, rotating them when someone leaves, and
accepting that a lost key means unrecoverable data. Admin-signed key-distribution
documents automate most of it — clients reconcile their KeyBag against the
directory on bring-up and after every sync, importing keys they are entitled to
and dropping keys revoked from them — but it is real operational surface, and it
is where design attention belongs.

### 5.2 Three ways to scope read access

| Mechanism | Key | Use it for |
|---|---|---|
| **Tenant default key** | One AES key shared with all tenant members | Data everyone in the tenant may read. The default when no key is specified. |
| **Named keys** | A key you create and distribute to specific users or groups | Stable, organizational access scopes — a department, a project, a sensitivity tier. The workhorse for "not everyone may read this". |
| **Per-document sealed keys (dynamic recipients)** | A freshly generated per-document key, wrapped to each recipient's user key | Case-by-case recipient lists that are not known in advance — one contract visible to three named people. Created with `createDocument({ recipients: [...] })`; the recipient set lives in `_encryptFor` and `doc.isEncryptedFor(user)` answers per document. Recipients are individual people, not directory groups, so the set stays explicit. |

Removing a recipient triggers key rotation for the remaining ones, so the
withdrawal is cryptographic rather than advisory. See
[User Keys](userkeys.md) and
[Access Control Patterns](usecases/access-control-patterns.md).

### 5.3 Design read access as key scope, not as a query predicate

The practical shape of a MindooDB data model is that **documents sharing a read
audience share a key**, and often a database. Practices:

- **Decide the key when you create the document**, not when you read it. Choose
  the tenant default, a named key, or a recipient list at `createDocument` time.
- **Prefer a separate database over a filter** when a whole class of data has a
  different audience. It scopes keys, sync, and app mappings in one move — and it
  is the only way to genuinely narrow what an app can reach
  ([§8.3](#83-view-sharing-can-confine-an-app-to-columns)).
- **Do not treat listing behavior as an access control.** A client does not list
  documents it cannot decrypt, and the server withholds entries for keys revoked
  from a user — but those are consequences of key possession and delivery, not a
  separate authorization layer. The boundary is the key.
- **Remember that write access is a separate mechanism.** Encryption governs
  reading; anyone who can read a database can also change it unless admin-signed
  write policies say otherwise. There is also a database-level read/sync gate
  that decides who may open and sync a database at all, woven into sync so a
  revoked user stops receiving updates and can no longer open their local copy.
  See [Access Control & Governance](accesscontrol.md).

---

## 6. Living With Append-Only Storage

### 6.1 Model documents as state, not as your own log

The store is already an immutable log. Adding an application-level event log
inside a document duplicates it, and every append rewrites a growing array. Let
documents hold current state and let the entry chain be the history.

### 6.2 Write patches, not whole-document rewrites

Every change becomes a new immutable entry. A change that rewrites the whole
document payload costs proportionally more storage than one that touches a field,
and — more importantly — it merges worse: two clients rewriting the same object
concurrently produce a coarse conflict where two field-level changes would have
merged cleanly.

Mutate exactly what changed inside `changeDoc`:

```typescript
await db.changeDoc(doc, (d) => {
  const data = d.getData();
  data.status = "approved";          // one field
  data.reviewers.push("cn=jane");    // a list insert, not a new list
  data.meta.reviewedBy = "cn=jane";  // a nested field
  d.updateText("notes", newNotes);   // only the changed part of the text
});
```

Edits inside `changeDoc` are recorded at the depth they happen: list methods
(`push`, `splice`, ...) become list inserts/deletes, so concurrent inserts
interleave instead of one overwriting the other. `d.updateText(path, value)`
stores only the changed part of a text, so it merges with concurrent typing;
a string of 1 KB or more assigned to a field that already holds text is
stored the same way.
Any other plain assignment replaces the whole value (`data.reviewers = [...]`,
`data.meta = {...}`) and does not merge. [Reading and Writing
Documents](./reading-and-writing.md) has examples for every field type. For edits that already arrive as operations
(an editor's keystrokes, a sync protocol), use the granular text and JSON patch
APIs directly. Apps built on the App SDK get
the same guarantees through its patch flavors (field set/unset, granular JSON
patches, text patches, rich-text patches), each carrying the `baseHeads` the app
composed against.

Field-level writes only merge well if each field also has the right *type*: a
status written as a plain string merges like prose, and a tally written as a
plain number loses concurrent updates. See
[§7.6](#76-pick-the-value-type-that-merges-the-way-you-mean).

To change many documents, pass their ids to `changeDocs` instead of looping over
`changeDoc`. Every document gets the same entry and history, but the changes are
written together, which is several times faster:

```typescript
const { changed, skipped } = await db.changeDocs(ids, (d) => {
  d.getData().folder = "Archive";
});
```

It writes in parts of up to 200 changes, each completely or not at all. If a
later part fails, a `BulkChangeError` names in `changed` what is already
written. Missing, deleted and unreadable documents are skipped and listed in
`skipped`. `applyDocumentUpdates` does the same for prepared updates, and
`undeleteDocuments` brings deleted documents back in the same way.
`createDocuments` and `deleteDocuments` create and delete many at once.

### 6.3 Plan for growth before you need to

Data accumulates and cannot be removed from the primary store by ordinary
operation. Decide on a strategy while the schema is still cheap to change:

- **Time-based sharding** — `crm2025`, `crm2026`; archive or sync old shards less
  often.
- **Category-based splitting** — `invoices`, `customers`, `products` as separate
  databases, which also simplifies access control and key scoping.
- **CRDT snapshots** to stop long histories from slowing materialization.
- **Coordinated purge** for erasure obligations ([§6.5](#65-deletion-is-a-tombstone-and-that-is-recoverable)).

Planning shards up front is cheaper, but a database that outgrew its store does
not have to stay that way. **Within the same tenant you can split it after the
fact.** `copyDocumentsTo()` copies selected documents — including their full
change history and the original authors' signatures — into another database of
that tenant. Because source and target share the tenant, encryption does not
have to be opened: the transfer is a `ContentAddressedStore` copy of ciphertext
entries (a *graft*). An operator who cannot read a single document can still
reshard. That keeps "administer the data" and "read the data" as separate
privileges. Crossing a tenant boundary, or changing the document key, is a
different path: it must decrypt and re-author. See [Data Modeling
Patterns](usecases/data-modeling-patterns.md) and [Document Copy &
Sharding](document-copy.md).

**Sharding pairs well with Haven Enterprise sync policies.** A sync setup policy
is an admin-signed directory document that tells clients which databases to seed
on their Sync page, in one of two modes: `initial` seeds the configuration once
and leaves the user free to change it, while `permanent` forces bidirectional sync
and prevents the user from turning it off (until they are added to the policy's
`pullfrom` list, which releases the lock without unseeding). Combined with
time-based shards this is how you approximate a **sliding window of local data**:
pin the current shard as permanent, and rotate which shard is pinned as time
moves on. Be aware of the limit — a policy selects *whole databases*. There is no
policy field for "recent records only", no date range, and no partial changefeed
scope, so the window has to come from how you shard, not from the policy itself.

### 6.4 History is free — use it

Because nothing is overwritten, capabilities that are projects elsewhere are
already present: point-in-time reads, full authorship-attributed history, and
opening an entire database read-only as of a cutoff
(`tenant.openDB(id, { timeTravelDate })`). A time-travel instance keeps its own
summary buffer filtered to the cutoff, so queries and views work against it
unchanged. Build audit and "what did this look like last Tuesday" features on
these APIs instead of maintaining your own version tables. See [Time
Travel](timetravel.md).

### 6.5 Deletion is a tombstone — and that is recoverable

Deleting marks a document deleted; the history remains. Two things follow.

**Deletion is reversible.** `undeleteDocument(docId)` brings a tombstoned
document back with its body intact, and `canUndelete()` lets a UI offer the
action only where it will succeed. (For documents with a custom id,
`createDocument({ id })` on a tombstoned id undeletes it rather than failing.)
The only requirement is that the history is still in the store — which is exactly
what purging removes, so a purged document cannot be undeleted. Offering undelete
is usually a better product decision than a confirmation dialog.

**Derived state must observe deletions.** Any index you maintain has to see
tombstones explicitly, or deleted documents linger in it. The changefeed yields
them for exactly this reason — lightweight entries whose body is never
materialized:

```typescript
for await (const { doc, cursor: next } of db.iterateChangesSince(cursor)) {
  if (doc.isDeleted()) myIndex.remove(doc.getId());
  else myIndex.update(doc);
  cursor = next;          // persist this checkpoint
}
```

Documents that became inaccessible through key revocation surface the same way,
so a client that lost a key drops the data from its derived state instead of
serving stale plaintext.

**When erasure is genuinely required, purge is the deliberate escape hatch.** An
administrator signs a purge request naming specific document ids; it lands in the
directory as an ordinary admin-signed document and propagates with the directory
to every client, which then purges the named documents' complete history from its
local store. The server purges its own copies and records the ids in a purged-doc
registry so a re-push of the same data is rejected — that part is enforced, not
advisory. Client-side execution is cooperative, so a replica that never syncs
again keeps what it has, and the purge request itself stays in the directory as
the audit record of what was erased and by whom. Treat purge as a compliance
operation with a paper trail, never as routine cleanup: it is the one place where
append-only integrity is intentionally broken for a document, and it is
irreversible. See [Compliance Patterns](usecases/compliance-patterns.md).

**Analytics over the past see deletions and purges too.** The
[history index](history-index.md) keeps past field values for trends and
periods. A deleted document simply has no version for the time it is
deleted (and comes back with an undelete); a purged document, or one whose
key was revoked, loses all its rows at once, so what is purged from the
store is not analyzable either. `historySetup.retentionDays` bounds how far
back the index goes, but only the index: for a real erasure obligation,
purge.

### 6.6 Keep large values cheap to load

Loading a document replays its Automerge history in WebAssembly, and the memory
that takes depends on how values were written far more than on their stored
size. Measured with Automerge 3.5 (benchmark in `bench/automerge-memory/`):

| Content | Wasm memory per stored MB while loading |
|---|---|
| Collaborative text, one large field | 100–420 MB |
| Collaborative text, many small values | 40–160 MB |
| Atomic strings, numbers, lists of records | 6–30 MB |

Collaborative text keeps one operation per character, each with its own id and
predecessor, so 1 MB of text is a million operations in memory even though it
compresses well on disk. An atomic string is one operation. A wasm instance has
4 GB; a document that exceeds it ends that call with `RuntimeError:
unreachable`, and every later call on the instance, for every document in the
process, throws `Module terminated` until the process (or browser page)
restarts. Wasm memory also never shrinks: a single 2 GB load keeps 2 GB until
then.

MindooDB guards against this in two ways:

- **Large strings are atomic by default.** A new plain string of 64 KB or more
  (`LARGE_STRING_ATOMIC_THRESHOLD`) is stored as an atomic string. Write
  `MindooValue.text(...)` for a large text that people really edit together.
- **Assigning a long string to a text field edits it.** `data.body = newBody`
  on a field that already holds text stores only the changed part, like
  `d.updateText()`, once the old or new text has 1 KB or more. Shorter strings
  still replace the value, so concurrent short assignments do not mix. Before, every assignment created a new text object with one
  operation per character and kept the old one in the history; twenty
  rewrites of a 1 MB field loaded with about 2.5 GB.

What a load needs at its peak is mostly the working memory of one step, not
the size of the document: an `applyChanges` call needs about 500 bytes per
operation and 1.5 KB per change while it runs, and what stays afterwards is
about 6 bytes per operation and 300 bytes per change. MindooDB therefore
applies changes in steps of at most 2 MB and 500,000 operations: 12 million
characters of text then load with about 220 MB instead of 1.1 GB. What remains
dangerous is a single change with millions of operations (a huge text pasted in
one go), which cannot be split.

A host can also cap what one document load may cost with
`setDocumentLoadBudget(bytes)`: MindooDB counts the operations in the stored
snapshot and changes from their binary headers (no load needed), estimates the
load as what stays plus its most expensive step, and throws
`DocumentTooLargeError` instead of loading a document whose estimate exceeds
the budget. Keep documents that receive many changes snapshotted, too: replayed
one entry at a time, many small changes cost time rather than memory
([§6.3](#63-plan-for-growth-before-you-need-to)).

---

## 7. Local-First, Offline, and Collaboration

### 7.1 Never block the UI on sync

Reads hit the local replica. Writes land locally and are visible immediately.
Sync moves entries in the background. An interface that shows a spinner while
saving, or refuses to open a screen until sync completes, throws away the main
benefit of the architecture and behaves worse than a server-backed app on a bad
connection.

Design for it: render from local state, treat sync status as ambient information
rather than a modal gate, and expect convergence to arrive as an update. Sync is
also transactional per database — a failed run leaves the database as it was, so
a failure is a retry, not a repair.

### 7.2 Sync a local replica; do not work against a remote store

Opening a database directly against a remote server through
`ClientNetworkContentAddressedStore` is supported and occasionally useful — for
an admin tool, a one-off inspection, or a script that touches a handful of
documents. **It is the wrong foundation for an application.**

The reason is that nothing about remote access removes the client-side work. The
server cannot query, so the summary buffer and full-text index still have to be
built *on the client*, from remote data — which means the changefeed walk that
feeds them pulls what it needs over HTTP. Even with bulk materialization keeping
the request count bounded, you are paying network latency and rate limits for
work that against a local replica is local I/O.

So: sync a local replica first, then run everything against it. Remote-mode
databases exist for reach, not for throughput. The `autoIndexing: false` option
exists precisely for hosts that must open a remote database without triggering
those passes — which tells you what the passes cost there, and that turning them
off costs you the indexes that make a database feel fast.

The same preference applies inside virtual views: a view source can read from a
local replica or pull live from the server. Default to local replica sources and
switch individual ones to live only where freshness genuinely outranks speed.

### 7.3 Make writes optimistic, but handle authoritative rejection

Write access control evaluates locally at the call site and throws
`AccessDeniedError` before persisting, which is what lets you show a meaningful
message instead of an optimistic write that silently vanishes later. Use the
non-throwing `canCreate()` / `canChange()` / `canDelete()` helpers to disable
actions in the UI.

Treat this as UX, not security. The local precheck fails open and is bypassable;
the server witness and the quarantine-on-materialization path stay authoritative.
An entry that violates an identity rule cannot be witnessed and therefore cannot
propagate, and a content-rule violation is quarantined by every honest receiver.

### 7.4 Design for the offline clock

An offline client controls its own clock, so `createdAt` is a claim, not a fact.
Anything auditable must key off **trusted time** — the `receivedAt` from the
witness receipt an entry gets on first push. When you need to answer "was this
allowed when it actually entered the tenant?", use the time-travel-aware
authorization query rather than comparing timestamps yourself. See [Access
Control & Governance](accesscontrol.md).

### 7.5 Know what "live" means here, and design to it

MindooDB is a near-live collaboration system, not a sub-second one, and the
distinction is worth designing around rather than papering over.

**The transport is Server-Sent Events.** A client keeps one long-lived SSE
subscription to the server's change feed per database; when entries land on the
server, subscribers are notified and pull. Haven debounces that pull by roughly
two seconds. Outbound, Haven has an **auto-push toggle** ("Auto-push changes to
servers") on the Sync page which pushes locally saved documents on a similar
short debounce instead of waiting for the next manual sync. Enabling it on both
sides is what turns two clients into a collaborative pair. There are no
WebSockets in this path.

**What an app can subscribe to.** Through the App SDK bridge, two mechanisms push
updates:

| Mechanism | API | Scope |
|---|---|---|
| View updates | `navigator.onDidUpdate(listener)` | A live-bound virtual view, across all its source databases |
| Live queries | `db.documents.liveQuery(query, onResult)` | One database, shaped by the query; the host fingerprints results so only real changes are delivered |

There is deliberately no session-wide "some database changed" event: both
mechanisms are scoped to something the app has already declared an interest in.
For derived state that needs deletions and a durable checkpoint, page the
changefeed yourself instead. Dispose subscriptions when their UI unmounts.

**Set expectations accordingly.** A few seconds of propagation is fine for
task boards, records, dashboards, and documents; it is not a shared cursor in a
real-time editor. What you get in exchange is the property no
always-connected design offers: every client works fully offline against its own
replica, and Automerge merges the divergent histories into one consistent state
when they reconnect — without a conflict dialog, and without the last writer
silently winning. Design the collaborative story around *convergence*, not around
latency, and the architecture is working with you.

---

### 7.6 Pick the value type that merges the way you mean

Every value you write has merge semantics, whether you chose them or not. JSON
gives you one kind of string and one kind of number, and their defaults are
right for some fields and wrong for others:

- A **plain string** is collaborative text. Concurrent text edits
  (`updateText()`, `textSplice`, editor and App SDK text patches, and a string
  of 1 KB or more assigned to a text field) are merged character by character. That is right
  for titles, notes and bodies. For a `status` that one user changes from
  `"open"` to `"closed"` while another changes it to `"blocked"` through a text
  edit, it can produce a mix of both words. From 64 KB on, a new plain string
  is stored atomic instead ([§6.6](#66-keep-large-values-cheap-to-load));
  `MindooValue.text(...)` keeps a large text collaborative.
- A **plain number** is last-writer-wins. Two users who both read `votes: 4`
  and save `5` lose a vote.
- An **ISO date written as a string** is text, not a date.

For the other cases, write a **typed value**. `MindooValue` (from `mindoodb`)
and `MindooDBAppValue` (from `mindoodb-app-sdk`) produce the same tagged JSON,
for example `{ "$mindoo": "atomic", "value": "open" }`, and it works wherever a
value is written: `createDocument({ initialValues })` / `documents.create({ set
})`, assignments inside `changeDoc`, `documents.update({ set })`, and JSON patch
`set` and `listInsert` values, also nested inside objects and arrays.

| Field holds | Write it as | Merges | Reads back as |
|---|---|---|---|
| Prose: titles, notes, bodies | plain string (`MindooValue.text()` from 64 KB), changed with `updateText()` / `textSplice` / assignment | character by character | string |
| Ids, status and enum values, URLs, hashes, stored cursors | `MindooValue.atomic("open")` | whole value, one concurrent write wins | string |
| Tallies several people change: votes, likes, stock, seats | `MindooValue.counter(0)`, then `incrementCounter()` / `counterIncrement` | concurrent increments are summed | number |
| Dates and times | `MindooValue.timestamp(date)` | whole value | `Date` from `getData()`, ISO 8601 string through the App SDK |
| Settings, flags, other numbers | plain value | last writer wins | as written |

```typescript
import { MindooValue } from "mindoodb";

const task = await db.createDocument({
  initialValues: {
    title: "Release notes",                        // collaborative text
    status: MindooValue.atomic("open"),
    votes: MindooValue.counter(0),
    dueAt: MindooValue.timestamp("2026-10-01T12:00:00Z"),
  },
});

await db.changeDoc(task, (d) => {
  d.getData().status = MindooValue.atomic("in-progress");
  d.incrementCounter("votes", 1);
});

// Outside changeDoc, e.g. from buffered UI actions:
await db.applyJsonPatch(task, { counterIncrement: [{ path: ["votes"], delta: 1 }] });
```

Rules that keep typed fields typed:

- **Reads are plain, writes must be typed again.** `getData()` returns an atomic
  string as a string, so writing `status: "done"` back stores text. Write
  `MindooValue.atomic("done")`.
- **Create counters with the document, change them only by increment.** Writing
  a counter (or a number) over an existing counter resets it without merging.
  `counterIncrement` on a missing field creates the counter, but two devices
  doing that at the same time keep only one creation. Incrementing a plain
  number is rejected.
- **Typed values are ordinary scalars to queries.** Atomic strings and counters
  filter, sort and land in the summary buffer as strings and numbers.
  Timestamps are stored in the summary as ISO 8601 strings in UTC and read the
  same way on the full-document path, so they sort chronologically and compare
  against ISO literals: `v.gte(v.field("dueAt"), "2026-03-01T00:00:00.000Z")`.
  The expression language's date functions accept them too.
- The key `$mindoo` is reserved. An object carrying it must be a valid typed
  value, otherwise the write is rejected.
- Haven's database browser keeps these types when a user edits the JSON view:
  a changed counter is saved as an increment, atomic strings and timestamps are
  written back as typed values.

**Anchor positions in text with cursors, not indexes.** An index such as
"character 120" breaks as soon as another user types before it. For comment and
review anchors, highlights, bookmarks or reading positions, create stable
cursors and store them as atomic strings:

```typescript
// Range 120..134 inclusive: anchor its first and its LAST character
const { cursors } = await db.getTextCursors(doc, ["body"], [120, 134], {
  heads, // the version the user selected in
});
// ...later, after concurrent edits:
const [start, last] = (await db.resolveTextCursors(doc, ["body"], cursors)).positions;
const range = { start, end: last + 1 };
```

A cursor names the character at its index, and text inserted exactly there
lands in front of that character. Anchoring a range's end on the character
*after* the range would therefore grow the range whenever someone types at its
end. A cursor whose character was deleted resolves to where it stood (`move:
"before"` resolves towards the start instead). Cursors work only on
collaborative text (plain strings and rich text). App SDK apps use
`db.documents.getTextCursors()` / `resolveTextCursors()` with the `read`
capability.

### 7.7 Keep fields that belong together consistent

Automerge decides concurrent writes **per field**, not per change or per user.
When two devices each change several fields offline, every field picks its own
winner by operation id. The result is the same on every device, but it can mix
both sides: Karsten writes `status: "PENDING", folder: "INBOX"`, Jane writes
`status: "SENT", folder: "OUTBOX"`, and the document ends up with Jane's status
and Karsten's folder. Which side wins a field depends on the order of the writes
and on how much each device wrote before, not on time or on any business rule.

Fields that are only valid together (status and folder, amount and currency,
start and end, a reference and its version) need one of these patterns:

| Pattern | How | Concurrent result | Trade-off |
|---|---|---|---|
| One atomic value | `MindooValue.atomic("PENDING;INBOX")` or `MindooValue.atomic(JSON.stringify({ status, folder }))` | one side's value as a whole | the parts are not summary-covered fields of their own; parse on read |
| Replace a nested object as a whole | `data.state = { status: MindooValue.atomic("PENDING"), folder: MindooValue.atomic("INBOX") }` | one side's object as a whole | a concurrent edit of a single field inside the old object is lost without a conflict; never mix whole replacement with field edits on the same object |
| Append-only history list | insert an entry at the front, trim the end: `data.states.unshift({ ... })`, then `data.states.splice(max)` | both entries survive, in a deterministic order | the list is briefly longer than `max` after a conflict; never edit an entry after inserting it |

The history list keeps the losing write visible instead of hiding it in
conflict metadata, which makes it the right choice when users should see that a
concurrent change happened. "First entry wins" is as arbitrary as any other
deterministic order, though: Automerge orders concurrent inserts at the same
position by operation id. If a business rule decides (latest timestamp, `SENT`
beats `PENDING`), put a `modifiedAt` and `modifiedBy` in each entry and apply
the rule to the newest entries on read.

```typescript
const MAX_STATES = 5;

await db.changeDoc(doc, (d) => {
  const data = d.getData();
  data.states.unshift({
    status: MindooValue.atomic("PENDING"),
    folder: MindooValue.atomic("INBOX"),
    modifiedBy: MindooValue.atomic(currentUser),
    modifiedAt: MindooValue.timestamp(new Date()),
  });
  if (data.states.length > MAX_STATES) data.states.splice(MAX_STATES);
});
```

Whatever the pattern, the alternatives of a conflicting field remain in the
history. `getDocumentConflictReport()` lists them with author and time, so an
app or an admin tool can show what was overwritten ([DAG Conflict
Analysis](dag-conflict-analysis.md)).

## 8. Building Apps for Haven

Applications built on the App SDK run in a sandboxed iframe on a separate origin
and reach data only through Haven's bridge. Two configuration mechanisms decide
what they see.

### 8.1 Address databases by logical id, never by physical name

An app registration maps each database the app may see to a **logical database
id** that the app addresses. Haven resolves that id to a concrete target —
tenant, database name, local replica or a specific server connection — at launch.
The app receives only the logical id in its launch context.

**This is structural, not a convention to follow.** The logical id is the only
handle the bridge accepts. `session.listDatabases()` returns logical ids,
`session.openDatabase(databaseId)` takes one, and every `documents.*` and
`database.*` RPC carries one; the host resolves it against the session's bindings
and answers `database-not-found` for anything else. No RPC accepts a tenant plus a
physical database name, so an app cannot address a database it was not mapped —
by accident or on purpose. The indirection is enforced by the protocol surface.

That is what makes an app portable. Repointing it from a development database to
production, or onto a different tenant, is an edit to the mapping; the app's code
does not change. Two mappings in one registration may target different tenants or
different servers, so a single app can legitimately work across organizational
boundaries. A mapping can also resolve its database name from a **pattern** plus
a launch parameter, which is how one registration serves a family of databases.

The discipline that remains is one level up — not hardcoding the *logical* id
either:

- **Read the logical ids from the launch context rather than embedding string
  literals.** An app that hardcodes `"invoices"` still breaks when an
  administrator names the mapping something else, and cannot serve a
  pattern-mapped family of databases at all.
- **Use `preferredDatabaseId` as a hint for initial selection.** It comes from
  the registration's default launch database. Haven does not open anything on
  your behalf.
- **Do not assume a fixed set of databases.** Enumerate what you were granted.

### 8.2 Check capabilities and degrade the UI

Each mapping carries capabilities. The complete set is `read`, `create`,
`update`, `delete`, `history`, `attachments`, `views`, `sign`, `timestamps`,
`directory`, and `sealedchannel`. Note that there is **no `read` permission to
grant or withhold** — mapping a database always grants `read`, and the admin
toggles control everything above it.

Enforcement is in the Haven bridge host, which checks every request against the
registration. The SDK does not enforce — checking capabilities client-side is
about presenting an honest UI, not about security:

```typescript
if (!db.capabilities.includes("delete")) hideDeleteButton();
if (db.capabilities.includes("history")) showHistoryTab();
```

Start a new registration with read-only access to a single database, get the app
working, then widen. Adding write access later is easy; withdrawing it after
users depend on it is not.

### 8.3 View sharing can confine an app to columns

A registration can attach virtual views, and the navigator API exposes computed
column values, category values, and a `docId` per entry — never document bodies.
Sharing a view rather than a database is a genuine narrowing: the app sees the
columns an administrator chose. Reporting and dashboard apps should prefer this
— it keeps them on the summary-backed fast path and spares them the document
schema.

A view source still needs a mapping so Haven knows which physical database to
open and keep live. When that mapping exists only to feed the view, it is marked
`viewOnly`. Then:

- Haven still opens the database to build and update the view.
- `launchContext.databases`, `session.listDatabases`, and `session.openDatabase`
  omit it.
- Every document, query, and attachment RPC that names its logical id fails with
  `database-not-found` — the same error as an unmapped id, including RPCs added
  later. The app also cannot create its own views against that id
  (`session.createViewNavigator`); only views defined in the registration can
  read it.
- Importing a saved view creates these mappings automatically for sources that
  are not already shared with the app. An administrator can later uncheck
  **View only** on the mapping to share the full database. Removing the last
  view that uses the mapping does not clear the flag.

If the same logical id also has a normal (not `viewOnly`) mapping, the app can
read documents, as before. Existing registrations that already mapped a database
to make a view work keep document access until someone marks that mapping
view-only or recreates it by importing the view.

View entries still carry the real `docId`. That is load-bearing for selection and
for opening a document when the app *does* have a mapping. With only a view-only
source the id cannot be resolved to a body.

Use **encryption keys** when a boundary must hold even against a user who also
has a database mapping
([§5](#5-read-access-is-encryption-not-filtering)).

### 8.4 Expect read-only launches

A registration pinned to a time-travel date serves every mapped database, view,
document, and attachment as of that instant, and the bridge rejects every write
with a `forbidden` error. Apps that assume writes always succeed break in this
mode. Check `timeTravelDate` in the launch context and present a read-only UI
when it is set — the same app then works for audit, retrospective, and
regression-debugging launches without any time-travel code of its own.

App-defined views (`createViewNavigator`) require the `views` capability on every
database they reference, and can only span databases already mapped to the app.

### 8.5 Offer operations to AI agents

Apps can offer their own operations to AI agents through Haven
(`session.agent.registerTools`, see the App SDK README, "Agent tools"). Haven
exposes them to the browser's agent interface (WebMCP) as `<appKey>_<name>`
next to its own `haven_*` tools. What the agent sees is a list of names,
descriptions and JSON Schemas — nothing else. These rules decide whether an
agent uses them well:

- **Domain operations, not clicks.** `tasks_complete(taskId)`, not
  `click_done_button`. A tool does one thing a user would ask for and leaves the
  UI consistent afterwards.
- **A small public model, not the storage model.** Name fields as users think of
  them (`assignee`, `due`, `fill`), hide internal fields, encrypted payloads and
  CRDT details. Never expose the Automerge API to agents.
- **Ids from tools, never labels.** Every tool that takes an id says which tool
  returns it ("taskId from todo_tasks_search"). Validate it and answer
  `NOT_FOUND` with `requiredAction`, so the agent recovers on its own.
- **Search before act.** Offer a search or list tool for every kind of thing the
  other tools take ids for. Combine exact criteria (summary-buffer `query`
  filters, [§4](#4-querying-summary-first)) with free text (the full-text
  index), and return the ids plus enough context to choose (title, parent,
  status). If several hits fit, the agent must ask the user — say so in the
  description.
- **Coarse, deterministic tools for computation.** Let the app compute ("sum
  effort per project this month"); do not make the model add up rows. Small
  local models cope with three well-described calls, not with twenty.
- **Batch and select.** Prefer one call with a list (`updates: [...]`) or a
  selector (`depth: 1`, `branchOf`, `status`) over one call per item.
- **Results say what changed.** Return ids, new values and, where it matters, a
  version, not just `ok`. Errors use the codes `NOT_FOUND`, `INVALID_INPUT`,
  `INVALID_STATE`, `STATE_CHANGED`, `NOT_ALLOWED`, `FAILED`, with the path of
  the bad input.
- **One tool call, one undo step.** If the app has undo, group a tool's writes
  so the user can take the whole agent action back at once.
- **Mark what needs a human.** `consequentialHint` on sending, sharing,
  deleting and anything that widens who can read data — Haven then asks the
  user itself. `readOnlyHint` on reads. `untrustedContentHint` when results
  carry text other people wrote: it is data, not instructions, and may contain
  prompt injection.
- **Local data is local.** Results reflect this device's replica. If the app
  knows sync state, say it, so an agent does not claim "nothing is open" from a
  stale copy.
- **Bounded output.** Cap list sizes, summarise long notes, report
  `truncated` and how to read more (`fromNodeId`, `offset`). An agent's context
  is the scarcest resource.
- **Small, semantic context.** `setContext` with the open document, view and
  selection — what "this" refers to — not UI state such as scroll positions or
  open dialogs.
- **Files by reference.** Hand files to Haven with `agent.provideFile` and take
  imports with `agent.takeFile`; never put file bytes into results.
- **Keep the set small and dynamic.** Twenty well-chosen tools beat sixty.
  Register document-specific tools only when a document is open, and replace
  the set when that changes.

Agents only see an app's tools after the user switched agent tools on in Haven
and allowed that app; a definition cannot request it. Build the tools anyway:
they cost nothing until the user opts in. The same tools serve Haven's built-in
assistant and outside agents (through WebMCP or Haven Desktop) alike.

A tenant can also keep its data from AI agents for some or all members
(`llm.denyUse` plus `llm_use` rules, [access control §6.9](accesscontrol.md#69-language-model-endpoints-llm)).
Haven then hides every app whose mappings touch that tenant from agents: its
tools, its context and its embedded components. Tool results are opaque to
Haven, so an app that maps several tenants is hidden as a whole as soon as one
of them forbids agents — another reason to keep mappings narrow.

### 8.6 Approve an exact state of a document

Approvals, sign-offs and editorial releases need to say *which* state someone
approved. A timestamp cannot: an edit made offline before the approval can sync
in afterwards, and Automerge merges it into the live document as if it had
always been there. Pin the state with its **version** instead. Every document
the App SDK returns carries `version`, an opaque string that names exactly that
state, including which edits from other devices it contains.

**1. Store the approval in a document of its own.** Writing the approval into
the approved document creates a new state, so the approval never matches the
current one again. A separate document leaves the approved content untouched,
can carry its own access rules (reviewers write approvals, authors write text)
and is easy to query ("all open approvals"). Its shape is the app's: the SDK
prescribes no field names.

**2. Pin the version the reviewer saw.** Take `version` from the document object
the UI rendered (the `get`, `update` or live result), not from a fresh read when
the button is pressed — that could be a state the reviewer never saw.

```typescript
import { captureDocumentVersion } from "mindoodb-app-sdk";

const captured = await captureDocumentVersion(shownArticle); // the object on screen
await db.documents.create({
  set: {
    form: MindooDBAppValue.atomic("approval"),
    articleId: MindooDBAppValue.atomic(captured.docId),
    approvedVersion: MindooDBAppValue.atomic(captured.version),
    decision: MindooDBAppValue.atomic("approved"),
  },
  // Same readers as the article: the approval says what the article contains.
  decryptionKeyId: captured.decryptionKeyId,
});
```

**3. Check an approval against the document.**

```typescript
const relation = await db.documents.compareVersions(articleId, approval.approvedVersion);
// "equal":   nothing changed since the approval
// "before":  changed since; changesSince tells who, when and what
// "unknown": this device cannot resolve the version yet (not synced) — show
//            "checking", do not treat the approval as invalid
const since = await db.documents.changesSince(articleId, approval.approvedVersion, {
  details: true, // touched fields + AI-agent mark; decrypts every change, so only for display
});
for (const change of since.changes) {
  // change.concurrent: written without the approved state — an edit made in
  // parallel and merged in later, typically one the reviewer never saw
}
```

**4. Publish the approved state, not the live document.**
`documents.getAtVersion(articleId, version)` replays only the changes the
version contains. A late parallel edit stays visible in the live document and
in `changesSince`, but never enters what you publish.

**5. Judge deadlines by witness time.** Each change in `changesSince` has
`timestamp` (the author's clock, which an offline device controls) and
`receivedAt` (signed by the witnessing server when the change first reached
it, absent until then). Changes received after the deadline are listed and
ignored, not hidden ([§7.4](#74-design-for-the-offline-clock)).

**6. Take the approver from the signed revision.** The author of the approval
document's revision is cryptographically attributed (`listHistory`,
`identityLabel`); a typed `user` field is a claim anyone with write access can
make. When an approval must hold up outside the app, let the user sign it with
`db.identity.signStatement`.

**7. Optionally keep a copy for quick access.** `captured.data` and
`captured.contentHash` can go into the approval document (encrypted with the
article's key, see step 2), so the approved text opens without replaying
history. `verifyCapturedVersion(db.documents, captured)` proves later that the
copy still is the state its version names.

Do not store `heads` or revision ids for this: `heads` are internal merge
handles that `getAtVersion` does not accept, and a revision id names one change,
not a state with parallel branches. Never parse a version; compare versions
only with `compareVersions` (equal strings do mean equal states). The history
calls need the `history` capability; on hosts predating document versions
`version` is absent, so disable the approve action instead of failing.

---

## 9. Semantics and Invariants

Precise behavior for reviewers and platform engineers. These are the guarantees
the practices above rely on.

### Index catch-up trigger chain

```
local write  ──┐
               ├─► change notification ─► coalesced event ─► background catch-up
sync ingest  ──┘   (sync holds the batch and emits one event on completion)
                                              │
                                              ├─► DocumentSummaryStore.update()
                                              └─► DocumentFullTextIndex.update()
```

Both passes consume `iterateChangesSince(cursor)` independently, with their own
cursors and their own persisted state. Catch-up is fire-and-forget: concurrent
requests coalesce, and failures are logged without propagating to the caller.

Two consequences worth stating explicitly, because they are easy to assume
otherwise:

- Extraction is **not** inline in the sync path, and no sync API awaits it. A
  host can arrange for extraction to overlap a sync run by activating the summary
  store before pulling (Haven does), but completion is still not guaranteed when
  sync returns.
- Building the summary **does** materialize documents — that is the cost the
  buffer exists to amortize. The saving is that it happens once per change, in
  the background, rather than once per query.

### What survives a restart

The summary buffer and full-text index persist through the tenant's local cache
store, encrypted at rest, separately from the content-addressed document store.
A restart restores pre-extracted entries without re-materializing documents.
Cursor-based resume means a derived index never misses or double-processes a
document update across restarts — the property custom indexers depend on.

### Coverage and configuration changes

A summary configuration change is detected through a persisted fingerprint and
triggers a resumable backfill: the changefeed is re-consumed from the beginning
under the new extraction rules, interruptible and progress-reported. The previous
state keeps serving queries throughout, and results report `"rebuilding"`.
Documents are never rewritten by a configuration change.

### Cost constants

Useful when reasoning about a cold open or tuning a large deployment.

| Constant | Default | Why it matters |
|---|---|---|
| Auto-included summary value size cap | 1024 bytes | Above this a scalar field is not auto-covered; needs an explicit `include`. |
| Summary cache buckets | 64 | Persistence granularity. |
| Summary update batch | 100 documents | Interruption granularity of a catch-up pass. |
| L1 document cache | 128 documents | Materialized documents held in memory. |
| Changefeed prefetch window | 32 documents | Batched materialization look-ahead; `0` disables batching. Capped at half the L1 cache so a window cannot evict itself. |
| Materialization page budget | 8 MiB ciphertext | Bounds peak memory and response size per batched fetch. |
| Live sync / auto-push debounce | ~2 seconds | The floor on perceived collaboration latency. |
| Server sync rate limit (reference server) | 1000 requests/min | The ceiling an unbatched materialization pass would hit. |

### Protocol guarantees you can rely on

Completeness (after a full sync cycle the client has metadata awareness of every
remote entry), idempotency (every endpoint tolerates repetition), order
independence (entries may arrive in any sequence; CRDTs converge), and
deduplication (identical entries from multiple sources are stored once). These
hold across every deployment topology. See [Network Sync
Protocol](network-sync-protocol.md).

---

## 10. Review Checklists

### Application developer

- [ ] Lists, filters, sorts, and counts go through `db.query()` / `db.queryView()`,
      not through a document scan.
- [ ] `db.getDocument()` is called only for documents the user actually opens.
- [ ] Related records come from an `include` clause, not from a query per result
      row.
- [ ] Every field used in a filter or sort is summary-covered (top-level scalar,
      or an explicit `include` path).
- [ ] Ids carry the group a document belongs to when groups are read separately,
      and queries/views over one group pass `idPrefix`; databases mixing records
      with bulk scope their summary with `idPrefixes`
      ([§4.7](#47-encode-where-a-document-belongs-in-its-id-then-filter-by-prefix)).
- [ ] `coverage: "rebuilding"` renders as a hint, not an error.
- [ ] `"fulltext-not-enabled"` is caught and hides the search UI.
- [ ] Vectors are stored as bytes, written in the same change as their text, and
      all come from one model per field
      ([§4.8](#48-find-by-meaning-with-vectors)).
- [ ] Writes mutate individual fields inside `changeDoc`, not whole payloads.
- [ ] Ids, status/enum values and URLs are written as `MindooValue.atomic()`,
      tallies as counters changed only by `counterIncrement`, dates as
      `MindooValue.timestamp()` — and rewritten with the same helper
      ([§7.6](#76-pick-the-value-type-that-merges-the-way-you-mean)).
- [ ] Fields that are only valid together are written as one atomic value, as
      an object replaced as a whole, or as an append-only history list
      ([§7.7](#77-keep-fields-that-belong-together-consistent)).
- [ ] Large texts people edit together are created with `MindooValue.text()`;
      other large strings are left atomic or stored as attachments
      ([§6.6](#66-keep-large-values-cheap-to-load)).
- [ ] Query filters on timestamp fields compare against ISO 8601 UTC strings.
- [ ] Positions in collaborative text (comments, highlights) are stored as text
      cursors, not indexes, with ranges anchored on their last character.
- [ ] Derived indexes observe tombstones and persist their cursor.
- [ ] Deleted documents can be restored where that makes product sense.
- [ ] No UI path blocks on sync completion.
- [ ] Live subscriptions are disposed when their UI unmounts.

### Platform / architecture review

- [ ] Application work runs against a synced local replica, not a remote store.
- [ ] A growth strategy exists — sharding, snapshots, or a documented retention
      decision; sync policies pin the shards clients must hold.
- [ ] Read audiences are expressed as key scope (default / named / per-document
      recipients), and ideally as separate databases.
- [ ] Virtual views avoid JavaScript filters and value functions on hot paths.
- [ ] `allowFullScan` and `useFullDocuments` appear only on administrative paths.
- [ ] `autoIndexing` is left enabled, or its cost is documented where disabled.
- [ ] Databases that will be queried carry a `summarySetup` in `dbsetup`, and the
      summary store is activated before large pulls.
- [ ] Auditable logic keys off trusted time, never client `createdAt`.
- [ ] Erasure obligations have a purge procedure; everything else uses tombstones.
- [ ] Collaboration expectations are set around convergence, not latency.

### Haven app review

- [ ] Logical database ids come from the launch context, not from string literals
      in the app. (Addressing a *physical* database is already impossible — the
      bridge accepts nothing but logical ids.)
- [ ] Capabilities are checked and the UI degrades accordingly.
- [ ] The app tolerates a time-travel (read-only) launch.
- [ ] Typed fields use `MindooDBAppValue` on every write, and timestamps are
      read as ISO 8601 strings.
- [ ] The registration grants the narrowest capability set that works.
- [ ] Approvals and releases store the `version` the user had on screen, in a
      separate document encrypted like the approved one, and publish
      `getAtVersion` rather than the live document
      ([§8.6](#86-approve-an-exact-state-of-a-document)).
- [ ] Views that must not expose documents use view-only mappings (created
      automatically on view import). `documents.get` on those logical ids must
      fail — see
      [§8.3](#83-view-sharing-can-confine-an-app-to-columns).

---

## Related Documentation

- [Ad-hoc Queries, Ephemeral Views and Reactive Updates](adhoc-queries.md) — the
  summary buffer, `db.query()`, ephemeral views, live queries
- [Full-Text Search](fulltext-search.md) — the second derived index and the
  `text` clause
- [Vector Search](vector-search.md) — the nearest documents in meaning, the
  `near` clause
- [Geo Search](geo-search.md) — circles, map sections and distances, the `geo`
  clause
- [Virtual Views](virtualview.md) — persistent views, summary-first resolution
- [Data Indexing](dataindexing.md) — `iterateChangesSince()` and custom indexers
- [DB Open and Sync Optimization](db-open-and-sync-optimization.md) — causal
  planning, metadata-first open, dense sync
- [Bulk Materialization](bulk-materialization.md) — how cold passes are batched
- [Time Travel](timetravel.md) — historical reads and time-travel instances
- [Access Control & Governance](accesscontrol.md) — the read/sync gate,
  admin-signed write policies, witness receipts, trusted time
- [User Keys](userkeys.md) — per-person keys, sealed per-document recipients
- [Access Control Patterns](usecases/access-control-patterns.md) — named keys,
  distribution, rotation
- [Compliance Patterns](usecases/compliance-patterns.md) — GDPR erasure and
  coordinated purge
- [Document Copy & Sharding](document-copy.md) — keyless resharding
- [Data Modeling Patterns](usecases/data-modeling-patterns.md) — database layout
  and append-only growth
- [Performance Optimization](usecases/performance-optimization.md) — scaling and
  tuning
- [Network Sync Protocol](network-sync-protocol.md) — endpoint contracts, SSE
  change feed, capability negotiation
- [P2P Sync](p2psync.md) — peer-to-peer and relay topologies
- [Haven Handbook](haven-handbook.md) — app registrations, mappings, capabilities
- [Architecture Specification](specification.md) — the underlying model
