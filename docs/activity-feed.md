# Activity feed

The activity feed answers "who changed what, and when" from the application's point of view: "Anna edited *Offer Müller GmbH* (3 sections, 12 changes)" instead of "document `wj7f3…` of type `wordChunk` changed". It is a local, derived index. Nothing of it is synced, and it can be dropped and rebuilt at any time.

## Where the entries come from

`iterateChangesSince` yields one merged head per document, so revisions in between and their authors are lost. The feed reads the store instead: `ContentAddressedStore.scanEntriesSince` returns entry **metadata** in receipt order (`docId`, `entryType`, `createdAt`, author key, `dependencyIds`, witness time), without decrypting anything.

For every `doc_create`, `doc_change`, `doc_delete` and `doc_undelete` entry, the index does the following:

1. It drops entries whose key the reader does not hold (`tenant.hasDecryptionKey`). It also drops technical documents (`dbsetup`, `$…`, `acl_…`) and entries older than the initial window (30 days by default).
2. It asks an `ActivityClassifier` which **subject** the document belongs to. The subject is the document the user perceives as "the thing". `null` means the document does not take part in the feed.
3. It groups the entry into an **event**: same subject, same author, same verb, at most 15 minutes after the previous entry. A `create` followed by edits stays one `create` event.

Every event records, for each document it touched, the entry ids **before** and **after** the event. `before` holds the parents of its first changes that lie outside the event; `after` holds its heads. `db.materializeDocumentAtHeads(docId, ids)` turns them into the two states, so an app can show exactly what changed.

## Rules

`createSummaryRuleClassifier(rules, readFields)` classifies documents with declarative rules, evaluated against the summary buffer. No document is loaded.

```ts
const rules: ActivityRules = {
  subjects: [
    { id: "word", match: { type: "word" }, fields: ["title"], report: ["create", "edit", "delete", "comment"] },
    { id: "deal", match: { type: "deal" }, fields: ["title", "stage", "amount"],
      events: [{ id: "won", when: { field: "stage", to: "won" }, highlight: true }] },
  ],
  parts: [
    { match: { type: "wordChunk" }, subject: "parentId" },             // counts as "edit" of the document
    { match: { type: "wordComment" }, subject: "parentId", as: "comment" },
  ],
};
```

- A document that matches a **subject** rule is its own subject. One that matches a **part** rule belongs to the document its `subject` field names. Part chains are followed for up to three steps.
- `fields` are kept with every event as a snapshot, so a deleted document keeps its title.
- A part rule's `fields` are kept per changed part (`event.docs[].fields`), so a line can name what changed inside the subject: the nodes of a mind map, for example. A part deleted later keeps the values it had.
- `report` limits the verbs. The built-in verbs are `create`, `edit`, `delete` and `restore`; part rules add their own (`as`).
- `events` turn field changes into business events: `to`, `from` (both together: one transition, such as `lead` → `open`) or `changed`. `highlight` marks the important ones. Such events are never merged into a session; they come on top of the edit session they happened in.
- When several rules match, the first one wins. `mergeActivityRules(owner, ...components)` puts the rules of the app that owns the database first.
- The summary must contain the fields the rules use (`activityRuleFields(rules)`). Top-level scalars are in it by default. A nested path such as `deal.status` is only there when the database's summary setup includes it (`setSummarySetup({ include: ["deal.status"] })`), and the rules use the same dotted name.

In a [draft](drafts.md), `createMindooDBActivitySource(draftDb)` reads only
the draft's own entries: the feed then lists what the draft changed.

## Storage

`ActivityTable` has two implementations:

- `MemoryActivityTable`, for tests and hosts without SQLite.
- `SqliteActivityTable`, for an encrypted cache database (SQLCipher) on devices. Rows are not encrypted by MindooDB.

One table holds the feeds of any number of databases and tenants, keyed by `feedKey` (for example `<tenantId>/<dbId>`), so a feed across them is a single query:

```ts
const page = await table.query({ feedKeys: ["t1/crm", "t2/projects"], excludeActorKeys: [myKey], limit: 50 });
// page.events newest first; pass page.nextCursor as `after` for the next page
```

## Running it

```ts
const index = new ActivityIndex({
  feedKey: `${tenantId}/${dbId}`,
  source: createMindooDBActivitySource(db),
  table,
  classifier: createSummaryRuleClassifier(rules, createSummaryFieldReader(db), { prepare: summaryPrepare(db) }),
});
await index.update();   // after syncs, local writes, periodically; incremental and idempotent
await index.prune(Date.now() - 180 * 24 * 3600 * 1000);
```

- `update()` is incremental and resumable. The cursor is written in the same table write as the events.
- When the store's cursor epoch changes, the index rescans the store. Entries already in the feed are recognized by id, so nothing is counted twice.
- An entry that a witness stamps later marks its event as trusted.
- When the rules change (a new fingerprint), the cached document mapping is rebuilt.

Throughput: about 11 µs per entry with SQLite (Node 24, Apple Silicon, 20,000 entries; `ACTIVITY_BENCH=20000 npm test -- ActivityIndexBench`).
