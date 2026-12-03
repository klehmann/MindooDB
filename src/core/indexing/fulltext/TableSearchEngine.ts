import type { FulltextTable } from "../../cache/FulltextTable";
import { FULLTEXT_FIELD_SEPARATOR } from "../../cache/FulltextTable";
import type { SearchEngineAdapter } from "./SearchEngineAdapter";
import { createTokenizer } from "./SearchEngineAdapter";
import type { FulltextSearchHit, FulltextSearchOptions } from "./types";

/**
 * Search engine on a SQLite FTS5 {@link FulltextTable}. Additions and
 * removals are collected in memory and written by the owning index (see
 * {@link takePending}); searches run in SQL ({@link searchAsync}).
 *
 * Each token of a field is indexed twice: plain (for searches over all
 * fields) and prefixed with the field's id (for searches restricted to
 * fields), so FTS5 combines terms across fields in one MATCH.
 *
 * Differences to the in-memory MiniSearch engine: scores are FTS5 bm25
 * (same order of magnitude, not the same values), and `fuzzy` is not
 * supported (ignored).
 */
export class TableSearchEngine implements SearchEngineAdapter {
  private readonly tokenize: (text: string) => string[];
  private fields: string[] = [];
  private fieldIds = new Map<string, number>();
  /** Changes not written yet: tokens of added documents, `null` for removals. */
  private pending = new Map<string, string | null>();
  private clearPending = false;
  /** Documents in the table as of the last write (plus pending additions, approximately). */
  private storedCount = 0;

  constructor(language: string) {
    this.tokenize = createTokenizer(language);
  }

  /** Continue from the field list and document count of a stored index. */
  restore(fields: string[], count: number): void {
    this.fields = [...fields];
    this.fieldIds = new Map(fields.map((field, id) => [field, id]));
    this.storedCount = count;
  }

  private terms(text: string): string[] {
    const terms: string[] = [];
    for (const token of this.tokenize(text)) {
      const term = token.toLowerCase();
      if (term.length > 0) terms.push(term);
    }
    return terms;
  }

  private fieldId(field: string): number {
    let id = this.fieldIds.get(field);
    if (id === undefined) {
      id = this.fields.length;
      this.fields.push(field);
      this.fieldIds.set(field, id);
    }
    return id;
  }

  add(docId: string, fields: Record<string, string>): void {
    const parts: string[] = [];
    for (const [field, text] of Object.entries(fields)) {
      const id = this.fieldId(field);
      for (const term of this.terms(text)) {
        parts.push(term, `${id}${FULLTEXT_FIELD_SEPARATOR}${term}`);
      }
    }
    this.pending.set(docId, parts.join(" "));
  }

  remove(docId: string): void {
    this.pending.set(docId, null);
  }

  /** Removal is idempotent in the table: report every document as present. */
  has(_docId: string): boolean {
    return true;
  }

  search(_query: string, _options?: FulltextSearchOptions): FulltextSearchHit[] {
    throw new Error("The full-text index is kept in SQLite: use searchAsync().");
  }

  /** The FTS5 MATCH expression for a query, or `null` when nothing can match. */
  matchExpression(query: string, options?: FulltextSearchOptions): string | null {
    const terms = this.terms(query);
    if (terms.length === 0) return null;
    let fieldIds: number[] | null = null;
    if (options?.fields) {
      fieldIds = options.fields.map((field) => this.fieldIds.get(field)).filter((id): id is number => id !== undefined);
      if (fieldIds.length === 0) return null;
    }
    const star = options?.prefix ?? true ? "*" : "";
    const quote = (text: string) => `"${text.replace(/"/g, '""')}"${star}`;
    const parts = terms.map((term) =>
      fieldIds === null
        ? quote(term)
        : `(${fieldIds.map((id) => quote(`${id}${FULLTEXT_FIELD_SEPARATOR}${term}`)).join(" OR ")})`,
    );
    return parts.join(options?.combineWith === "OR" ? " OR " : " AND ");
  }

  async searchAsync(table: FulltextTable, indexKey: string, query: string, options?: FulltextSearchOptions): Promise<FulltextSearchHit[]> {
    const match = this.matchExpression(query, options);
    if (match === null) return [];
    return table.search(indexKey, match, options?.limit);
  }

  getDocumentCount(): number {
    return this.storedCount;
  }

  getFieldNames(): string[] {
    return [...this.fields];
  }

  hasPending(): boolean {
    return this.clearPending || this.pending.size > 0;
  }

  /** Take the changes to write (and forget them; see {@link restorePending} on failure). */
  takePending(): { upserts: Array<[string, string]>; deletes: string[]; clearAll: boolean; fields: string[] } {
    const upserts: Array<[string, string]> = [];
    const deletes: string[] = [];
    for (const [docId, tokens] of this.pending) {
      if (tokens === null) deletes.push(docId);
      else upserts.push([docId, tokens]);
    }
    const taken = { upserts, deletes, clearAll: this.clearPending, fields: [...this.fields] };
    this.pending = new Map();
    this.clearPending = false;
    return taken;
  }

  /** Put changes of a failed write back in front of what changed meanwhile. */
  restorePending(taken: { upserts: Array<[string, string]>; deletes: string[]; clearAll: boolean }): void {
    const newer = this.pending;
    this.pending = new Map();
    for (const docId of taken.deletes) this.pending.set(docId, null);
    for (const [docId, tokens] of taken.upserts) this.pending.set(docId, tokens);
    for (const [docId, tokens] of newer) this.pending.set(docId, tokens);
    this.clearPending = this.clearPending || taken.clearAll;
  }

  setStoredCount(count: number): void {
    this.storedCount = count;
  }

  serialize(): Uint8Array {
    throw new Error("The full-text index is kept in SQLite and is not serialized.");
  }

  load(_bytes: Uint8Array): void {
    throw new Error("The full-text index is kept in SQLite and is not loaded from a blob.");
  }

  clear(): void {
    this.pending.clear();
    this.clearPending = true;
    this.storedCount = 0;
  }
}
