import { BatchSize } from "../core/indexing/BatchSize";

describe("BatchSize", () => {
  let now = 1000;
  beforeEach(() => jest.spyOn(Date, "now").mockImplementation(() => now));
  afterEach(() => jest.restoreAllMocks());

  it("takes the number of documents as given, or the default", () => {
    const batch = new BatchSize();
    batch.start(undefined, 100);
    expect(batch.size).toBe(100);
    batch.start({ applyBatchSize: 7 }, 100);
    now += 5000;
    batch.applied();
    expect(batch.size).toBe(7);
    batch.start({ applyBatchSize: Infinity }, 100);
    expect(batch.size).toBe(Infinity);
  });

  it("follows the time batches take, and keeps that for the next run", () => {
    const batch = new BatchSize();
    /** Writing takes 30 ms, each document 0.1 ms. */
    const run = (batches: number) => {
      batch.start({ applyBatchMs: 50 }, 100);
      const took: number[] = [];
      for (let i = 0; i < batches; i++) {
        const ms = 30 + batch.size * 0.1;
        took.push(ms);
        now += ms;
        batch.applied();
        now += 1000; // The caller's own time does not count.
        batch.next();
      }
      return took;
    };
    const took = run(40);
    expect(Math.max(...took)).toBeLessThan(70);
    expect(took.at(-1)!).toBeGreaterThan(40);
    expect(run(1)[0]).toBeGreaterThan(40);
  });

  it("does not go below what a caller needs, and never below one document", () => {
    const batch = new BatchSize();
    batch.start({ applyBatchMs: 1 }, 100, 20);
    for (let i = 0; i < 10; i++) {
      now += 500;
      batch.applied(20);
      batch.next();
      expect(batch.size).toBeGreaterThanOrEqual(20);
    }
    batch.start({ applyBatchMs: 1 }, 100);
    expect(batch.size).toBe(5);
  });
});
