import type { SqliteExecutor } from "./SqliteDriver";

/**
 * Schema versions of MindooDB's SQLite tables (store files, doc state,
 * summary, full text, cache records). Several parts may share one database
 * file, so each part ("component") has a row of its own in
 * `mindoodb_schema`:
 *
 * - `version`: the newest schema step applied to the file;
 * - `min_reader`: the oldest code (schema version) that can still read and
 *   write the file correctly.
 *
 * Steps are applied in order on open. A step that only adds (a column with a
 * default, a table, an index) leaves `min_reader` alone, so older code (an
 * app rolled back to an older build) keeps using the file and ignores what it
 * does not know. Only a `breaking` step raises `min_reader` to its version;
 * code older than that then cannot use the part: caches are dropped and
 * rebuilt, stores refuse to open (their data stays in the file).
 *
 * Steps run without a transaction (tables may share a connection with
 * other parts) and must be idempotent: a step interrupted by a crash runs
 * again on the next open. Files from before schema versions have no row and
 * run every step, which is why the first steps use `IF NOT EXISTS` and
 * {@link addColumnIfMissing}.
 */
export interface SchemaStep {
  version: number;
  /** Older code cannot use the part after this step. */
  breaking?: boolean;
  run(executor: SqliteExecutor): Promise<void>;
}

export interface SchemaOptions {
  /** Table prefix of the part (the version table gets the same prefix). */
  prefix: string;
  /** Name of the part, unique within the file. */
  component: string;
  /** Steps with versions 1, 2, 3, …, in order. */
  steps: SchemaStep[];
  /**
   * What to do when the file was written by newer code that this code
   * cannot use (`min_reader` above this code's version): "reset" drops the
   * part (a cache, see `drop`) and builds it anew; "fail" throws a
   * {@link SchemaTooNewError} and leaves the file alone (a store).
   */
  onIncompatible: "reset" | "fail";
  /** Removes the part's tables, for "reset". */
  drop?(executor: SqliteExecutor): Promise<void>;
}

export class SchemaTooNewError extends Error {
  constructor(
    readonly component: string,
    readonly fileVersion: number,
    readonly minReader: number,
    readonly codeVersion: number,
  ) {
    super(
      `The ${component} tables were written by a newer version (schema ${fileVersion}, ` +
        `needs at least ${minReader}); this version knows schema ${codeVersion}. Update the app to open them.`,
    );
    this.name = "SchemaTooNewError";
  }
}

/** Adds a column unless the table has it already (idempotent `ALTER TABLE … ADD COLUMN`). */
export async function addColumnIfMissing(
  executor: SqliteExecutor,
  table: string,
  column: string,
  definition: string,
): Promise<void> {
  const columns = await executor.all(`PRAGMA table_info(${table})`);
  if (!columns.some((row) => String(row.name) === column)) {
    await executor.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

/** Brings a part's tables to the schema of this code (see {@link SchemaStep}). */
export async function migrateSchema(executor: SqliteExecutor, options: SchemaOptions): Promise<void> {
  const { prefix, component, steps } = options;
  if (!/^[A-Za-z0-9_]*$/.test(prefix)) {
    throw new Error(`Invalid SQLite table prefix: ${prefix}`);
  }
  steps.forEach((step, index) => {
    if (step.version !== index + 1) throw new Error(`Schema steps of ${component} must be numbered 1, 2, 3, …`);
  });
  const table = `${prefix}mindoodb_schema`;
  const codeVersion = steps.length;
  const neededReader = Math.max(1, ...steps.filter((step) => step.breaking).map((step) => step.version));

  await executor.exec(
    `CREATE TABLE IF NOT EXISTS ${table} (component TEXT PRIMARY KEY NOT NULL, version INTEGER NOT NULL, min_reader INTEGER NOT NULL)`,
  );
  const row = await executor.get(`SELECT version, min_reader FROM ${table} WHERE component = ?`, [component]);
  let fileVersion = row ? Number(row.version) : 0;
  let minReader = row ? Number(row.min_reader) : 0;

  if (minReader > codeVersion) {
    if (options.onIncompatible === "fail") {
      throw new SchemaTooNewError(component, fileVersion, minReader, codeVersion);
    }
    // A cache in a newer format: start over in this code's format.
    await options.drop?.(executor);
    await executor.run(`DELETE FROM ${table} WHERE component = ?`, [component]);
    fileVersion = 0;
    minReader = 0;
  }
  if (fileVersion >= codeVersion) {
    // Up to date, or newer but readable by this code (additive steps).
    return;
  }
  for (const step of steps) {
    if (step.version > fileVersion) {
      await step.run(executor);
    }
  }
  await executor.run(
    `INSERT INTO ${table} (component, version, min_reader) VALUES (?, ?, ?) ` +
      `ON CONFLICT (component) DO UPDATE SET version = excluded.version, min_reader = max(min_reader, excluded.min_reader)`,
    [component, codeVersion, Math.max(minReader, neededReader)],
  );
}
