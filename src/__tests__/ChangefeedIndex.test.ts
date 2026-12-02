import { ChangefeedIndex } from "../core/indexing/ChangefeedIndex";

interface Entry {
  docId: string;
  changeSeq: number;
  tag?: string;
}

function drain(index: ChangefeedIndex<Entry>, after: Entry | null = null): string[] {
  const reader = index.reader(after);
  const result: string[] = [];
  for (let e = reader.next(); e; e = reader.next()) result.push(`${e.docId}@${e.changeSeq}`);
  return result;
}

describe("ChangefeedIndex", () => {
  it("keeps (changeSeq, docId) order and moves updated entries to the end", () => {
    const index = new ChangefeedIndex<Entry>();
    index.set({ docId: "a", changeSeq: 1 });
    index.set({ docId: "b", changeSeq: 2 });
    index.set({ docId: "c", changeSeq: 3 });
    index.set({ docId: "a", changeSeq: 4 });
    expect(index.size).toBe(3);
    expect(drain(index)).toEqual(["b@2", "c@3", "a@4"]);
    expect(index.get("a")?.changeSeq).toBe(4);
    expect(index.last()?.docId).toBe("a");
    expect(index.toArray().map((e) => e.docId)).toEqual(["b", "c", "a"]);
  });

  it("continues after a cursor position, also one of a superseded entry", () => {
    const index = new ChangefeedIndex<Entry>();
    for (let i = 1; i <= 5; i++) index.set({ docId: `d${i}`, changeSeq: i });
    expect(drain(index, { docId: "d2", changeSeq: 2 })).toEqual(["d3@3", "d4@4", "d5@5"]);
    index.set({ docId: "d3", changeSeq: 6 });
    // The cursor still points at d2@2; d3 moved behind d5.
    expect(drain(index, { docId: "d2", changeSeq: 2 })).toEqual(["d4@4", "d5@5", "d3@6"]);
    // A cursor at the superseded position d3@3 continues after it.
    expect(drain(index, { docId: "d3", changeSeq: 3 })).toEqual(["d4@4", "d5@5", "d3@6"]);
    expect(index.countAfter({ docId: "d2", changeSeq: 2 })).toBe(3);
    expect(index.countAfter(null)).toBe(5);
  });

  it("gives a reader the index as it was when it started", () => {
    const index = new ChangefeedIndex<Entry>();
    for (let i = 1; i <= 4; i++) index.set({ docId: `d${i}`, changeSeq: i, tag: "old" });
    const reader = index.reader(null);
    expect(reader.next()?.docId).toBe("d1");
    // Changed while the reader is open: d3 is still returned in its old
    // place, the new entries are not returned at all.
    index.set({ docId: "d3", changeSeq: 5, tag: "new" });
    index.set({ docId: "d9", changeSeq: 6 });
    const rest: string[] = [];
    for (let e = reader.next(); e; e = reader.next()) rest.push(`${e.docId}:${e.tag ?? ""}`);
    expect(rest).toEqual(["d2:old", "d3:old", "d4:old"]);
    // A new reader sees the current state.
    expect(drain(index)).toEqual(["d1@1", "d2@2", "d4@4", "d3@5", "d9@6"]);
  });

  it("compacts superseded slots and readers survive it", () => {
    const index = new ChangefeedIndex<Entry>();
    const docs = 100;
    let seq = 0;
    for (let i = 0; i < docs; i++) index.set({ docId: `d${i}`, changeSeq: ++seq });
    const reader = index.reader(null);
    const seen: string[] = [];
    for (let i = 0; i < 10; i++) seen.push(reader.next()!.docId);
    // Enough updates of the first ten documents to trigger compactions.
    for (let round = 0; round < 300; round++) {
      for (let i = 0; i < 10; i++) index.set({ docId: `d${i}`, changeSeq: ++seq });
    }
    expect(index.size).toBe(docs);
    for (let e = reader.next(); e; e = reader.next()) seen.push(e.docId);
    // The reader went on after d9 and saw every untouched document once.
    expect(seen).toEqual(Array.from({ length: docs }, (_, i) => `d${i}`));
    const order = index.toArray();
    expect(order.slice(0, 90).map((e) => e.docId)).toEqual(
      Array.from({ length: 90 }, (_, i) => `d${i + 10}`),
    );
    for (let i = 1; i < order.length; i++) {
      expect(order[i].changeSeq).toBeGreaterThan(order[i - 1].changeSeq);
    }
  });

  it("loads unsorted entries and inserts out-of-order entries in place", () => {
    const index = new ChangefeedIndex<Entry>();
    index.load([
      { docId: "c", changeSeq: 3 },
      { docId: "a", changeSeq: 1 },
      { docId: "b", changeSeq: 2 },
    ]);
    expect(drain(index)).toEqual(["a@1", "b@2", "c@3"]);
    index.set({ docId: "x", changeSeq: 2 });
    expect(drain(index)).toEqual(["a@1", "b@2", "x@2", "c@3"]);
    expect(index.get("c")?.changeSeq).toBe(3);
    index.set({ docId: "b", changeSeq: 10 });
    expect(drain(index)).toEqual(["a@1", "x@2", "c@3", "b@10"]);
    expect(index.maxSlotSeq).toBe(10);
  });

  it("forks a reader that walks ahead independently", () => {
    const index = new ChangefeedIndex<Entry>();
    for (let i = 1; i <= 5; i++) index.set({ docId: `d${i}`, changeSeq: i });
    const reader = index.reader(null);
    reader.next();
    const ahead = reader.fork();
    expect(ahead.next()?.docId).toBe("d2");
    expect(ahead.next()?.docId).toBe("d3");
    expect(ahead.consumed - reader.consumed).toBe(2);
    expect(reader.next()?.docId).toBe("d2");
  });

  it("updates a large index in constant time per change", () => {
    const index = new ChangefeedIndex<Entry>();
    const docs = 200_000;
    let seq = 0;
    for (let i = 0; i < docs; i++) index.set({ docId: `d${i}`, changeSeq: ++seq });
    const started = Date.now();
    for (let i = 0; i < 50_000; i++) {
      index.set({ docId: `d${(i * 7919) % docs}`, changeSeq: ++seq });
    }
    // The splice-based array took seconds for this; generous bound for CI.
    expect(Date.now() - started).toBeLessThan(2000);
    expect(index.size).toBe(docs);
  });
});
