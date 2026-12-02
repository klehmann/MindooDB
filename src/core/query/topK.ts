/**
 * The first `k` elements of `items` in `compare` order, sorted — the same
 * result as `items.slice().sort(compare).slice(0, k)` (including the stable
 * order of ties), without sorting everything.
 *
 * Keeps a max-heap of the best `k` seen so far: O(n log k) time, O(k) extra
 * memory. A query asking for the first 50 of 600,000 summary rows no longer
 * pays for sorting all 600,000.
 *
 * @module topK
 */
export function selectTopK<T>(items: readonly T[], k: number, compare: (a: T, b: T) => number): T[] {
  if (k <= 0 || items.length === 0) {
    return [];
  }
  // Ties are broken by input position, which makes the order total and
  // reproduces what a stable sort keeps for equal elements.
  const cmp = (a: number, b: number): number => compare(items[a], items[b]) || a - b;
  if (k >= items.length) {
    const all = items.map((_, i) => i);
    all.sort(cmp);
    return all.map((i) => items[i]);
  }

  // heap[0] is the worst of the current best k.
  const heap: number[] = [];
  const siftUp = (pos: number): void => {
    while (pos > 0) {
      const parent = (pos - 1) >> 1;
      if (cmp(heap[pos], heap[parent]) <= 0) return;
      [heap[pos], heap[parent]] = [heap[parent], heap[pos]];
      pos = parent;
    }
  };
  const siftDown = (pos: number): void => {
    const size = heap.length;
    for (;;) {
      const left = 2 * pos + 1;
      if (left >= size) return;
      const right = left + 1;
      let largest = right < size && cmp(heap[right], heap[left]) > 0 ? right : left;
      if (cmp(heap[largest], heap[pos]) <= 0) return;
      [heap[pos], heap[largest]] = [heap[largest], heap[pos]];
      pos = largest;
    }
  };

  for (let i = 0; i < items.length; i++) {
    if (heap.length < k) {
      heap.push(i);
      siftUp(heap.length - 1);
    } else if (cmp(i, heap[0]) < 0) {
      heap[0] = i;
      siftDown(0);
    }
  }
  heap.sort(cmp);
  return heap.map((i) => items[i]);
}
