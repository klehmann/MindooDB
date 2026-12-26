import { accessTimelineChangedFrom, buildAccessTimeline, type AccessRevision } from "../core/accesscontrol/accessTimeline";

const revisions = (count: number): AccessRevision[] => Array.from({ length: count }, (_, i) => ({ t: (i + 1) * 10, key: `r${i + 1}` }));

describe("access timeline", () => {
  it("sees no change in the same revisions, in any order of different times", () => {
    const list = revisions(100);
    expect(accessTimelineChangedFrom(buildAccessTimeline(list), [...list].reverse())).toBeNull();
    expect(accessTimelineChangedFrom([], [])).toBeNull();
  });

  it("names the time of a new revision", () => {
    const list = revisions(100);
    const stored = buildAccessTimeline(list);
    expect(accessTimelineChangedFrom(stored, [...list, { t: 5000, key: "new" }])).toBe(5000);
    expect(accessTimelineChangedFrom([], list)).toBe(10);
  });

  it("names the exact time of a recent late, changed or removed revision", () => {
    const list = revisions(100);
    const stored = buildAccessTimeline(list);
    expect(accessTimelineChangedFrom(stored, [...list, { t: 985, key: "late" }])).toBe(985);
    expect(accessTimelineChangedFrom(stored, list.map((r) => (r.t === 960 ? { ...r, key: "x" } : r)))).toBe(960);
    expect(accessTimelineChangedFrom(stored, list.filter((r) => r.t !== 970))).toBe(970);
    expect(accessTimelineChangedFrom(stored, list.slice(0, 95))).toBe(960);
  });

  it("never names a later time than the change, and stays small", () => {
    const list = revisions(5000);
    const stored = buildAccessTimeline(list);
    expect(stored.length).toBeLessThan(40);
    for (let i = 0; i < list.length; i += 97) {
      const from = accessTimelineChangedFrom(stored, [...list, { t: list[i].t + 5, key: "late" }])!;
      expect(from).not.toBeNull();
      expect(from).toBeLessThanOrEqual(list[i].t + 5);
    }
    expect(accessTimelineChangedFrom(stored, [])).toBe(-Infinity);
  });

  it("tells revisions of the same time apart", () => {
    const stored = buildAccessTimeline([{ t: 10, key: "a" }, { t: 20, key: "b" }]);
    expect(accessTimelineChangedFrom(stored, [{ t: 10, key: "a" }, { t: 20, key: "b" }, { t: 20, key: "c" }])).toBe(20);
  });
});
