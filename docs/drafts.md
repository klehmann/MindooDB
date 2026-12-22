# Drafts

## Overview

A **draft** lets changes to a tenant's databases stay on one device until
somebody has looked at them. Typical case: an AI agent works through
several runs, a person adds manual rework, and only then are the changes
**committed** (written to the live databases and synced) or **discarded**.
Until then the agent can change or delete half a database without anything
leaving the device.

- Changes made in a draft are ordinary signed, encrypted entries. They go
  into a local **overlay store** that no sync reads.
- Changes arriving by sync (or written through the live database) land in
  the live database as before and are **visible in the draft at once**:
  Automerge merges them with the draft's own changes, document by document.
- **Commit** copies the draft's entries into the live stores; the next sync
  sends them like any local change. Because they are entries of a concurrent
  branch, there is no technical conflict even if the live database changed
  meanwhile. **Discard** deletes the overlay; the live database never saw it.
- Indexes are **not copied**. The draft keeps summary rows only for the
  documents it changed, and reads combine them with the live database's
  rows (see [Indexes in a draft](#indexes-in-a-draft)).

## Using a draft

```typescript
const draft = await tenant.createDraft({ label: "Agent: clean up deals" });

// The database as the draft sees it. Same MindooDB API; writes go into the draft.
const crm = await draft.openDB("crm");
const deal = await crm.getDocument(dealId);
await crm.changeDoc(deal, (d) => { d.getData().stage = "won"; });
await crm.query({ filter: v.eq(v.field("stage"), "won") });   // sees the draft

// Review
const changes = await draft.listChanges();         // per database: created/changed/deleted documents
const diff = await draft.diff("crm", dealId);      // top-level fields, live against draft

// Decide
await draft.commit({ dbId: "crm", docIds: [dealId] });  // some documents of one database
await draft.discard({ dbId: "crm", docIds: [otherId] }); // drop some documents
await draft.commit();                                     // everything that is left; ends the draft
// or: await draft.discard();                             // drop everything; ends the draft
```

- A draft covers the whole tenant: every database opened through
  `draft.openDB()` belongs to it, so a change that spans several databases
  is tried and dropped as a whole.
- A tenant can have **several drafts at once**, for example one per agent
  task. Each has its own overlay stores, caches, summary rows and full-text
  rows (all keyed by its id), so they never see each other's changes.
  `tenant.listDrafts()` lists them (oldest first), `tenant.openDraft(id)`
  returns one, `tenant.createDraft()` starts another. They survive restarts
  (see [Persistence](#persistence)).
- `tenant.startDraft()` returns the newest draft or creates one,
  `tenant.getActiveDraft()` the newest draft or `null`: shortcuts for hosts
  that work with one draft at a time.
- Drafts are committed one after the other. Two drafts that changed the
  same document merge like two replicas: committing the first puts its
  changes into the live database, where the second sees them at once; the
  second commit adds its own. There is no technical conflict.
- `commit()` and `discard()` without options work on every database of the
  draft and end it. With `dbId` they work on one database, with `dbId` and
  `docIds` on some of its documents. The draft ends when nothing is left in
  it. `MindooDraftCommitResult.finished` says whether it ended.
- `db.getDraftId()` tells a draft's instance (the draft id) from a live one
  (`null`).

### Commit

`commit()` copies the draft's entries of the selected documents into the
live stores (attachment chunks first, then the document entries in causal
order), lets the live database index them, and removes them from the
overlay.

- Entries are copied, not rewritten: author, signature, `createdAt` and the
  [change attribution](change-attribution.md) (agent, tool, `runId`) stay as
  they were written in the draft.
- With the trusted clock (`timeBasis: "trusted"`, see
  [timetravel.md](timetravel.md)) the entries count from when the server
  witnesses them, that is after the commit: what the organization knew,
  when.
- A database's entries are written in one `putEntries` call. Several
  databases are committed one after the other; if that stops halfway, the
  databases not yet committed stay in the draft and `commit()` can be
  called again.

### Discard

`discard()` deletes the overlay stores and everything the draft persisted
in the cache (metadata, documents, summary rows and mask). With `docIds`,
only those documents' draft entries are deleted and the draft instance reads
them again from the live store.

## How it works

```
draft instance of "crm" (BaseMindooDB, cache prefix <tenant>/<store>/draft/<draftId>)
  └─ LayeredContentAddressedStore
       ├─ reads:  overlay ∪ live store
       └─ writes: overlay only ──► overlay store "draft.<draftId>.crm" (local, never synced)
                                   live store of "crm" (sync reads and writes only here)
```

- `LayeredContentAddressedStore(base, overlay)` implements the full store
  interface: entry reads ask both layers, `putEntries` writes to the
  overlay only, materialization plans combine the entries of both layers
  for documents the draft changed, and `scanEntriesSince` pages through the
  base and then the overlay with a cursor that keeps both positions.
  Purges and deletes only touch the overlay.
- The overlay store is created by the tenant's store factory under its own
  database id (`draft.<draftId>.<dbId>`, hashed when too long), so every
  platform keeps it where it keeps its stores, encrypted like them.
- The draft instance is a `BaseMindooDB` over the layered stores, with its
  own cache prefix (`…/draft/<draftId>`): its index of documents, document
  cache and own summary rows are separate from the live instance's. It is
  opened by `MindooTenant.openDB(dbId, { draftId })`, which `draft.openDB()`
  calls; the live instance of the database is opened first.
- The **touched set** of a database is the set of documents with entries in
  its overlay. It is read from the overlay when the draft instance opens and
  grows with every write.
- Sync is unchanged: it works on the live stores only. A draft instance
  refuses `pushChangesTo` and `pullChangesFrom`.

## Indexes in a draft

### Summary, `query`, `aggregate`, `queryView`

The draft's summary (`DraftSummaryStore`) combines the live database's
summary with an own summary of the touched documents:

- **In SQL** (`SqliteSummaryTable`): the draft writes rows only for the
  touched documents, under its own summary key, and records the touched
  documents in the table `summary_mask`. Queries read a virtual key that the
  table serves as the live rows without the masked documents plus the
  draft's rows (`UNION ALL` with an anti-join on the mask). SQLite pushes
  the query's conditions into both arms, so the summary's expression
  indexes serve them. Sorted pages take the first `offset + limit` rows of
  each side through its index and merge only those.
- **In memory**: an entry comes from the draft's summary when the document
  is touched, else from the live summary.
- A touched document that is deleted in the draft (or left the summary's
  scope) has a mask entry and no row: it is gone from the draft's results.
- Live changes to untouched documents need no work in the draft: their live
  rows are the draft's. Live changes to touched documents are applied to
  the draft's rows by the draft instance's sync.
- Summary-backed views (`queryView`, VirtualViews over the summary) read
  the combined changes: entries of either summary, removals, and documents
  that entered or left the draft.

### Full-text search

The draft's full-text index (`DraftFullTextIndex`) works like its summary:
the live index for untouched documents, an own index of the touched ones.

- **FTS5**: the live index's matches without the documents in the table
  `fts_mask` (the touched set), plus the draft index's matches. Both arms
  are one SQL source, so `query({ text })` joins it with the summary rows as
  usual.
- **In memory (MiniSearch)**: both engines are searched, hits of touched
  documents come from the draft's engine only.
- Scores come from the index that found a document (bm25 or MiniSearch over
  its own documents): the order of a few draft hits among many live ones can
  differ slightly from one index over everything.

### Activity feed

`createMindooDBActivitySource(db)` on a draft instance reads the draft's own
entries (the overlay), so an [activity feed](activity-feed.md) over it lists
what the draft changed, classified with the app's rules against the draft's
summary. Business events (`when: { from, to }`) compare against the live
values of a document (`ActivitySource.baselineFields`), so "Agent set *Deal
Müller* to *won*" shows up as in the live feed.

Use a feed key of its own for the draft (for example
`<tenantId>/<dbId>/draft/<draftId>`) and clear that feed after a commit or a
discard (`table.clear(feedKey)`): its events point at entries that are no
longer in the draft.

### Views kept in SQLite

A summary-fed VirtualView kept in SQLite (`useSqlStorage`) over a draft
instance starts as a **copy of the live view**, then follows the draft
incrementally:

```typescript
const view = buildView(await draft.openDB("crm"));   // same definition as the live view
await view.useSqlStorage(sql, SqlViewIndex.draftViewId("deals", draft.id), version, {
  copyFrom: "deals",                                   // the live view's id
});
await view.update();   // applies only what the draft changed (and live changes since)
```

- `copyFrom` copies the live view's rows, categories, counts, totals and
  provider state in SQL (`SqlViewIndex.copyFrom`), when the draft's view is
  still empty and the live view has the same version. Without a live view
  (or with another version) the draft's view is built from scratch.
- The copied state is a position of the live summary. The draft's summary
  answers it with the live changes since then plus everything the draft
  changed, so the first update reads only those.
- Navigation, counts, totals and positions are those of an ordinary stored
  view: exact, with no overlay at read time. The price is a second set of
  rows per draft and view, and live changes are applied to both views (from
  the summary, without decrypting documents).
- When a draft ends, its copies are not needed any more:
  `SqlViewIndex.dropDraftViews(sql, draftId)` drops every view whose id ends
  in the draft's suffix.
- Views fed from the summary in memory (`queryView`, VirtualViews without
  `useSqlStorage`) work incrementally without a copy.

### History

- The **history index** shows the live database: drafts never enter it.
  `queryHistory`, `trend` and the other history queries of a draft instance
  answer from the live database; after a commit the entries are indexed
  like any other change. `asOf` queries and time travel also read the live
  database.

## What a draft cannot do

These operations reach beyond the draft and throw `DraftNotAllowedError`
(blocked, not queued for the commit):

- opening the `directory`, the `userdirectory` and admin-only databases in
  a draft;
- recipient and key changes: `addRecipients`, `removeRecipients`,
  `setRecipients`, `repairRecipients`, `revealHistory`, `createDepositKey`;
- index configuration: `setSummarySetup`, `setFulltextSetup`,
  `setExtractionSetup`, `setHistorySetup`, and any write to the `dbsetup`
  document;
- purges: `purgeDocumentHistory`, `requestPurgeOfDeletedDocuments`,
  `applyPurgeRequests`;
- sync: `pushChangesTo`, `pullChangesFrom`;
- `copyDocumentTo` / `copyDocumentsTo` into a database outside the draft.

Invitations, rights and new databases are tenant and directory actions:
they are done outside the draft.

## Agents' changes per tenant policy

A tenant admin decides whether clients collect AI agents' changes in drafts:
`llm.agentDrafts` in the tenant default policy (absent or `true` = collect,
`false` = agents write live), read with
`MindooTenantDirectory.getLlmEndpointPolicy()`. See
[access control §6.9](accesscontrol.md#69-language-model-endpoints-llm).
Haven gives every agent (a chat of its assistant, an agent job, a program
such as Goose) a draft of its own.

## Persistence

A draft survives app restarts and browser reloads:

- The overlay stores persist like any store of the platform (SQLite files,
  IndexedDB, OPFS).
- The draft instance's caches persist under its cache prefix, its summary
  rows and mask in the summary table.
- The drafts' info (id, label, databases per draft) is one record of type
  `draft` in the tenant's local cache store, read by `listDrafts()`. Without
  a cache store (tests, in-memory setups) it lives as long as the tenant
  object.

Discarding or committing everything of a draft deletes all of its data.

## Costs

Measured with `DraftBench` (`BENCH_DRAFT=1 BENCH_DEALS=50000 npm test -- DraftBench`,
Mac, Node 22, in-memory stores, summary table in SQLite, 4 workers):

| | live | draft, 100 documents changed | draft, 10,000 documents changed |
|---|---|---|---|
| open the draft (cold, index of 50,000 documents) | – | 264 ms | 246 ms |
| agent run (one change per document) | – | 0.1 s (1.0 ms/doc) | 8.8 s (0.9 ms/doc) |
| summary catch-up after the run | – | 63 ms | 356 ms |
| summary rows the draft keeps | – | 100 | 10,000 |
| aggregate (group by stage, sum) | 80 ms | 248 ms | 293 ms |
| sorted page (filter, 50 rows) | 0.8 ms | 9 ms | 16 ms |
| count with a filter | 78 ms | 87 ms | 92 ms |
| full-text search (20 hits) | 2.5 ms | 2.6 ms | 3.0 ms |
| query with a text clause and a filter | 80 ms | 117 ms | 188 ms |
| SQL view (category, sort, total): built / copied into the draft | 1.7 s | 232 ms + 8 ms update | 215 ms + 647 ms update |
| `listChanges()` | – | 3 ms | 1.5 s |
| `commit()` | – | – | 1.8 s (10,000 entries) |

- Opening a draft builds the draft instance's document index from the
  store's metadata, without decrypting documents. Later opens restore it
  from the draft's cache.
- Aggregates over the whole database cost about three times the live
  aggregate: every live row is checked against the mask.
- Live changes that arrive during a draft are applied to the live instance
  and, for the draft's index of documents, to the draft instance.

## Related

- [change-attribution.md](change-attribution.md): who wrote a change (agent,
  tool, run) – kept through the commit.
- [history-index.md](history-index.md): agent runs after the commit.
- [adhoc-queries.md](adhoc-queries.md): the summary that drafts overlay.
- [timetravel.md](timetravel.md): reading past states (of the live database).
