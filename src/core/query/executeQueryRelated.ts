import type { MindooDB } from "../types";
import type { MindooDBAppBooleanExpression } from "../expressions/types";
import {
  analyzeExpressionRequirements,
  evaluateExpression,
  expressionToBoolean,
  findUnknownExpressionNode,
  getReferencedFields,
  getReferencedParentFields,
  type ExpressionEvaluationContext,
} from "../expressions";
import type { DocumentSummaryStore } from "../indexing/summary/DocumentSummaryStore";
import { getSummaryFieldValue } from "../indexing/summary/extractSummaryFields";
import {
  MAX_RELATED_ENTRIES,
  MindooQueryError,
  type MindooAggregateTotal,
  type MindooQueryCoverage,
  type MindooQueryOptions,
  type MindooQueryRelatedFigures,
  type ParsedMindooQuery,
  type ParsedMindooQueryRelated,
} from "./types";
import { planJoin, validateJoinFilter, type JoinKeyPlan, type JoinKeySide } from "./executeQueryInclude";
import {
  accumulate,
  emptyAccumulators,
  executeAggregate,
  finish,
  totalInput,
  validateTotals,
  type Accumulator,
} from "./executeAggregate";
import { executeQuery } from "./executeQuery";
import { mergeCoverage } from "./queryInternals";

/**
 * `MindooQuery.related`: figures about related documents per candidate
 * row (count and totals), known BEFORE the rows are filtered, sorted and
 * paged, so they can do all three.
 *
 * Each entry costs one pass over its related documents, never one per
 * row: with the related side being a field (`customerId` of invoices) it
 * is a `db.aggregate()` grouped by that field (one GROUP BY in SQLite
 * where the summary is a table), with the related side being the
 * document id (`localKey`) a query for the related documents. The rows
 * then look their figures up by join value.
 */

/** The figures of one entry, ready to be looked up per row. */
interface RelatedLookup {
  name: string;
  subject: string;
  parent: JoinKeySide;
  /** Whether the related side is the document id (then a row may join several by a list). */
  childIsDocId: boolean;
  require?: "some" | "none";
  having?: MindooDBAppBooleanExpression;
  totals: Array<[string, MindooAggregateTotal]>;
  /** Figures per join value (child field) … */
  figures: Map<unknown, MindooQueryRelatedFigures>;
  /** … or the inputs of every related document per id (child docId). */
  inputs: Map<unknown, Array<number | null>>;
}

/** The resolved `related` entries of a query. */
export interface RelatedResolution {
  /**
   * The figures of every entry for a row, or `null` when an entry's
   * `require` / `having` leaves the row out.
   */
  figuresFor(docId: string, evaluationDoc: Record<string, unknown>): Record<string, MindooQueryRelatedFigures> | null;
  /** Whether the entries can leave rows out or order them (then SQL cannot count and page alone). */
  selects: boolean;
  /**
   * The only row ids that can pass, when an entry requires related
   * documents joined on the row's id; `null` when any row could.
   */
  candidateIds: string[] | null;
  coverage: MindooQueryCoverage;
}

const RELATED_KEYS = new Set(["db", "localKey", "filter", "totals", "require", "having"]);

/** Structural checks, before anything is scanned. */
export function validateQueryRelated(query: ParsedMindooQuery): void {
  const related = query.related;
  const sortKeys = query.sortBy ?? [];
  if (!related) {
    const stray = sortKeys.find((key) => key.related !== undefined);
    if (stray) {
      throw new MindooQueryError(`sortBy refers to related entry "${stray.related}", but the query has no related entries.`);
    }
    return;
  }
  if (typeof related !== "object" || Array.isArray(related)) {
    throw new MindooQueryError("related must be an object of named entries.");
  }
  const entries = Object.entries(related);
  if (entries.length > MAX_RELATED_ENTRIES) {
    throw new MindooQueryError(`A query can have at most ${MAX_RELATED_ENTRIES} related entries (got ${entries.length}).`);
  }
  for (const [name, entry] of entries) {
    const subject = `Related "${name}"`;
    if (name.trim() === "") {
      throw new MindooQueryError("Related entry names must not be empty.");
    }
    if (!entry || typeof entry !== "object") {
      throw new MindooQueryError(`${subject} must be an object.`);
    }
    for (const key of Object.keys(entry)) {
      if (!RELATED_KEYS.has(key)) {
        throw new MindooQueryError(`${subject} has an unknown property "${key}".`);
      }
    }
    if (entry.require !== undefined && entry.require !== "some" && entry.require !== "none") {
      throw new MindooQueryError(`${subject} has an invalid require (${JSON.stringify(entry.require)}): use "some" or "none".`);
    }
    if (entry.localKey !== undefined && (typeof entry.localKey !== "string" || entry.localKey.trim() === "")) {
      throw new MindooQueryError(`${subject} has an empty localKey.`);
    }
    if (entry.db && !entry.db.getSummaryStore) {
      throw new MindooQueryError(`${subject} points at a MindooDB instance without a summary buffer, which cannot answer queries.`);
    }
    if (entry.filter) {
      validateJoinFilter(subject, entry.filter);
    }
    planJoin(subject, entry);
    const totals = validateTotals(entry.totals, `${subject}: `);
    for (const [total] of totals) {
      if (total === "count") {
        throw new MindooQueryError(`${subject} names a total "count", which is reserved for the document count.`);
      }
    }
    if (entry.having) {
      validateHaving(subject, entry.having, new Set(["count", ...totals.map(([total]) => total)]));
    }
  }
  for (const sortKey of sortKeys) {
    if (sortKey.related === undefined) continue;
    const entry = related[sortKey.related];
    if (!entry) {
      throw new MindooQueryError(`sortBy refers to related entry "${sortKey.related}", which the query does not define.`);
    }
    if (sortKey.field !== undefined || sortKey.expression !== undefined || sortKey.special !== undefined) {
      throw new MindooQueryError(`A sortBy key with related must not also set field, expression or special.`);
    }
    if (sortKey.total !== undefined && !(entry.totals && sortKey.total in entry.totals)) {
      throw new MindooQueryError(`sortBy refers to total "${sortKey.total}" of related entry "${sortKey.related}", which it does not define.`);
    }
  }
}

function validateHaving(subject: string, having: MindooDBAppBooleanExpression, allowed: Set<string>): void {
  const unknown = findUnknownExpressionNode(having);
  if (unknown !== null) {
    throw new MindooQueryError(`${subject} has a having condition containing ${unknown}, which the expression language does not define.`);
  }
  const requirements = analyzeExpressionRequirements(having);
  if (
    requirements.needsParentContext ||
    requirements.needsDecryption ||
    requirements.needsViewContext ||
    requirements.filingStores.length > 0 ||
    getReferencedParentFields(having).length > 0
  ) {
    throw new MindooQueryError(`${subject} has a having condition that reads more than the figures (count and the totals).`);
  }
  for (const path of getReferencedFields(having)) {
    if (!allowed.has(path)) {
      throw new MindooQueryError(
        `${subject} has a having condition on "${path}"; it can only read ${[...allowed].map((p) => `"${p}"`).join(", ")}.`
      );
    }
  }
}

/** A join value usable as a map key (the strict equality of v.eq), or `undefined`. */
function joinKey(value: unknown): unknown {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? value : undefined;
}

function prefixError(subject: string, error: unknown): never {
  if (error instanceof MindooQueryError) {
    throw new MindooQueryError(`${subject}: ${error.message}`, error.code);
  }
  throw error;
}

/** Figures of one entry as computed from a related summary at one position. */
interface CachedFigures {
  position: string;
  figures: Map<unknown, MindooQueryRelatedFigures>;
  inputs: Map<unknown, Array<number | null>>;
  coverage: MindooQueryCoverage;
}

/** Computations kept per related summary (the latest few, by entry signature). */
const MAX_CACHED_PER_SUMMARY = 8;
let figureCache = new WeakMap<DocumentSummaryStore, Map<string, CachedFigures>>();

/** @internal For tests: forget every cached computation. */
export function resetRelatedFigureCache(): void {
  figureCache = new WeakMap();
}

/**
 * The summary's modification position (plus coverage): unchanged means no
 * entry was written or removed since, so figures computed then still hold.
 * `null` for summaries that cannot tell.
 */
function summaryPosition(summary: DocumentSummaryStore): string | null {
  if (typeof summary.getPosition !== "function") return null;
  const { generation, seq } = summary.getPosition();
  return `${generation}:${seq}:${summary.getCoverage()}`;
}

/** Computes the figures of every entry (one pass over each entry's related documents). */
export async function resolveQueryRelated(
  db: MindooDB,
  parentSummary: DocumentSummaryStore,
  related: Record<string, ParsedMindooQueryRelated>,
  sortSelects: boolean,
  options?: MindooQueryOptions
): Promise<RelatedResolution> {
  const lookups: RelatedLookup[] = [];
  let coverage: MindooQueryCoverage = "full";
  let candidateIds: Set<string> | null = null;

  for (const [name, entry] of Object.entries(related)) {
    const subject = `Related "${name}"`;
    const plan: JoinKeyPlan = planJoin(subject, entry);
    const totals = validateTotals(entry.totals, `${subject}: `);
    const childDb = entry.db ?? db;
    if (!childDb.getSummaryStore) {
      throw new MindooQueryError(`${subject} points at a MindooDB instance without a summary buffer, which cannot answer queries.`);
    }
    const childSummary = childDb.getSummaryStore();
    if (plan.parent.kind === "field" && !parentSummary.isFieldCovered(plan.parent.path)) {
      throw new MindooQueryError(
        `${subject} reads parent field "${plan.parent.path}", which is not covered by the summary configuration ` +
        "of the parent database (check include/exclude in SummaryConfig)."
      );
    }
    const residual = plan.residualFilter ?? undefined;
    const lookup: RelatedLookup = {
      name,
      subject,
      parent: plan.parent,
      childIsDocId: plan.child.kind === "docId",
      require: entry.require,
      having: entry.having,
      totals,
      figures: new Map(),
      inputs: new Map(),
    };

    // Reuse the figures while the related summary is unchanged: a live
    // query re-runs on every change of ANY database it reads, and a change
    // of the rows' own database must not regroup all related documents.
    let cache = figureCache.get(childSummary);
    const signature = JSON.stringify([plan.child, plan.residualFilter, totals]);
    try {
      await childSummary.update(options);
    } catch (error) {
      prefixError(subject, error);
    }
    const position = summaryPosition(childSummary);
    const cached = position !== null ? cache?.get(signature) : undefined;

    if (cached && cached.position === position) {
      lookup.figures = cached.figures;
      lookup.inputs = cached.inputs;
      coverage = mergeCoverage(coverage, cached.coverage);
    } else try {
      let entryCoverage: MindooQueryCoverage = "full";
      if (plan.child.kind === "field") {
        // One group per join value: GROUP BY in SQLite where possible.
        const result = await executeAggregate(
          childDb,
          childSummary,
          { filter: residual, groupBy: [plan.child.path], totals: entry.totals },
          options
        );
        entryCoverage = result.coverage;
        for (const group of result.groups) {
          const key = joinKey(group.key[0]);
          if (key !== undefined) lookup.figures.set(key, { count: group.count, totals: group.totals });
        }
      } else {
        // The related documents by id, with the values their totals read.
        const fields = [...new Set(totals.map(([, total]) => total.field))];
        const result = await executeQuery(childDb, childSummary, { filter: residual, fields }, options);
        entryCoverage = result.coverage;
        for (const row of result.rows) {
          lookup.inputs.set(row.docId, totals.map(([, total]) => totalInput(getSummaryFieldValue(row.fields, total.field), total.op)));
        }
      }
      coverage = mergeCoverage(coverage, entryCoverage);
      // The position after the pass: a computation is only reused for
      // exactly the state it saw.
      const after = summaryPosition(childSummary);
      if (after !== null && after === position) {
        if (!cache) {
          cache = new Map();
          figureCache.set(childSummary, cache);
        }
        cache.delete(signature);
        cache.set(signature, { position: after, figures: lookup.figures, inputs: lookup.inputs, coverage: entryCoverage });
        if (cache.size > MAX_CACHED_PER_SUMMARY) cache.delete(cache.keys().next().value!);
      }
    } catch (error) {
      prefixError(subject, error);
    }

    if (entry.require === "some" && plan.parent.kind === "docId") {
      const ids = new Set<string>();
      const keys = plan.child.kind === "field" ? lookup.figures.keys() : lookup.inputs.keys();
      for (const key of keys) {
        if (typeof key === "string" && (!candidateIds || candidateIds.has(key))) ids.add(key);
      }
      candidateIds = ids;
    }
    lookups.push(lookup);
  }

  const selects = sortSelects || lookups.some((lookup) => lookup.require !== undefined || lookup.having !== undefined);

  return {
    selects,
    candidateIds: candidateIds ? [...candidateIds] : null,
    coverage,
    figuresFor(docId, evaluationDoc) {
      const out: Record<string, MindooQueryRelatedFigures> = {};
      for (const lookup of lookups) {
        const figures = figuresOf(lookup, docId, evaluationDoc);
        if (lookup.require === "some" && figures.count === 0) return null;
        if (lookup.require === "none" && figures.count > 0) return null;
        if (lookup.having) {
          const doc: Record<string, unknown> = { count: figures.count, ...figures.totals };
          const context: ExpressionEvaluationContext = { doc, values: {}, origin: "", docId, lastModifiedAt: "", variables: {} };
          const passes = expressionToBoolean(evaluateExpression(lookup.having, context));
          if (!passes) return null;
        }
        out[lookup.name] = figures;
      }
      return out;
    },
  };
}

function figuresOf(lookup: RelatedLookup, docId: string, evaluationDoc: Record<string, unknown>): MindooQueryRelatedFigures {
  const value = lookup.parent.kind === "docId" ? docId : getSummaryFieldValue(evaluationDoc, lookup.parent.path);
  const keys = Array.isArray(value) ? value : [value];
  if (Array.isArray(value) && !lookup.childIsDocId) {
    throw new MindooQueryError(
      `${lookup.subject}: field "${lookup.parent.kind === "field" ? lookup.parent.path : "docId"}" of document "${docId}" ` +
      "holds a list, which can only join related documents by their id (v.docId() or localKey): " +
      "joined on a field, a related document could be counted twice."
    );
  }

  if (!lookup.childIsDocId) {
    const key = joinKey(value);
    const found = key === undefined ? undefined : lookup.figures.get(key);
    // A copy: the figures may be cached for later queries.
    return found
      ? { count: found.count, totals: { ...found.totals } }
      : { count: 0, totals: finish(emptyAccumulators(lookup.totals.length), lookup.totals) };
  }

  // Related by id: every distinct related document once.
  const accumulators: Accumulator[] = emptyAccumulators(lookup.totals.length);
  const seen = new Set<unknown>();
  let count = 0;
  for (const item of keys) {
    const key = joinKey(item);
    if (key === undefined || seen.has(key)) continue;
    seen.add(key);
    const inputs = lookup.inputs.get(key);
    if (!inputs) continue;
    count++;
    inputs.forEach((input, i) => accumulate(accumulators[i], input));
  }
  return { count, totals: finish(accumulators, lookup.totals) };
}
