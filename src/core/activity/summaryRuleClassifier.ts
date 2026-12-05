import type { ActivityClassification, ActivityClassifier, ActivityFieldEventRule } from "./types";

/** A field value a rule compares against (strings, numbers, booleans, `null`). */
export type ActivityMatchValue = string | number | boolean | null;

/**
 * Which documents a rule applies to: every listed field must have the value
 * (a list means "one of"), and the id must start with `idPrefix` if given.
 */
export interface ActivityMatch {
  [field: string]: ActivityMatchValue | ActivityMatchValue[] | undefined;
}

/** A kind of document that appears in the feed as "the thing" (a Word document, a deal). */
export interface ActivitySubjectRule {
  /** Stable id, e.g. `word`, `deal`. */
  id: string;
  match: ActivityMatch;
  idPrefix?: string;
  /** Summary fields kept with each event (for titles and templates). */
  fields?: string[];
  /** Verbs to report (default: all). */
  report?: string[];
  /** Business events from field changes. */
  events?: ActivityFieldEventRule[];
}

/** Documents that belong to a subject (Word chunks, comments). */
export interface ActivityPartRule {
  match: ActivityMatch;
  idPrefix?: string;
  /** Summary field holding the id of the subject (or of another part). */
  subject: string;
  /** Verb every change of the part counts as for the subject (default `edit`). */
  as?: string;
  /** Fields of the part kept with each event (e.g. a node's `subject`), so a line can name it. */
  fields?: string[];
}

/** Declarative feed rules of an app (the `activity` block of haven-app.json, minus rendering). */
export interface ActivityRules {
  subjects?: ActivitySubjectRule[];
  parts?: ActivityPartRule[];
}

/** Reads summary fields of documents; missing documents are left out. */
export type ActivityFieldReader = (docIds: readonly string[]) => Promise<Map<string, Record<string, unknown>>>;

/** Parts may point at parts: a comment on a chunk of a document. */
const MAX_PART_DEPTH = 3;

function valueMatches(actual: unknown, expected: ActivityMatchValue | ActivityMatchValue[] | undefined): boolean {
  if (expected === undefined) return true;
  if (Array.isArray(expected)) return expected.some((value) => valueMatches(actual, value));
  if (expected === null) return actual === null || actual === undefined;
  return actual === expected;
}

function ruleMatches(rule: { match: ActivityMatch; idPrefix?: string }, docId: string, fields: Record<string, unknown>): boolean {
  if (rule.idPrefix && !docId.startsWith(rule.idPrefix)) return false;
  return Object.entries(rule.match).every(([field, expected]) => valueMatches(fields[field], expected));
}

/** Stable text of the rules, for {@link ActivityClassifier.fingerprint}. */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value as Record<string, unknown>)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

function pickFields(fields: Record<string, unknown>, names: readonly string[] | undefined): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  for (const name of names ?? []) {
    if (fields[name] !== undefined) picked[name] = fields[name];
  }
  return picked;
}

/** The rules of several apps used on one database, in order of precedence. */
export function mergeActivityRules(...rules: Array<ActivityRules | null | undefined>): ActivityRules {
  return {
    subjects: rules.flatMap((r) => r?.subjects ?? []),
    parts: rules.flatMap((r) => r?.parts ?? []),
  };
}

/** Fields a summary must contain for these rules to work. */
export function activityRuleFields(rules: ActivityRules): string[] {
  const fields = new Set<string>();
  for (const rule of rules.subjects ?? []) {
    for (const field of Object.keys(rule.match)) fields.add(field);
    for (const field of rule.fields ?? []) fields.add(field);
    for (const event of rule.events ?? []) fields.add(event.when.field);
  }
  for (const rule of rules.parts ?? []) {
    for (const field of Object.keys(rule.match)) fields.add(field);
    fields.add(rule.subject);
    for (const field of rule.fields ?? []) fields.add(field);
  }
  return [...fields];
}

/**
 * An {@link ActivityClassifier} from declarative rules, evaluated against
 * summary fields (no document is loaded). A document matching a subject rule
 * is its own subject; a document matching a part rule belongs to the
 * document its `subject` field names (followed up to three steps), if that
 * one matches a subject rule. Everything else does not take part.
 *
 * When several rules match, the one listed first wins; put the rules of the
 * app that owns the database first (see {@link mergeActivityRules}).
 */
export function createSummaryRuleClassifier(
  rules: ActivityRules,
  readFields: ActivityFieldReader,
  options: { prepare?: () => Promise<void> } = {},
): ActivityClassifier {
  const subjects = rules.subjects ?? [];
  const parts = rules.parts ?? [];
  return {
    fingerprint: fnv1a(stableJson(rules)),
    prepare: options.prepare,
    readFields,
    async classify(docIds) {
      const result = new Map<string, ActivityClassification | null>();
      const fieldCache = await readFields(docIds);
      // Documents the reader does not know (deleted, not summarized) stay
      // out of the result, so the index does not remember them as "no".
      const pending = docIds.filter((docId) => fieldCache.has(docId));

      // Follow part chains to their subjects.
      const subjectOf = new Map<string, { subjectDocId: string; partVerb?: string; partFieldNames?: string[] } | null>();
      let frontier = pending.map((docId) => ({
        origin: docId,
        current: docId,
        depth: 0,
        partVerb: undefined as string | undefined,
        partFieldNames: undefined as string[] | undefined,
      }));
      while (frontier.length) {
        const missing = frontier.map((step) => step.current).filter((id) => !fieldCache.has(id));
        if (missing.length) for (const [id, fields] of await readFields([...new Set(missing)])) fieldCache.set(id, fields);
        const nextFrontier: typeof frontier = [];
        for (const step of frontier) {
          const fields = fieldCache.get(step.current);
          if (!fields) {
            subjectOf.set(step.origin, null);
            continue;
          }
          if (subjects.some((rule) => ruleMatches(rule, step.current, fields))) {
            subjectOf.set(step.origin, { subjectDocId: step.current, partVerb: step.partVerb, partFieldNames: step.partFieldNames });
            continue;
          }
          const part = parts.find((rule) => ruleMatches(rule, step.current, fields));
          const parentId = part ? fields[part.subject] : undefined;
          if (!part || typeof parentId !== "string" || !parentId || step.depth >= MAX_PART_DEPTH || parentId === step.origin) {
            subjectOf.set(step.origin, null);
            continue;
          }
          nextFrontier.push({
            origin: step.origin,
            current: parentId,
            depth: step.depth + 1,
            // The verb and fields of the part next to the changed document count.
            partVerb: step.partVerb ?? part.as ?? "edit",
            partFieldNames: step.depth === 0 ? part.fields : step.partFieldNames,
          });
        }
        frontier = nextFrontier;
      }

      for (const docId of pending) {
        const target = subjectOf.get(docId);
        if (!target) {
          result.set(docId, null);
          continue;
        }
        const fields = fieldCache.get(target.subjectDocId) ?? {};
        const rule = subjects.find((candidate) => ruleMatches(candidate, target.subjectDocId, fields))!;
        const classification: ActivityClassification = {
          subjectDocId: target.subjectDocId,
          kind: rule.id,
          subjectFields: pickFields(fields, rule.fields),
        };
        if (target.partVerb) classification.partVerb = target.partVerb;
        if (target.partFieldNames?.length) classification.partFieldNames = [...target.partFieldNames];
        if (rule.report) classification.report = [...rule.report];
        if (rule.events?.length) classification.fieldEvents = rule.events.map((event) => ({ ...event, when: { ...event.when } }));
        result.set(docId, classification);
      }
      return result;
    },
  };
}
