# L2 cache flush benchmark

What it costs to persist a large document in the L2 cache after a small change,
and to read it back.

- `automerge-flush.mjs`: plain Automerge 3.5. Per small change: full
  `Automerge.save()` + AES-GCM versus `Automerge.saveSince(lastFlushedHeads)` +
  AES-GCM, then loading one full binary versus base + all deltas in one
  `Automerge.load()`.

  ```bash
  node bench/cache-flush/automerge-flush.mjs --edits 20
  ```

- `src/__tests__/DocCacheFlushBench.test.ts`: MindooDB end to end. A tenant with
  an in-memory cache store (encrypted by `EncryptedLocalCacheStore` as in
  production), one large document, 30 small changes with a `CacheManager.flush()`
  after each. It measures the time of each flush and the bytes written to the
  store (document records and metadata checkpoint), then reopens the database and
  reads the document from L2.

  ```bash
  MINDOODB_BENCH=1 npx jest DocCacheFlushBench --runInBand
  ```

Scenarios: `mail-thread` (messages with 5,000-character atomic bodies; an edit
flags one message), `grid` (rows of five cells; an edit sets one cell),
`collab-text` (collaborative text, one Automerge op per character; an edit types
a word). The text is random words that compress roughly like prose.

## Results (Node 22, Apple Silicon, 2026-11-30)

End to end, per flush after one small change (median of 30):

| Document | Before: time | Before: written | After: time | After: written* | Read from L2 before → after |
|---|---|---|---|---|---|
| mail thread 1 MB | 70.9 ms | 1.01 MB | 0.3 ms | 7.5 kB | 33 → 33 ms |
| mail thread 5 MB | 374.6 ms | 5.02 MB | 0.3 ms | 14.0 kB | 148 → 129 ms |
| mail thread 10 MB | 666.8 ms | 10.04 MB | 0.4 ms | 22.2 kB | 274 → 270 ms |
| grid 1 MB | 63.6 ms | 1.02 MB | 0.3 ms | 8.0 kB | 253 → 209 ms |
| grid 5 MB | 331.8 ms | 5.09 MB | 0.3 ms | 16.7 kB | 1185 → 1115 ms |
| grid 10 MB | 657.3 ms | 10.20 MB | 0.4 ms | 27.7 kB | 2337 → 2263 ms |

\* Most of it is the metadata checkpoint, which every flush writes; the
document delta itself is 110-120 bytes.

Plain Automerge, 20 small changes:

| Document | `save()` + encrypt | `saveSince()` + encrypt | delta | load full | load base + 20 deltas |
|---|---|---|---|---|---|
| mail thread 10 MB | 664 ms | 1.1 ms | 112 B | 246 ms | 228 ms |
| grid 10 MB | 612 ms | 1.9 ms | 116 B | 1937 ms | 2877 ms |
| collab text 1.7 MB | 109 ms | 0.2 ms | 120 B | 1877 ms | 2878 ms |
| collab text 3.3 MB | 216 ms | 0.3 ms | 120 B | 3508 ms | 5844 ms |

Loading base + deltas costs more than one full binary on large grids and
collaborative texts. That is why a chain read from L2 with deltas is rewritten
in full on the next flush: it is read slowly at most once.
`Automerge.loadIncremental()` per delta is much slower still (about 1 s per call
on a 1.7 MB collaborative text), so all deltas go into one `Automerge.load()`.
