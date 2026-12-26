# History Index

## Overview

MindooDB never overwrites anything: every change is a signed entry in an
append-only store, so every past state of a database can be reconstructed.
[Time-travel instances](timetravel.md#time-travel-database-instances) do
exactly that for one point in time. For **trends and periods** they are too
expensive: a weekly series over a year would materialize the database 52
times.

The **history index** keeps, per document and tracked field, every value
the field ever had together with the time span it was valid in (system-time
versioning in the sense of SQL:2011). It is a local, derived index like the
summary and the full-text index:

- **Opt-in per database**, configured in the synced `dbsetup` document;
  every device builds its own index from what *it* can decrypt.
- **Built in the background**, in the materialization workers, with
  progress, abort and resume.
- **Exact**: for a point in time t the index holds the state that
  `openDB(id, { timeTravelDate: t, timeBasis })` shows (verified by a
  property test with concurrent edits on two replicas and entries an
  offline replica delivers late).
- **Compact**: about 55 bytes per field change in SQLite.

Queries over the index (`queryHistory`, `trend`, `durations`,
`transitions`, `changeStats`) are described in [Queries](#queries).

## Setup

```typescript
await db.setHistorySetup({
  enabled: true,
  fields: ["stage", "amount", "owner"],  // dot paths allowed; omitted: summarySetup.include
  timeBasis: "trusted",                  // default; or "author" (see timetravel.md)
  coalesceSeconds: 0,                    // default: every point in time
  coalesceAgentRuns: true,               // one version per AI-agent run (default false)
  retentionDays: 730,                    // omit to keep everything
  idPrefixes: ["deal"],                  // like SummaryConfig.idPrefixes
});
```

| Option | Default | Meaning |
|---|---|---|
| `enabled` | `false` | Nothing is built without it. Setting `null` (or `enabled: false`) drops the index on every device. |
| `fields` | `summarySetup.include` | Field paths to track, at most 32. Fields starting with `_` are internal and cannot be tracked. |
| `timeBasis` | `"trusted"` | Clock of the spans: witness time (stable past) or the author's clock. See [Which clock](timetravel.md#which-clock-timebasis). |
| `coalesceSeconds` | `0` | Changes of the same author (signing key) within this many seconds of each other become one version, stamped with the time of the last of them. Only worth it for data that is saved very often; an AI agent signs with its user's key, so its changes and the user's merge too. Deletions and undeletions are never merged. |
| `coalesceAgentRuns` | `false` | Consecutive changes of one AI-agent run (the same `runId` in their [change attribution](change-attribution.md), same signing key) become one version, stamped with the time of the last of them. An agent that sets stage, amount and owner in three tool calls is one change for `changeStats`, `transitions` and `durations`. Changes without a run id are never merged; deletions and undeletions end a run. |
| `retentionDays` | none | Spans that *ended* longer ago are dropped from the index (never from the store). Values still valid are always kept. |
| `idPrefixes` | all | Only documents whose id matches a prefix. The `dbsetup` document itself is never indexed. |

The setup syncs like `summarySetup` and `fulltextSetup`. Changing it
rebuilds the index from scratch (the fingerprint of fields, clock,
coalescing, retention and prefixes no longer matches). System databases
(directory, user directory, join requests, admin-only databases) and
time-travel instances have no history index. In databases with access
control the index holds what the access rules accept, see
[Access control](#access-control).

### Following the database

Once enabled, the index follows the database in the background like the
summary: after every coalesced change event (a sync batch, a local commit)
it indexes the new entries. `setSummaryAutoUpdateEnabled(false)` stops
that for all derived indexes; `updateHistoryIndex()` then runs it on
demand.

## Progress

The build follows the pattern of the VirtualViews (`onProgress`,
`AbortSignal`), so apps and Haven need nothing new:

```typescript
const status = await db.getHistoryIndexStatus();
// { state: "disabled" | "idle" | "building" | "catching-up" | "ready" | "paused" | "error",
//   entriesDone, entriesTotal, docsDone, docsTotal, etaMs,
//   coveredFrom, coveredUntil, docs, versions, rows, sizeBytes, storage, undecidedDocs, lastError }

const off = db.onHistoryIndexProgress((s) => bar.update(s.entriesDone / s.entriesTotal, s.etaMs));
const controller = new AbortController();
await db.updateHistoryIndex({ signal: controller.signal, onProgress: (s) => console.log(s.state, s.etaMs) });
```

- `entriesTotal` comes from the one metadata scan at the start of a run, so
  the percentage is real from the first report; `etaMs` is derived from the
  rate of the run so far. The first batch reports at once, then about twice
  a second.
- `abort()` stops the run after the current batch (`state: "paused"`). The
  next update continues where it stopped: documents already written are
  kept unless they changed in the meantime.
- `coveredUntil` is the time of the last completed update; `coveredFrom` the
  retention limit (`null`: the whole history). The index answers exactly in
  between.
- `onHistoryIndexProgress` sees every run, also the background ones.

## How it is built

1. **One metadata scan** over the store (`scanEntriesSince`, no payloads),
   grouped by document. Later updates scan from the stored cursor and
   re-read the complete metadata of the touched documents only.
2. **Per document, the entries in time order** (author clock: `createdAt`;
   trusted clock: `receivedAt`, legacy `createdAt`; entries not yet
   witnessed are left out under the trusted clock and indexed once their
   receipt arrives). Entries at the same instant always form one point in
   time; with coalescing, a run of one author's entries too.
3. **Batches of about 2000 entries** are fetched with one `getEntries` call
   and handed to the tenant's `MaterializationPool` as tasks of type
   `history`. Two batches are in flight, so the main thread prepares the
   next while the workers run.
4. **Trust is decided in the main thread** (is the author a member, the
   metadata-signature floor, which key versions), exactly like for the
   summary's bulk materialization. **The worker computes**: content hash,
   Ed25519 signature, AES-GCM and Automerge. There is no "already verified"
   flag: an entry whose hash or signature fails is not applied. Node
   workers use `node:crypto` synchronously, one core each, instead of
   queueing all crypto on the shared WebCrypto thread pool.
5. The worker applies the entries **one at a time to one running Automerge
   document** (no clones) and reports the tracked field values after each
   point in time. Deletion is derived from metadata in the main thread, the
   same way the database derives it, so a document deleted or undeleted
   concurrently ends up in the same state as in a time-travel instance.
6. **Late entries** (an offline device delivering entries older than what is
   indexed) simply make their document part of the next update; its
   versions are recomputed. Witness receipts re-deliver entries the same
   way.

Without a materialization pool the same tasks run inline in the main
thread (slower, same result).

## Access control

In a tenant with [access control](accesscontrol.md) a document consists of
the entries the rules accept; a violating entry, and everything that builds
on it, is quarantined. The history index follows that: **only accepted
entries are indexed**. Quarantined ones appear nowhere, not as a version or
span, not in trends or `agentRuns`, not in `asOf` and `compareAt`, and a
quarantined deletion does not delete.

**Which point in time.** For a point in time t the index shows the documents
that `openDB(id, { timeTravelDate: t, timeBasis })` shows on the same device
with the same directory. The verdicts come from the code that builds
documents (`DocumentVerdictFold`), so there is one implementation of the
rules. As in a time-travel instance, every entry is judged with the
policies, rules, group members and grants of its own trusted time, and an entry without a
receipt with those of now. On the trusted clock one pass over a document
gives its whole history. On the author clock an entry can appear between
others that were judged already (written early, accepted late); the
verdicts are then reached again for the entries visible from there on.

One difference is known: a time-travel instance derives its *lists*
(`query()`, `aggregate()`) from the metadata of all entries, so a document
whose deletion is quarantined can be missing there although `getDocument()`
returns it. The index goes by the document.

**Where the work is done.** Whether content (Tier 2, `withfields`) rules
apply decides the cost:

- No content rule applied to the entries of a document: they are judged by
  their metadata in the main thread; signature, decryption and Automerge
  stay in the workers. When the outcome depends on more than the metadata
  (an entry is denied, a worker rejects one), the document is judged again
  as below.
- Otherwise the main thread verifies, decrypts and applies the entries one
  by one, as it does when it loads the document.

**When the rules change.** The index notes the state of the directory it was
built with. An update compares it (one cheap check while nothing changed)
and judges again only the documents whose verdicts can differ:

| Change | Judged again |
|---|---|
| Policy, rule for this database, group members, grant, trusted witness, admin key | documents with an entry at or after the time the change counts from: usually none, for a change that arrives late those written since |
| Names, device certificates, guest access of a signer | documents this signer wrote to |
| A receipt for an entry | its document (the entry is delivered again) |
| Access control switched on or off, `requireMetadataSignatureSince` | all documents |

Rules for other databases and unrelated directory documents cause nothing.
A change that counts from a time further back than the 16 latest revisions
may re-judge somewhat more than necessary, never less.

**No verdict, no version.** When the directory cannot answer, an entry is
left out for now and its document judged again at the next update.
`status.undecidedDocs` counts these documents; while there are any, queries
report `coverage: "partial"`, and `asOf` and `compareAt` use time-travel
instances. When the state of the directory cannot be read at all, the update
fails (`state: "error"`) and the index stays as it was.

The `dbsetup` document is subject to the write rules like any other
document: whoever configures the index needs the right to change it.

## Data model

Per document the index keeps **versions**: the tracked values valid from
one point in time to the next. A version that starts at t is visible to
points in time *after* t, just like a time-travel cutoff shows the entries
*before* it. Consecutive versions with the same tracked values are merged,
so a change of an untracked field costs nothing. A deleted document has no
version for the time it is deleted.

From the versions the index derives **field spans**: per field and value
the time it was valid, with the author who set it.

In SQLite (`SqliteHistoryTable`, attached to the cache store with
`withHistoryTable`, like the summary table) the layout is the compact
variant of the prototype:

| Table | Rows |
|---|---|
| `hist_key` | one per database (its number, fields, cursor and status) |
| `hist_doc` | document ids (and decryption key ids) as numbers |
| `hist_dict` | JSON values and author keys as numbers |
| `hist_field` | one per field and value span: `(f, valid_from, d)` primary key, `WITHOUT ROWID`; numbers in `num`, other values as dictionary numbers; the span it directly follows as `pv`/`pnum` (value) and `pdur` (its length, `NULL` for a first value), so transitions and change counts need no self-join |
| `hist_ver_<n>` | one per version, a number/value column pair per field, for trends in one pass |

Values are stored as the summary stores them (timestamps as ISO strings,
`MindooValue` JSON as is). Automerge never leaves the engine. The rows are
plaintext, so the tables belong in the device's encrypted SQLite database
(SQLCipher), like the summary rows. Hosts without SQLite get a
`MemoryHistoryTable`, which is rebuilt in every session.

## Queries

All queries are declarative (no SQL leaves the engine), bring the index up
to date first, and report `coverage`: `full`, `partial` (the range reaches
outside `coveredFrom`…`coveredUntil`) or `building` (the first build is not
done). Filters use the expression language (`v.*` or formula text) and may
only reference tracked fields. Without the history index enabled they throw.

**Time semantics.** A value set at t is valid for points in time *after* t,
up to and including the time it was replaced: the state at t is the version
with `validFrom < t <= validTo`. That is exactly what a time-travel cutoff t
shows (entries before t).

### Field history: `db.queryHistory()`

```typescript
const rows = await db.queryHistory({
  time: { between: [Date.parse("2026-01-01"), Date.now()] },
  fields: ["stage", "amount"],
  filter: v.eq(v.field("type"), "deal"),   // on the state where each span starts
  direction: "ascending",                   // by validFrom
  limit: 500,
});
// rows.rows: [{ docId, field, value, validFrom, validTo, author }], rows.total
```

`time` follows `FOR SYSTEM_TIME` of SQL:2011: `{ asOf }`, `{ fromTo: [a, b] }`
(`validFrom < b AND validTo > a`), `{ between: [a, b] }` (`validFrom <= b AND
validTo > a`), `{ containedIn: [a, b] }` (`validFrom >= a AND validTo <= b`)
and `{ all: true }`. `docId` returns one document's history.

### Trends: `db.trend()`

```typescript
const series = await db.trend({
  range: [Date.parse("2026-01-01"), Date.now()],
  bucket: "week",                 // day | week (ISO, Monday) | month | quarter | year | width in ms
  utcOffsetMinutes: 60,           // calendar of the buckets, default 0 (UTC)
  filter: v.eq(v.field("type"), "deal"),
  groupBy: "stage",
  totals: { amount: { op: "sum", field: "amount" }, n: { op: "count", field: "amount" } },
});
// series.points: [{ start, end, label: "2026-W01", key: "open", count: 41, totals: { amount: 812000, n: 41 } }, …]
```

Each point is the state at the **end** of its bucket (the last bucket ends at
`range[1]`), grouped like `db.aggregate()` (a list value is one group; use
scalar fields for grouping). Totals: `sum`, `avg`, `min`, `max`, `count`.

On SQLite, without a filter and with `sum`/`avg`/`count`, the trend is one
SQL statement over the version table: +1 (and the numbers) at the bucket
where a version starts, −1 where it ends, then a running sum per group
(window function), so it reads every version once instead of once per
bucket. Calendar buckets use a lookup table of bucket starts. Everything
else runs in JavaScript over the versions, with the same result.

### Durations: `db.durations()`

```typescript
const dwell = await db.durations({
  field: "status",
  range: [jan1, now],
  filter: v.eq(v.field("type"), "ticket"),
  stats: ["median", "p90", "docs"],   // optional extras
});
// dwell.values: [{ value: "waiting", count, totalMs, avgMs, minMs, maxMs, medianMs, p90Ms, docs }, …]
```

Spans are clipped to the range; a value that is still valid counts up to
`range[1]`. Count, total, average, minimum and maximum are always computed
(one SQL `GROUP BY`). Median, p90 and the number of distinct documents need
every span length, so they come only when `stats` asks for them.

### Transitions: `db.transitions()`

```typescript
const flows = await db.transitions({ field: "stage", range: [jan1, now] });
// flows.transitions: [{ from: "lead", to: "open", count: 88, avgAfterMs }, { from: null, to: "lead", … }, …]
```

A transition is a span that directly follows another span of the same
field; `from: null` means the field got its first value (document created,
field set, or document undeleted). `avgAfterMs` is how long the `from` value
had lasted: the basis for funnels and Sankey diagrams.

### Change activity: `db.changeStats()`

```typescript
const busy = await db.changeStats({ fields: ["price"], range: [jan1, now], groupBy: "docId", limit: 10 });
// busy.stats: [{ key, changes, sets }]   // groupBy: "_author" | "docId" | "field" | "_agent" | "_app" | "_tool" | "_runId"
```

`"_agent"` counts per `"agent"` / `"user"`; `"_app"`, `"_tool"` and `"_runId"`
per label of the [change attribution](change-attribution.md) (`""` for
changes without that label, the user's own included). See also
[Agent activity](#agent-activity).

### Agent activity: `db.agentRuns()`

The index keeps the [change attribution](change-attribution.md) of AI-agent
changes: on every version and field span (who set this value, through which
app and tool, in which run), and in a separate **run index** that records
every agent change on every document, whatever field it touched, tracked or
not:

```typescript
const page = await db.agentRuns({
  range: [Date.parse("2026-12-14"), Date.now()],  // runs overlapping the range (optional)
  app: "crm",                                      // optional: via, app, docId, idPrefix
  limit: 100,                                      // newest first; nextCursor for the next page
});
// page.runs: [{ run, runId, from, to, author, via, app, model, tools, entries, confirmed,
//               docs: [{ docId, from, to, fields, tools, entries }] }]

const agentValues = await db.queryHistory({ time: { all: true }, agent: true });   // values agents set
// rows[i].agent: { via, app, tool, model, runId, confirmed }
```

- A run is every change with the same `runId`, on any document. Agent
  changes without a `runId` appear as a run of their own (`run: "~<entry id>"`,
  `runId: null`).
- `fields` are the top-level fields the run changed on that document, from an
  Automerge diff of each agent change (internal `_` fields left out).
- The attribution is read in the materialization workers from the decrypted
  changes while the index is built: no extra decryption, and it never
  appears in plaintext metadata. The run index lives in the same local
  (SQLCipher) tables as the rest of the index.
- A version's `agent` is the attribution of the last agent change among the
  changes that started it.
- The attribution is the writing runtime's statement, not a proof (see the
  trust model in change-attribution.md).

### `asOf` and `compareAt` from the index

`db.aggregate({ asOf })` and `db.compareAt({ fields })` are answered from
the history index, without opening time-travel instances, when
`historySetup` is enabled with the same `timeBasis` as the request (a
request without `timeBasis` takes the index's), every grouped, totalled,
compared and filtered field is tracked, and the point in time lies inside
the covered period (after an update). Otherwise they use time-travel
instances as before. Rows from the index carry the start of their version
as `lastModified`.

**Merged changes stay exact.** A version made of merged changes (an agent
run, `coalesceSeconds`) remembers where the merge began (`runFrom`). For a
point in time inside such a run the index does not hold the state, so the
few documents whose run spans the point are replayed for it, in the
materialization workers, exactly like the index is built; all other
documents come from the index. The answer therefore equals the
time-travel instance, with or without merging (tested at points inside
runs). In the 50,000-deal benchmark with agent runs, see
[Sizes and speed](#sizes-and-speed).

**`roundTo`.** `asOf` and `compareAt` take `roundTo: "minute" | "hour" |
"day"` and round the points in time down (UTC). Relative points ("7 days
ago") then repeat exactly, so a request that falls back to a time-travel
instance reuses it instead of opening a new one per millisecond.

### SQL and JavaScript paths

Every query runs in JavaScript over the stored versions (the only path of the
memory table). On SQLite, SQL does the trend aggregation and selects the
spans for durations, transitions and change statistics; `{ useSql: false }`
forces the JavaScript path. Tests compare both paths and compare trends with
time-travel instances at every bucket end.

## Sizes and speed

Measured with the opt-in benchmark (`BENCH_HISTORY=1 npm test --
HistoryIndexBench`), the scenario of the prototype: CRM deals over one
simulated year with stage, amount, owner, probability and region tracked,
an untracked title, 2.5 % of the lost deals deleted. MacBook (Apple
silicon), Node 24, 4 materialization workers:

| | 5,000 deals (25,450 entries) | 50,000 deals (253,977 entries) |
|---|---|---|
| Build | 1.5 s, 0.059 ms per entry | **15.8 s, 0.062 ms per entry** |
| Field spans incl. dictionaries and indexes | 49 B per row (57,648 rows)¹ | **55 B per row** (575,808 rows) |
| Version table | 39 B per version | 39 B per version (236,378 versions) |
| Whole index | 3.7 MB¹ | 41.0 MB |
| For comparison: time-travel instance open + `aggregate()` | 0.2 / 0.6 / 1.0 s | 1.6 / 5.9 / 9.8 s per point in time |

¹ Measured before the predecessor columns were added (see below).

The prototype of the concept reached 0.08 ms per entry and 48 B per field
row (30 MB without a version table). The 6 bytes per row more than the
prototype are the predecessor columns (see below); without them it was 49 B.

Query times on the 50,000-deal index (median of five runs, the index brought
up to date before each query as always):

| Query | Time | Prototype |
|---|---|---|
| `aggregate({ groupBy: ["stage"], asOf })` from the index | **17 ms** | 46 ms |
| `trend` 51 weeks × stage, count + sum (SQL) | **164 ms** | 168 ms |
| same in JavaScript (`useSql: false`, the memory-table path) | 1,558 ms | 550 ms |
| `trend` 12 months × stage (SQL, calendar buckets) | 195 ms | |
| `durations` per stage (count, total, average, extremes) | **87 ms** | 36 ms (average only) |
| `durations` with median and p90 | 230 ms | |
| `durations` with median, p90 and distinct documents | 268 ms | |
| `transitions` stage → stage | **97 ms** | 70 ms |
| `changeStats` per author | **93 ms** | |
| one document's full field history | 0.2 ms | < 0.1 ms |

For comparison: one time-travel instance (open + `aggregate()`) takes 1.6 to
9.8 s per point in time, a weekly series over a year therefore minutes.

**With agent runs** (`BENCH_AGENT_RUNS=1`: 30 % of the stage steps are
agent runs of two tool calls 3–8 s apart, 43,167 runs, 297,144 entries):

| | `coalesceAgentRuns: false` | `coalesceAgentRuns: true` |
|---|---|---|
| Versions | 279,545 | 236,378 |
| Build | 16.6 s | 20.6 s |
| `aggregate({ asOf })`, 12 points spread over the year | 18 ms | 20 ms (no document replayed) |
| `aggregate({ asOf })`, 12 points inside agent runs | 18 ms | 130 ms (26 documents replayed, 0.05 %)¹ |
| `compareAt`, 6 pairs, stage + amount | 318 ms | 377 ms |
| `compareAt` ending inside an agent run | | 277 ms |

¹ The benchmark's generator (the prototype's) starts many deals at the same
millisecond, so several runs overlap at one point in time; with real data
a point inside a run usually replays one document.

**Agent activity** on the same data (29 % of all changes are agent
changes, 43,167 runs):

| | |
|---|---|
| Build with attribution and run index | 20.3 s (0.068 ms per entry; 16.6 s before, the agent changes are diffed for their fields) |
| Whole index | 52.5 MB (43.0 MB before): 61 B per field row (two dictionary numbers per row, empty for user changes), run index 5.6 MB (129 B per run and document) |
| `agentRuns`, first page of 100 | 8 ms (last 30 days: 3 ms) |
| `agentRuns`, all 43,167 runs in pages of 1000 | 618 ms |
| `changeStats` per tool | 259 ms |
| `queryHistory({ agent: true, limit: 500 })` | 624 ms (SQL; 1.9 s in JavaScript) |

How the SQL paths stay fast:

- `aggregate({ asOf })` is one `GROUP BY` over the versions valid at t
  (falls back to decoding the rows when a key is a list, which aggregate
  groups per element).
- A trend groups the versions by (first bucket, bucket after the last,
  group) in one pass and spreads the few resulting groups over their
  buckets in JavaScript, instead of one `+1`/`−1` row per version and a
  window function.
- Every field row carries its predecessor (`pv`, `pnum`, `pdur`), so
  transitions and change counts are a single `GROUP BY` without a
  self-join. That costs about 6 bytes per field row (55 instead of 49).
- Percentiles need every span length: SQL selects the clipped spans,
  JavaScript sorts them per value.

**With access control** (`BENCH_ACCESS`, 2,000 deals, 10,199 entries, all
with a witness receipt, trusted clock, 20 rules by group):

| | Build |
|---|---|
| Access control off | 0.9 s (0.08 ms per entry) |
| Rules by user and group | 2.9 s (0.28 ms per entry) |
| One content rule on `doc_change` as well | 6.7 s (0.66 ms per entry) |

The difference is main-thread work (receipts, rules; with a content rule
decryption and Automerge too). Queries on the finished index cost the same,
plus the cheap check whether the directory changed.

## Privacy

The index makes past values easy to find, which so far needed opening a
document's history one by one. It therefore follows the rules of the other
derived indexes, and a few more:

- **Opt-in** per database and per field list.
- **Only what this device can decrypt.** Two users with different keys get
  different histories; that is correct and should be visible in a UI.
- **Purge and key revocation** remove a document's rows at once (the same
  hook as for the summary and the full-text index). A document that becomes
  readable again is rebuilt by the next update; a purged one has no entries
  left to rebuild from.
- **Only what the access rules accept** (see [Access control](#access-control)).
- **Retention** (`retentionDays`) bounds the index, never the store. It also
  drops run-index entries that ended before the limit.
- **Agent activity** (`agentRuns`, the attribution per value) is built from
  the same decrypted changes and stored only in the local index; purge and
  key revocation remove a document's run-index entries together with its
  other rows.
- Text history (search through time) is a separate, later stage and not
  part of this index.

## Related

- [Access control](accesscontrol.md): rules, trusted time, quarantine.
- [Time travel](timetravel.md): time-travel instances, `asOf`, `timeBasis`,
  `compareAt`.
- [Ad-hoc queries](adhoc-queries.md): the summary the field list defaults to.
- [Caching](cachesupport.md): where the SQLite tables live.
