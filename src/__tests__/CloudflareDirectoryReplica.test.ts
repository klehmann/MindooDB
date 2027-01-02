/** The directory copy of a Cloudflare database object, on `node:sqlite` shaped like `ctx.storage.sql`. */

import { DirectoryReplica } from "../cloudflare/DirectoryReplica";
import type { SqlStorage } from "../cloudflare/types";
import { serializeStoreEntry, type SerializedEntry } from "../core/appendonlystores/network/entryWireCodec";
import type { StoreEntry } from "../core/types";
import { sqlStorage } from "./_helpers/durableObjectSql";

function entry(n: number, more: Partial<StoreEntry> = {}): SerializedEntry {
  return serializeStoreEntry({
    entryType: "doc_change",
    id: `entry-${n}`,
    contentHash: `hash-${n}`,
    docId: `doc-${n % 7}`,
    dependencyIds: [],
    createdAt: n,
    createdByPublicKey: "key",
    decryptionKeyId: "default",
    signature: new Uint8Array([1, 2, 3]),
    originalSize: 2,
    encryptedSize: 2,
    encryptedData: new Uint8Array([n % 256, 9]),
    ...more,
  } as StoreEntry);
}
const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => entry(from + i));
const cursor = (n: number) => ({ receiptOrder: n, id: `entry-${n}` });
const rows = (sql: SqlStorage) => sql.exec("SELECT page, part FROM directory_replica").toArray().length;
async function open(sql: SqlStorage): Promise<DirectoryReplica> {
  const replica = new DirectoryReplica(sql, "directory");
  await replica.load();
  return replica;
}

describe("DirectoryReplica", () => {
  it("keeps a pull in one row and has everything after a restart", async () => {
    const sql = sqlStorage();
    const first = await open(sql);
    expect(first.cursor).toBeNull();
    await first.append(range(0, 200), cursor(199));
    await first.append(range(200, 289), cursor(288));
    expect(rows(sql)).toBe(2);

    const again = await open(sql);
    expect(again.cursor).toEqual(cursor(288));
    expect(await again.docs.getAllIds()).toHaveLength(289);
    const [stored] = await again.docs.getEntries(["entry-288"]);
    expect(stored.encryptedData).toEqual(new Uint8Array([32, 9]));
  });

  it("keeps receipts that arrive later", async () => {
    const sql = sqlStorage();
    const first = await open(sql);
    await first.append([entry(1)], cursor(1));
    await first.append([entry(1, { receivedAt: 77, receivedByPublicKey: "server" })], cursor(2));
    for (const replica of [first, await open(sql)]) {
      expect(await replica.docs.getEntryMetadata("entry-1")).toMatchObject({ receivedAt: 77, receivedByPublicKey: "server" });
      expect(await replica.docs.getAllIds()).toHaveLength(1);
    }
  });

  it("merges small pages without losing entries, receipts or the cursor", async () => {
    const sql = sqlStorage();
    const first = await open(sql);
    await first.append([entry(0)], cursor(0));
    await first.append([entry(0, { receivedAt: 5, receivedByPublicKey: "server" })], cursor(0));
    let most = 0;
    for (let n = 1; n < 300; n++) {
      await first.append([entry(n)], cursor(n));
      most = Math.max(most, rows(sql));
    }
    expect(most).toBeLessThan(40);
    const again = await open(sql);
    expect((await again.docs.getAllIds()).sort()).toEqual(range(0, 300).map((e) => e.id).sort());
    expect(again.cursor).toEqual(cursor(299));
    expect(await again.docs.getEntryMetadata("entry-0")).toMatchObject({ receivedAt: 5 });
    await again.append([entry(300)], cursor(300));
    expect(await (await open(sql)).docs.getAllIds()).toHaveLength(301);
  });

  it("splits a page that is larger than a row may be", async () => {
    const sql = sqlStorage();
    // Does not compress, like ciphertext
    let seed = 1;
    const big = new Uint8Array(1_500_000).map(() => (seed = (seed * 48271) % 2147483647) >> 8);
    const note = "Übergröße €".repeat(3);
    await (await open(sql)).append([entry(1, { encryptedData: big, docId: note })], cursor(1));
    expect(rows(sql)).toBeGreaterThan(1);
    const [stored] = await (await open(sql)).docs.getEntries(["entry-1"]);
    expect(Buffer.from(stored.encryptedData).equals(Buffer.from(big))).toBe(true);
    expect(stored.docId).toBe(note);
  });

  it("drops a copy in the former layout and starts over", async () => {
    const sql = sqlStorage();
    sql.exec("CREATE TABLE rd_entries (id TEXT)");
    sql.exec("CREATE TABLE d_entries (id TEXT)");
    expect((await open(sql)).cursor).toBeNull();
    const left = sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'").toArray();
    expect(left.map(({ name }) => name).sort()).toEqual(["d_entries", "directory_replica"]);
  });
});
