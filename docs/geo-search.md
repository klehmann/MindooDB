# Geo Search

"Which sites are within five kilometers", "the 20 nearest customers", "all
trees on this part of the map": the `geo` clause of a query finds documents by
where they are. It is answered on the device from the summary buffer, so it
works offline and no server learns where anybody is looking.

## Quick start

A document has its place as two numbers in degrees, as GPS and maps give them:

```typescript
await db.changeDoc(doc, (d) => {
  d.getData().lat = 52.52; // -90 to 90
  d.getData().lng = 13.405; // -180 to 180
});

// Within 5 km, the nearest first
const { rows } = await db.query({
  geo: { around: { lat: 52.5, lng: 13.4, radius: 5000 } },
  filter: v.eq(v.field("type"), "site"),
});
// rows[0].distance: meters

// The 20 nearest, wherever they are
await db.query({ geo: { around: { lat: 52.5, lng: 13.4 } }, limit: 20 });

// What is on the screen
await db.query({ geo: { within: { south: 52.4, west: 13.2, north: 52.6, east: 13.6 } } });
```

## The clause

| | |
|---|---|
| `around` | A point (`lat`, `lng`) and optionally a `radius` in meters. Rows get a `distance`. |
| `within` | A box: `south`, `west`, `north`, `east`. The edges belong to it. |
| `fields` | The fields with the coordinates, default `{ lat: "lat", lng: "lng" }`. |

- `around` and `within` together find what is in both.
- With `around` and without `sortBy` the nearest come first. `{ special:
  "distance" }` combines with other sort keys. Only a `near` clause goes before
  it in the default order.
- It combines with `filter`, `text`, `idPrefix`, `related` and
  [`near`](vector-search.md) (the nearest in meaning of those that are close
  by), pages with `limit`, `offset` and `after`, and works in `db.queryLive()`,
  in drafts, in `queryAcross()` and with `allowFullScan`. `queryView()` and
  `aggregate()` do not have it.
- A document without a valid place is not found: coordinates that are missing,
  text instead of numbers, or out of range.
- A box may cross the 180th meridian. Either way to write it works: `west: 170,
  east: -170` or, as many maps give it after they were turned, `east: 190`.

Distances are those on a sphere, which is at most about 0.6 % off. That is less
than most positions are off for things nearby, but it is no survey. The same
calculation is there as `distanceBetween(a, b)`, for example for a marker that
moves.

## Nested fields

The coordinates have to be in the summary buffer. Top-level numbers are; fields
in an object need an `include`:

```typescript
await db.setSummarySetup({ include: ["place.lat", "place.lng"] });
await db.query({ geo: { fields: { lat: "place.lat", lng: "place.lng" }, around } });
```

`setSummarySetup()` replaces the whole setup: when the database already has one,
change what `getSummarySetup()` returns.

## What it costs

| 20,000 documents (Node on a Mac) | |
|---|---|
| Circle or box, no index | 2.3 ms |
| Circle or box, index on `["lat", "lng"]` | 0.2 ms |
| The 20 nearest, without a radius | 27 ms |

Without an index every entry in memory is looked at, which is quick enough for
most databases. For large ones on devices that keep the summary in SQLite,
declare an index on two top-level fields:

```typescript
await db.setSummarySetup({ indexes: [["lat", "lng"]] });
```

It narrows circles and boxes. "The nearest" without a `radius` has to compare
all documents with a place, so give a radius when a sensible one exists.

## Lines and areas

The clause knows points. For a track or a field, store a point to find it by,
such as its center, or a box around it in four fields. A box on the map touches
it when neither lies beside the other:

```typescript
filter: v.and(
  v.lte(v.field("south"), map.north), v.gte(v.field("north"), map.south),
  v.lte(v.field("west"), map.east), v.gte(v.field("east"), map.west),
)
```

The exact shape is then up to the app, for the few documents that remain.

See [Best Practices, 4.9](best-practices.md#49-find-by-place) for how to store
places.
