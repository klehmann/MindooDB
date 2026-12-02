/**
 * Helpers for arrays that may hold hundreds of thousands of elements.
 *
 * `Math.max(...values)` and `target.push(...values)` pass every element as a
 * function argument. Engines cap the argument count (JavaScriptCore at about
 * 65,536, V8 by stack size), so these idioms throw `RangeError: Maximum call
 * stack size exceeded` on large inputs — e.g. restoring the changefeed index
 * of a database with a million documents. These helpers loop instead.
 *
 * @module largeArrays
 */

/** Largest `select(item)` over `items`; `fallback` when `items` is empty. */
export function maxOf<T>(items: readonly T[], select: (item: T) => number, fallback = -Infinity): number {
  let result = fallback;
  let found = false;
  for (const item of items) {
    const value = select(item);
    if (!found || value > result) {
      result = value;
      found = true;
    }
  }
  return result;
}

/** Smallest `select(item)` over `items`; `fallback` when `items` is empty. */
export function minOf<T>(items: readonly T[], select: (item: T) => number, fallback = Infinity): number {
  let result = fallback;
  let found = false;
  for (const item of items) {
    const value = select(item);
    if (!found || value < result) {
      result = value;
      found = true;
    }
  }
  return result;
}

/** Appends all `items` to `target` without spreading them into one call. */
export function pushAll<T>(target: T[], items: Iterable<T>): T[] {
  for (const item of items) {
    target.push(item);
  }
  return target;
}
