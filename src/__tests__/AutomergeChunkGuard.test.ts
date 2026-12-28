import { createHash } from "node:crypto";
import { deflateRawSync } from "node:zlib";

import { Automerge } from "../core/automerge-adapter";
import {
  InvalidAutomergeBytesError,
  MAX_CHANGE_ROWS,
  assertAutomergeBytes,
} from "../core/automergeChunkGuard";
import { recordFromCreateChangeBytes } from "../core/builtinDbInvariants";
import { inflateRaw } from "../core/inflate";

type Doc = Record<string, unknown>;

function unsigned(value: number): number[] {
  const out: number[] = [];
  for (let rest = BigInt(value); ; rest >>= 7n) {
    const byte = Number(rest & 127n);
    if (rest < 128n) return [...out, byte];
    out.push(byte | 128);
  }
}
function signed(value: number): number[] {
  const out = unsigned(value);
  if (out[out.length - 1] & 0x40) {
    out[out.length - 1] |= 0x80;
    out.push(0);
  }
  return out;
}
function chunk(type: number, body: Uint8Array, checksummed = body): Uint8Array {
  const hash = createHash("sha256").update(new Uint8Array([1, ...unsigned(checksummed.length)])).update(checksummed).digest();
  return Uint8Array.from([0x85, 0x6f, 0x4a, 0x83, ...hash.subarray(0, 4), type, ...unsigned(body.length), ...body]);
}
/** A valid change that sets the same field `rows` times, in about 60 bytes. */
function repeatedChange(rows: number, deflate = false): Uint8Array {
  const columns: Array<[number, number[]]> = [
    [21, [...signed(rows), 1, 97]], // key "a"
    [52, unsigned(rows)], // insert: false
    [66, [...signed(rows), 1]], // action: set
    [86, [...signed(rows), 0]], // value: null
    [112, [...signed(rows), 0]], // no predecessors
  ];
  const body = Uint8Array.from([
    0, 16, ...Array(16).fill(7), 1, 1, 0, 0, 0,
    columns.length,
    ...columns.flatMap(([spec, data]) => [spec, data.length]),
    ...columns.flatMap(([, data]) => data),
  ]);
  return deflate ? chunk(2, deflateRawSync(body), body) : chunk(1, body);
}

describe("inflateRaw", () => {
  const random = (n: number) => Uint8Array.from({ length: n }, (_, i) => (Math.imul(i + 1, 2654435761) >>> 13) & 255);
  const inputs: Array<[string, Uint8Array]> = [
    ["nothing", new Uint8Array()],
    ["one byte", new Uint8Array([7])],
    ["zeros", new Uint8Array(300_000)],
    ["noise", random(100_000)],
    ["text", new TextEncoder().encode("the quick brown fox jumps over the lazy dog. ".repeat(3_000))],
    ["text and noise", Uint8Array.from([...random(40_000), ...new TextEncoder().encode("abcabcabd".repeat(9_000)), ...random(500)])],
  ];
  it.each(inputs)("reads what zlib wrote: %s", (_name, input) => {
    for (const options of [{ level: 0 }, { level: 1 }, { level: 9 }, { strategy: 4 }, { strategy: 2 }]) {
      expect(Buffer.compare(inflateRaw(deflateRawSync(input, options), input.length), input)).toBe(0);
    }
  });

  it("stops at the limit", () => {
    expect(() => inflateRaw(deflateRawSync(new Uint8Array(100_001)), 100_000)).toThrow(/more than 100000 bytes/);
  });

  it("fails for data that ends early or is damaged", () => {
    const packed = deflateRawSync(new TextEncoder().encode("hello hello hello, how are you ".repeat(50)));
    for (let n = 0; n < packed.length; n++) expect(() => inflateRaw(packed.subarray(0, n), 1e6)).toThrow(/inflate/);
    for (let i = 0; i < packed.length; i++) {
      const damaged = Uint8Array.from(packed);
      damaged[i] ^= 0x55;
      try {
        inflateRaw(damaged, 1e6);
      } catch (error) {
        expect((error as Error).message).toMatch(/^inflate/);
      }
    }
  });
});

describe("automergeChunkGuard", () => {
  it("lets through what Automerge writes", () => {
    let doc = Automerge.init<Doc>();
    const changes: Uint8Array[] = [];
    const step = (change: (d: Doc) => void) => {
      doc = Automerge.change(doc, change);
      changes.push(Automerge.getLastLocalChange(doc)!);
    };
    step((d) => {
      Object.assign(d, { title: "abc", n: -5, f: 1.5, yes: true, none: null, at: new Date(0), bytes: new Uint8Array(300) });
    });
    step((d) => void (d.list = Array.from({ length: 500 }, (_, i) => ({ i, name: `entry ${i}` }))));
    step((d) => void (d.body = "lorem ipsum ".repeat(20_000)));
    step((d) => void Automerge.splice(d, ["body"], 0, 239_000, ""));
    step((d) => void delete d.list);
    const saved = Automerge.save(doc);
    for (const bytes of [...changes, saved]) expect(() => assertAutomergeBytes(bytes)).not.toThrow();
    const joined = new Uint8Array(Buffer.concat(changes));
    expect(() => assertAutomergeBytes(joined)).not.toThrow();
    expect(Automerge.toJS(Automerge.loadIncremental(Automerge.init<Doc>(), joined))).toEqual(Automerge.toJS(doc));
    expect(Automerge.toJS(Automerge.load<Doc>(saved))).toEqual(Automerge.toJS(doc));
    expect(Automerge.toJS(Automerge.applyChanges(Automerge.init<Doc>(), changes)[0])).toEqual(Automerge.toJS(doc));
  });

  it("builds changes that Automerge accepts, so the refusals below are about their size", () => {
    for (const deflate of [false, true]) {
      const [doc] = Automerge.applyChanges(Automerge.init<Doc>(), [repeatedChange(5, deflate)]);
      expect(Automerge.toJS(doc)).toEqual({ a: null });
    }
  });

  it.each([false, true])("refuses a small change with more rows than fit into memory (deflated: %s)", (deflate) => {
    for (const rows of [MAX_CHANGE_ROWS + 1, 2_000_000_000, Number.MAX_SAFE_INTEGER]) {
      const change = repeatedChange(rows, deflate);
      expect(change.length).toBeLessThan(150);
      const doc = Automerge.from<Doc>({ title: "x" });
      expect(() => Automerge.applyChanges(doc, [change])).toThrow(InvalidAutomergeBytesError);
      expect(() => Automerge.loadIncremental(doc, change)).toThrow(InvalidAutomergeBytesError);
      expect(() => Automerge.load(change)).toThrow(InvalidAutomergeBytesError);
      expect(() => Automerge.decodeChange(change)).toThrow(InvalidAutomergeBytesError);
      // The document and the Automerge instance are as before.
      expect(Automerge.toJS(Automerge.change(doc, (d) => void (d.title = "y")))).toEqual({ title: "y" });
    }
  });

  it("allows a record only as many rows as its size explains", () => {
    const text = Automerge.from<Doc>({ username_hash: "x".repeat(200), note: Array.from({ length: 8_000 }, (_, i) => `word${i * 7919 % 997}`).join(" ") });
    const own = Automerge.getLastLocalChange(text)!;
    expect(() => assertAutomergeBytes(own, { isRecord: true })).not.toThrow();
    expect(recordFromCreateChangeBytes(own)).toMatchObject({ username_hash: "x".repeat(200) });
    expect(recordFromCreateChangeBytes(Automerge.save(text))).toMatchObject({ username_hash: "x".repeat(200) });
    expect(recordFromCreateChangeBytes(repeatedChange(5))).toEqual({ a: null });
    expect(recordFromCreateChangeBytes(repeatedChange(1_000_000))).toBeNull();
  });

  it("refuses bytes that are no Automerge chunks", () => {
    const own = Automerge.getLastLocalChange(Automerge.from<Doc>({ a: 1 }))!;
    expect(() => assertAutomergeBytes(new Uint8Array())).not.toThrow();
    for (const bytes of [new Uint8Array([1, 2, 3]), new Uint8Array(64), own.subarray(0, own.length - 1), chunk(9, new Uint8Array(3))]) {
      expect(() => assertAutomergeBytes(bytes)).toThrow(InvalidAutomergeBytesError);
    }
  });
});
