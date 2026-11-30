// Micro-benchmark: cost of persisting a large Automerge document after a small
// change, as a full Automerge.save() versus only the new changes
// (Automerge.saveSince). Includes AES-GCM encryption, which the L2 cache
// (EncryptedLocalCacheStore) applies to every written value.
//
//   node bench/cache-flush/automerge-flush.mjs [--edits 30]
import * as A from "@automerge/automerge";
import { webcrypto } from "node:crypto";

const EDITS = Number(process.argv[process.argv.indexOf("--edits") + 1]) || 30;
const key = await webcrypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt"]);
async function encrypt(bytes) {
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  return new Uint8Array(await webcrypto.subtle.encrypt({ name: "AES-GCM", iv }, key, bytes));
}

// Text that compresses like prose (deflate ~2-3x), not like a repeated phrase.
let rng = 12345;
const rand = () => ((rng = (rng * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
const syllables = "ka lo mi ne ra to su vi pe da qu ba ze fo gi hu ja le mo ni".split(" ");
const words = Array.from({ length: 5000 }, () =>
  Array.from({ length: 1 + Math.floor(rand() * 4) }, () => syllables[Math.floor(rand() * syllables.length)]).join(""),
);
function text(n) {
  const parts = [];
  let len = 0;
  while (len < n) {
    const w = words[Math.floor(rand() * words.length)];
    parts.push(w);
    len += w.length + 1;
  }
  return parts.join(" ").padEnd(n, ".").slice(0, n);
}

const scenarios = {
  // Mail thread: many messages with long atomic bodies; each edit flags a message.
  [`mail-thread`]: (mb) => {
    const count = Math.round(mb * 600);
    let doc = A.from({ subject: new A.ImmutableString("Re: quarterly numbers"), messages: [] });
    for (let b = 0; b < count; b += 50) {
      doc = A.change(doc, (d) => {
        for (let i = b; i < Math.min(count, b + 50); i++)
          d.messages.push({ from: new A.ImmutableString(`user${i}@example.com`), body: new A.ImmutableString(text(5000, i)), read: false });
      });
    }
    return { doc, edit: (d, i) => { d.messages[i % count].read = !d.messages[i % count].read; } };
  },
  // TeamGrid-like: rows of cells; each edit sets one cell.
  [`grid`]: (mb) => {
    const rows = Math.round(mb * 16000);
    let doc = A.from({ rows: [] });
    for (let b = 0; b < rows; b += 500) {
      doc = A.change(doc, (d) => {
        for (let r = b; r < Math.min(rows, b + 500); r++)
          d.rows.push({ a: r, b: new A.ImmutableString(`Item ${r}`), c: r * 1.5, d: new A.ImmutableString(text(150, r)), e: true });
      });
    }
    return { doc, edit: (d, i) => { d.rows[(i * 7919) % rows].c = i; } };
  },
  // Collaborative text (one op per character), e.g. a TeamEdit body; each edit types a word.
  [`collab-text`]: (mb) => {
    const chars = Math.round(mb * 1_000_000);
    let doc = A.from({ title: "Doc", body: "" });
    for (let b = 0; b < chars; b += 100_000) {
      doc = A.change(doc, (d) => { A.splice(d, ["body"], b, 0, text(Math.min(100_000, chars - b), b)); });
    }
    return { doc, edit: (d, i) => { A.splice(d, ["body"], (i * 104729) % chars, 0, "word "); } };
  },
};

function median(values) { const s = [...values].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; }
const fmt = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(2)} MB` : n >= 1e3 ? `${(n / 1e3).toFixed(1)} kB` : `${n} B`);

const rows = [];
for (const [name, build] of Object.entries(scenarios)) {
  for (const mb of (process.env.SIZES ?? '1,5,10').split(',').map(Number)) {
    let { doc, edit } = build(mb);
    const base = A.save(doc);
    let flushedHeads = A.getHeads(doc);
    const full = { ms: [], bytes: [] };
    const delta = { ms: [], bytes: [] };
    const deltas = [];
    for (let i = 0; i < EDITS; i++) {
      doc = A.change(doc, (d) => edit(d, i));
      let t = performance.now();
      const saved = A.save(doc);
      await encrypt(saved);
      full.ms.push(performance.now() - t);
      full.bytes.push(saved.byteLength);
      t = performance.now();
      const inc = A.saveSince(doc, flushedHeads);
      await encrypt(inc);
      delta.ms.push(performance.now() - t);
      delta.bytes.push(inc.byteLength);
      deltas.push(inc);
      flushedHeads = A.getHeads(doc);
    }
    // Load cost: one full binary vs base + all deltas.
    let t = performance.now();
    const finalBinary = A.save(doc);
    t = performance.now();
    A.load(finalBinary);
    const loadFull = performance.now() - t;
    t = performance.now();
    // As MindooDB reads it: one Automerge.load of base + delta chunks.
    const joined = new Uint8Array(base.byteLength + deltas.reduce((n, d) => n + d.byteLength, 0));
    joined.set(base, 0);
    let off = base.byteLength;
    for (const d of deltas) { joined.set(d, off); off += d.byteLength; }
    const loaded = A.load(joined);
    const loadDelta = performance.now() - t;
    if (A.getHeads(loaded).join() !== A.getHeads(doc).join()) throw new Error("heads differ");
    rows.push({
      scenario: name,
      size: fmt(base.byteLength),
      fullMs: median(full.ms).toFixed(1),
      fullBytes: fmt(median(full.bytes)),
      deltaMs: median(delta.ms).toFixed(2),
      deltaBytes: fmt(median(delta.bytes)),
      loadFullMs: loadFull.toFixed(0),
      loadBasePlusDeltasMs: loadDelta.toFixed(0),
    });
    console.error(JSON.stringify(rows.at(-1)));
  }
}
console.table(rows);
