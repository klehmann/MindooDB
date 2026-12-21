/**
 * Schema versions of MindooDB's SQLite tables: steps run once in order,
 * additive steps keep older code working, a format too new for the code
 * resets a cache and leaves a store alone.
 */

import { DatabaseSync } from "node:sqlite";

import { createNodeSqliteExecutor } from "../node/appendonlystores/sqlite/NodeSqliteStore";
import { SchemaTooNewError, addColumnIfMissing, migrateSchema, type SchemaStep } from "../core/appendonlystores/sqlite/sqliteSchema";
import { createSqlBackend, type SqliteExecutor } from "../core/appendonlystores/sqlite/SqliteDriver";
import { SqliteDocStateTable } from "../core/cache/DocStateTable";
import { SqliteSummaryTable } from "../core/cache/SummaryTable";
import { SqliteFulltextTable } from "../core/cache/FulltextTable";
import { SqliteLocalCacheStore } from "../core/cache/SqliteLocalCacheStore";

function setup(): { db: DatabaseSync; executor: SqliteExecutor } {
  const db = new DatabaseSync(":memory:");
  return { db, executor: createNodeSqliteExecutor(db) };
}

function schemaRow(db: DatabaseSync, component: string) {
  return db.prepare("SELECT version, min_reader FROM mindoodb_schema WHERE component = ?").get(component) as
    | { version: number; min_reader: number }
    | undefined;
}

function steps(log: number[], count: number, breaking: number[] = []): SchemaStep[] {
  return Array.from({ length: count }, (_, i) => ({
    version: i + 1,
    breaking: breaking.includes(i + 1),
    run: async (executor: SqliteExecutor) => {
      log.push(i + 1);
      await executor.exec(`CREATE TABLE IF NOT EXISTS t${i + 1} (x INTEGER)`);
    },
  }));
}

describe("SQLite schema versions", () => {
  it("runs every step once and then only new ones", async () => {
    const { db, executor } = setup();
    const log: number[] = [];
    await migrateSchema(executor, { prefix: "", component: "part", steps: steps(log, 2), onIncompatible: "fail" });
    expect(log).toEqual([1, 2]);
    expect(schemaRow(db, "part")).toEqual({ version: 2, min_reader: 1 });

    await migrateSchema(executor, { prefix: "", component: "part", steps: steps(log, 2), onIncompatible: "fail" });
    expect(log).toEqual([1, 2]);
    await migrateSchema(executor, { prefix: "", component: "part", steps: steps(log, 4), onIncompatible: "fail" });
    expect(log).toEqual([1, 2, 3, 4]);
    expect(schemaRow(db, "part")).toEqual({ version: 4, min_reader: 1 });
  });

  it("lets older code use a file with newer additive steps", async () => {
    const { db, executor } = setup();
    await migrateSchema(executor, { prefix: "", component: "part", steps: steps([], 5), onIncompatible: "fail" });
    const log: number[] = [];
    // A rolled-back build that knows only 3 steps.
    await migrateSchema(executor, { prefix: "", component: "part", steps: steps(log, 3), onIncompatible: "fail" });
    expect(log).toEqual([]);
    expect(schemaRow(db, "part")).toEqual({ version: 5, min_reader: 1 });
  });

  it("refuses a store, and resets a cache, written by code older code cannot follow", async () => {
    const { db, executor } = setup();
    await migrateSchema(executor, { prefix: "", component: "store", steps: steps([], 4, [3]), onIncompatible: "fail" });
    expect(schemaRow(db, "store")).toEqual({ version: 4, min_reader: 3 });
    db.exec("INSERT INTO t1 VALUES (42)");

    await expect(
      migrateSchema(executor, { prefix: "", component: "store", steps: steps([], 2), onIncompatible: "fail" }),
    ).rejects.toBeInstanceOf(SchemaTooNewError);
    // The store's data is untouched.
    expect(db.prepare("SELECT x FROM t1").all()).toEqual([{ x: 42 }]);
    expect(schemaRow(db, "store")).toEqual({ version: 4, min_reader: 3 });

    await migrateSchema(executor, { prefix: "c_", component: "cache", steps: steps([], 4, [4]), onIncompatible: "reset" });
    const dropped: string[] = [];
    const log: number[] = [];
    await migrateSchema(executor, {
      prefix: "c_",
      component: "cache",
      steps: steps(log, 2),
      onIncompatible: "reset",
      drop: async () => {
        dropped.push("cache");
      },
    });
    expect(dropped).toEqual(["cache"]);
    expect(log).toEqual([1, 2]);
    expect(db.prepare("SELECT version, min_reader FROM c_mindoodb_schema WHERE component = 'cache'").get()).toEqual({
      version: 2,
      min_reader: 1,
    });
  });

  it("adds a column only once", async () => {
    const { db, executor } = setup();
    db.exec("CREATE TABLE t (a INTEGER)");
    await addColumnIfMissing(executor, "t", "b", "INTEGER NOT NULL DEFAULT 7");
    await addColumnIfMissing(executor, "t", "b", "INTEGER NOT NULL DEFAULT 7");
    db.exec("INSERT INTO t (a) VALUES (1)");
    expect(db.prepare("SELECT a, b FROM t").all()).toEqual([{ a: 1, b: 7 }]);
  });

  it("migrates doc-state tables written before schema versions and before row_version", async () => {
    const { db, executor } = setup();
    // The doc_state layout of MindooDB #151, without a schema row.
    db.exec(`
CREATE TABLE doc_state_meta (db_key TEXT PRIMARY KEY NOT NULL, meta_json TEXT NOT NULL);
CREATE TABLE doc_state (db_key TEXT NOT NULL, doc_id TEXT NOT NULL, change_seq INTEGER NOT NULL, last_modified INTEGER NOT NULL,
  flags INTEGER NOT NULL, key_id TEXT NOT NULL, l2_seq INTEGER, l2_deltas INTEGER NOT NULL, PRIMARY KEY (db_key, doc_id)) WITHOUT ROWID;
INSERT INTO doc_state_meta VALUES ('db', '{"m":1}');
INSERT INTO doc_state VALUES ('db', 'a', 1, 1, 0, 'default', NULL, 0);
`);
    const table = new SqliteDocStateTable(executor);
    expect(await table.readMeta("db")).toBe('{"m":1}');
    expect((await table.readRows("db", null, 10)).map((row) => row.docId)).toEqual(["a"]);
    expect(schemaRow(db, "doc_state")).toEqual({ version: 2, min_reader: 1 });
    const columns = (db.prepare("PRAGMA table_info(doc_state)").all() as Array<{ name: string }>).map((c) => c.name);
    expect(columns).toContain("row_version");
  });

  it("records a version for every table of a SQLite cache and store in one file", async () => {
    const { db, executor } = setup();
    await new SqliteDocStateTable(executor).readMeta("x");
    await new SqliteSummaryTable(executor, { collation: "root" }).count("x", { where: null, params: [], orderBy: null });
    await new SqliteFulltextTable(executor).readMeta("x");
    await new SqliteLocalCacheStore(executor).list("doc");
    await createSqlBackend(executor).init();
    const rows = db.prepare("SELECT component, version, min_reader FROM mindoodb_schema ORDER BY component").all();
    expect(rows).toEqual([
      { component: "cache_record", version: 1, min_reader: 1 },
      { component: "doc_state", version: 2, min_reader: 1 },
      { component: "fulltext", version: 2, min_reader: 1 },
      { component: "store", version: 1, min_reader: 1 },
      { component: "summary", version: 3, min_reader: 1 },
    ]);
  });

  it("drops and rebuilds a full-text cache whose format is too new", async () => {
    const { db, executor } = setup();
    const fulltext = new SqliteFulltextTable(executor);
    await fulltext.write("idx", { metaJson: "{}", fields: ["body"], upserts: [["a", "hello"]], deletes: [], clearAll: false });
    db.exec("UPDATE mindoodb_schema SET version = 9, min_reader = 9 WHERE component = 'fulltext'");
    const reopened = new SqliteFulltextTable(executor);
    expect(await reopened.readMeta("idx")).toBeNull();
    expect((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'fts%' ORDER BY name").all() as Array<{ name: string }>).map((r) => r.name)).toEqual(["fts_mask", "fts_meta"]);
    expect(schemaRow(db, "fulltext")).toEqual({ version: 2, min_reader: 1 });
  });
});
