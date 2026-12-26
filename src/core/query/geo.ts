import type { SqliteValue } from "../appendonlystores/sqlite/SqliteDriver";
import { summaryIndexColumn } from "../cache/SummaryTable";
import type { CollationName } from "../collation/collationKey";
import { getSummaryFieldValue } from "../indexing/summary/extractSummaryFields";
import { summarySortKey } from "../indexing/summary/summarySortKey";
import type { CompiledSqlCondition } from "../indexing/summary/summarySql";
import { MindooQueryError, type MindooGeoBox, type MindooGeoPoint, type MindooQueryGeoClause } from "./types";

/** Mean radius of the earth in meters. */
const EARTH_RADIUS = 6371008.8;
const RADIANS = Math.PI / 180;

/** Meters between two points on a sphere (haversine; within 0.6 % of the real distance). */
export function distanceBetween(a: MindooGeoPoint, b: MindooGeoPoint): number {
  const lat = Math.sin(((b.lat - a.lat) * RADIANS) / 2);
  const lng = Math.sin(((b.lng - a.lng) * RADIANS) / 2);
  const h = lat * lat + Math.cos(a.lat * RADIANS) * Math.cos(b.lat * RADIANS) * lng * lng;
  return 2 * EARTH_RADIUS * Math.asin(Math.min(1, Math.sqrt(h)));
}

const isLatitude = (value: unknown): value is number => typeof value === "number" && value >= -90 && value <= 90;
const isLongitude = (value: unknown): value is number => typeof value === "number" && value >= -180 && value <= 180;
/** In a query also beyond 180, as a map gives them after it was turned. */
const isDegrees = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** Degrees eastward from one longitude to another, 0 up to 360. */
function eastward(from: number, to: number): number {
  const degrees = (to - from) % 360;
  return degrees < 0 ? degrees + 360 : degrees;
}

function boxContains(box: MindooGeoBox, point: MindooGeoPoint): boolean {
  if (point.lat < box.south || point.lat > box.north) return false;
  return box.east - box.west >= 360 || eastward(box.west, point.lng) <= eastward(box.west, box.east);
}

/** The smallest box around a circle; the whole width when it holds a pole. */
function boxAround(center: MindooGeoPoint, radius: number): MindooGeoBox {
  // A little larger, so that rounding leaves no point out.
  const angle = (radius / EARTH_RADIUS) * (1 + 1e-9) + 1e-9;
  const south = center.lat - angle / RADIANS;
  const north = center.lat + angle / RADIANS;
  if (south <= -90 || north >= 90) return { south: Math.max(-90, south), north: Math.min(90, north), west: -180, east: 180 };
  const width = Math.asin(Math.min(1, Math.sin(angle) / Math.cos(center.lat * RADIANS))) / RADIANS;
  return { south, north, west: center.lng - width, east: center.lng + width };
}

/** A `geo` clause that was checked and can be evaluated. */
export interface GeoCondition {
  /** The document fields with the coordinates. */
  fields: { lat: string; lng: string };
  /**
   * `null` when the document is not at a place the clause allows, otherwise
   * its distance to the center (`undefined` without one). Takes the data of
   * a document or the fields of a summary entry.
   */
  test(doc: Record<string, unknown>): { distance?: number } | null;
  /** Narrows rows by index columns, never more strictly than {@link test}; `null` when nothing helps. */
  sql(isSortField: (field: string) => boolean, collation: CollationName): CompiledSqlCondition | null;
}

/** Checks a `geo` clause. */
export function prepareGeo(clause: MindooQueryGeoClause | undefined): GeoCondition | null {
  if (!clause) return null;
  const { around, within } = clause;
  const fields = { lat: clause.fields?.lat ?? "lat", lng: clause.fields?.lng ?? "lng" };
  if (typeof fields.lat !== "string" || typeof fields.lng !== "string") {
    throw new MindooQueryError("The fields of a geo clause are the names of the fields with latitude and longitude.");
  }
  if (!around && !within) {
    throw new MindooQueryError("A geo clause needs a point (around) or a box (within).");
  }
  if (around && !(isLatitude(around.lat) && isDegrees(around.lng))) {
    throw new MindooQueryError("The point of a geo clause needs lat (-90 to 90) and lng in degrees.");
  }
  const radius = around?.radius;
  if (radius !== undefined && !(typeof radius === "number" && radius >= 0)) {
    throw new MindooQueryError("The radius of a geo clause is a number of meters, 0 or more.");
  }
  if (
    within &&
    !(isLatitude(within.south) && isLatitude(within.north) && isDegrees(within.west) && isDegrees(within.east) && within.south <= within.north)
  ) {
    throw new MindooQueryError("The box of a geo clause needs south, west, north and east in degrees, with south not above north.");
  }

  return {
    fields,
    test(doc) {
      const point = { lat: getSummaryFieldValue(doc, fields.lat), lng: getSummaryFieldValue(doc, fields.lng) };
      if (!isLatitude(point.lat) || !isLongitude(point.lng)) return null;
      const place = point as MindooGeoPoint;
      if (within && !boxContains(within, place)) return null;
      if (!around) return {};
      const distance = distanceBetween(around, place);
      return radius !== undefined && distance > radius ? null : { distance };
    },
    sql(isSortField, collation) {
      const boxes = [...(within ? [within] : []), ...(around && radius !== undefined ? [boxAround(around, radius)] : [])];
      const parts: string[] = [];
      const params: SqliteValue[] = [];
      const pinned: string[] = [];
      const between = (field: string, from: number, to: number) => {
        parts.push(`${summaryIndexColumn(field)} BETWEEN ? AND ?`);
        params.push(summarySortKey(from, collation)!, summarySortKey(to, collation)!);
        pinned.push(field);
      };
      for (const box of boxes) {
        if (isSortField(fields.lat)) between(fields.lat, box.south, box.north);
        // A box across the 180th meridian is two ranges: left to `test`.
        const west = eastward(-180, box.west) - 180;
        const east = west + (box.east - box.west >= 360 ? 360 : eastward(box.west, box.east));
        if (isSortField(fields.lng) && east <= 180) between(fields.lng, west, east);
      }
      return parts.length > 0 ? { sql: parts.join(" AND "), params, exact: false, nullable: true, pinned } : null;
    },
  };
}
