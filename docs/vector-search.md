# Vector Search

A model turns a text or a picture into a list of numbers (an *embedding*),
and similar content into similar numbers. MindooDB finds the documents whose
numbers are nearest to a given list: "what else is about this", search by
meaning instead of by word, similar pictures, the right passages for an
assistant.

The app brings the model. MindooDB stores the vectors as ordinary document
fields, so they are encrypted, signed and synced like everything else, and
searches them on the device. It works offline, and no server sees content or
vectors.

## Quick start

```typescript
import { encodeVector } from "mindoodb";

// Once per database: which fields hold vectors (synced to all devices).
await db.setFulltextSetup({ enabled: true, vectors: ["meaning"] });

const vector = await model.embed(text); // number[] or Float32Array
await db.changeDoc(doc, (d) => {
  d.getData().text = text;
  d.getData().meaning = encodeVector(vector);
});

const { rows } = await db.query({
  near: { field: "meaning", vector: await model.embed("holidays by the sea"), limit: 10 },
  filter: v.eq(v.field("type"), "article"),
});
// rows[0].nearness: 1 for the same direction, 0 for nothing in common
```

`setFulltextSetup()` replaces the whole setup: when the database already has
one, change what `getFulltextSetup()` returns. `enabled` is about words.
Without it, only the vectors are indexed.

## What counts as a vector

- **Bytes**, written with `encodeVector()`: 32-bit floating point numbers,
  lowest byte first. `decodeVector()` reads them back. This is the form to use.
- **A list of numbers** works too, but costs an operation per number in the
  document's history, and short lists are copied into the summary buffer.

1 to 8192 numbers. The length of the vector does not matter, only its direction
(cosine similarity). Anything else in the field, and a vector of zeros, is
ignored. The index rounds each number, which does not matter among hundreds of
them. It is not made for a handful of exact numbers such as coordinates: use
[Geo Search](geo-search.md) for those. A field may be nested (`"meta.meaning"`); a document has one vector
per field, and a setup can name several fields.

## The `near` clause

| | |
|---|---|
| `field` | One of the `vectors` in the setup. Otherwise the query fails with code `fulltext-not-enabled`. |
| `vector` | What to look for, from the same model. Vectors of another size are not found. |
| `limit` | How many documents are found at most (default 100). |

- **Everything else in the query is answered first**: `filter`, `text`,
  `idPrefix` and `related` decide which documents are allowed, and the nearest
  are looked for among those only. So `limit: 10` with a filter gives ten
  documents that pass the filter, not what is left of the ten nearest.
- There is always a nearest document, even when nothing fits. Where that
  matters, leave out rows below a `nearness` that suits your model.
- Without `sortBy` the nearest come first; `{ special: "nearness", direction:
  "descending" }` combines with other sort keys.
- The query's own `limit`, `offset` and `after` page through the documents that
  were found; `total` counts them.
- It works in `db.queryLive()`, in drafts and in `queryAcross()`, which finds
  the nearest of all databases together. It cannot be combined with
  `allowFullScan`, and `queryView()` and `aggregate()` do not have it.

Words and meaning together: `text` demands that the words occur. To let either
of them find a document, run two queries and merge the ranks:

```typescript
const [words, meaning] = await Promise.all([
  db.query({ text: { query }, limit: 50 }),
  db.query({ near: { field: "meaning", vector, limit: 50 } }),
]);
const score = new Map<string, number>();
for (const { rows } of [words, meaning]) {
  rows.forEach((row, rank) => score.set(row.docId, (score.get(row.docId) ?? 0) + 1 / (60 + rank)));
}
```

## How it works, and what it costs

Vectors are part of the [full-text index](fulltext-search.md): the same
changefeed, the same stored index, the same rebuild when the setup changes,
and removed at once when a document is purged. A document whose key is missing
on a device is not found there.

Each vector is indexed twice. One bit per number stays in memory and is
compared for every search; the best thousand (and one percent of all) are then
compared again with 8 bits per number. There is no graph to maintain, so
changes are cheap, a filter costs nothing in accuracy, and nothing has to be
trained or tuned.

Measured with 60,000 English sentences and 512 numbers each (Node on a Mac):

| | |
|---|---|
| A search, index in SQLite | 27 ms (the first one 265 ms) |
| A search, index in memory | 8 ms |
| Of the ten really nearest sentences | 98.5 % found; nearly all others differed by less than 0.002 in nearness |
| Memory, index in SQLite | 64 bytes per document and its id, from the first vector search on |
| Index in SQLite | about 0.8 KB per document |

Without SQLite the index is in memory as a whole, about 0.6 KB per document;
`maxMemoryDocuments` limits it as for words.

A vector in a document costs its bytes: 2 KB for 512 numbers. Changing it adds
as much to the history again.

See [Best Practices, 4.8](best-practices.md#48-find-by-meaning-with-vectors) for
models, long texts and what to write when.
