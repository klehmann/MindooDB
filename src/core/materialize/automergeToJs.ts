/**
 * Plain-JS view of an Automerge document, as `MindooDoc.getData()` returns it
 * (see BaseMindooDB.convertAutomergeToJS). Standalone, so a materialization
 * worker produces the same values as the main thread.
 */
import { Automerge } from "../automerge-adapter";

const automerge = Automerge as unknown as {
  isCounter?: (candidate: unknown) => boolean;
  Counter?: new (value?: number) => unknown;
  isImmutableString?: (candidate: unknown) => boolean;
  isText?: (candidate: unknown) => boolean;
  isRawString?: (candidate: unknown) => boolean;
};

function isCounter(value: unknown): value is { value: number } {
  if (value === null || typeof value !== "object") return false;
  if (typeof automerge.isCounter === "function") return automerge.isCounter(value);
  return typeof automerge.Counter === "function" && value instanceof automerge.Counter;
}

function isImmutableString(value: unknown): boolean {
  if (value === null || typeof value !== "object") return false;
  return typeof automerge.isImmutableString === "function" && automerge.isImmutableString(value);
}

function readScalar(value: unknown): unknown {
  if (isCounter(value)) return value.value;
  if (isImmutableString(value)) return String(value);
  return value;
}

/** Replaces counters and immutable strings by numbers and strings, in place. */
function normalizeScalars(value: unknown, depth = 0): unknown {
  if (value === null || typeof value !== "object") return value;
  if (isCounter(value) || isImmutableString(value)) return readScalar(value);
  if (value instanceof Uint8Array || value instanceof Date || depth > 100) return value;
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      value[index] = normalizeScalars(value[index], depth + 1);
    }
    return value;
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    record[key] = normalizeScalars(record[key], depth + 1);
  }
  return record;
}

function walk(value: unknown, depth: number): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
  if (value instanceof Uint8Array) return value;
  if (value instanceof Date) return new Date(value.getTime());
  if (isCounter(value) || isImmutableString(value)) return readScalar(value);
  if (depth > 40) return null;
  if (automerge.isText?.(value) || automerge.isRawString?.(value)) return String(value);
  if (Array.isArray(value)) return value.map((item) => walk(item, depth + 1));
  if (typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  if (
    typeof (record as { length?: unknown }).length === "number" &&
    typeof (value as { concat?: unknown }).concat === "function" &&
    record.kind === undefined &&
    typeof (value as { toString?: () => string }).toString === "function"
  ) {
    const asString = String(value);
    if (asString && asString !== "[object Object]") return asString;
  }
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(record)) {
    if (key.startsWith("_")) continue;
    result[key] = walk(record[key], depth + 1);
  }
  return result;
}

/** The document as plain JS values (Text as strings, counters as numbers). */
export function automergeDocToJs(doc: unknown): Record<string, unknown> {
  const meta = (doc as Record<symbol, { handle?: { materialize?: (path: string) => unknown } }>)[
    Symbol.for("_am_meta")
  ];
  if (meta?.handle && typeof meta.handle.materialize === "function") {
    try {
      return normalizeScalars(meta.handle.materialize("/")) as Record<string, unknown>;
    } catch {
      // fall through to the walk
    }
  }
  return walk(doc, 0) as Record<string, unknown>;
}

/** One value of an Automerge document as plain JS (see {@link automergeDocToJs}). */
export function automergeValueToJs(value: unknown): unknown {
  return walk(value, 0);
}
