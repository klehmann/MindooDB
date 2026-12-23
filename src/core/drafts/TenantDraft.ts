import type { ContentAddressedStore, CreateStoreResult } from "../appendonlystores/types";
import { topologicalByDependencies } from "../appendonlystores/MaterializationPlanner";
import type {
  MindooDB,
  MindooDraft,
  MindooDraftCommitResult,
  MindooDraftDatabaseChanges,
  MindooDraftDocChange,
  MindooDraftDocDiff,
  MindooDraftFieldDiff,
  MindooDraftInfo,
  StoreEntryMetadata,
} from "../types";
import { DocumentDeletedError, DocumentNotFoundError } from "../errors";
import { scanAllMetadata } from "./DraftDatabaseContext";
import { DraftSummaryStore } from "./DraftSummaryStore";
import { DraftFullTextIndex } from "./DraftFullTextIndex";

/** What a draft needs from its tenant (BaseMindooTenant implements it). */
export interface DraftTenantHost {
  /** The live instance of a database. */
  openLiveDB(dbId: string): Promise<MindooDB>;
  /** The draft instance of a database (opened over the overlay stores). */
  openDraftDB(draftId: string, dbId: string): Promise<MindooDB>;
  /** The overlay stores of a database in the draft (the same instances on every call). */
  overlayStores(draftId: string, dbId: string): CreateStoreResult;
  /**
   * Close the draft instance of a database without flushing it and delete
   * its persisted caches (summary rows, mask, metadata, documents).
   */
  dropDraftDB(draftId: string, dbId: string): Promise<void>;
  /** Persist the draft's info (`null`: the draft is gone). */
  saveDraftInfo(draftId: string, info: MindooDraftInfo | null): Promise<void>;
}

/** Draft entries of one database, by document. */
interface OverlayContent {
  docs: Map<string, StoreEntryMetadata[]>;
  attachments: Map<string, StoreEntryMetadata[]>;
}

const LIFECYCLE_TYPES = new Set(["doc_create", "doc_change", "doc_delete", "doc_undelete", "doc_snapshot"]);

function groupByDoc(entries: StoreEntryMetadata[]): Map<string, StoreEntryMetadata[]> {
  const out = new Map<string, StoreEntryMetadata[]>();
  for (const entry of entries) {
    const list = out.get(entry.docId);
    if (list) list.push(entry);
    else out.set(entry.docId, [entry]);
  }
  return out;
}

/** Deep equality of plain document values (JSON-like, dates and bytes included). */
function sameValue(a: unknown, b: unknown): boolean {
  return stableJson(a) === stableJson(b);
}

function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, v) => {
    if (v instanceof Uint8Array) return { $bytes: Array.from(v) };
    if (v && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date)) {
      const sorted: Record<string, unknown> = {};
      for (const k of Object.keys(v as Record<string, unknown>).sort()) sorted[k] = (v as Record<string, unknown>)[k];
      return sorted;
    }
    return v;
  });
}

async function readData(db: MindooDB, docId: string): Promise<{ state: "missing" | "deleted" | "present"; data: Record<string, unknown> }> {
  try {
    const doc = await db.getDocument(docId);
    return { state: "present", data: doc.getData() as Record<string, unknown> };
  } catch (error) {
    if (error instanceof DocumentDeletedError) return { state: "deleted", data: {} };
    if (error instanceof DocumentNotFoundError) return { state: "missing", data: {} };
    throw error;
  }
}

/**
 * A draft of a tenant (docs/drafts.md). Holds the overlay stores of the
 * databases opened in it; the live databases are untouched until
 * {@link commit}.
 */
export class TenantDraft implements MindooDraft {
  private finished = false;

  constructor(
    private readonly host: DraftTenantHost,
    private info: MindooDraftInfo,
  ) {}

  get id(): string {
    return this.info.id;
  }

  getInfo(): MindooDraftInfo {
    return { ...this.info, databases: [...this.info.databases] };
  }

  /**
   * Takes the info as the registry has it now: another object of the tenant
   * may have opened more databases in this draft (or renamed it) since this
   * object was made. Databases this object knows stay.
   */
  adoptInfo(info: MindooDraftInfo): void {
    if (this.finished || info.id !== this.info.id) return;
    this.info = { ...info, databases: [...new Set([...info.databases, ...this.info.databases])] };
  }

  /** Whether the draft ended (everything committed or discarded). */
  isFinished(): boolean {
    return this.finished;
  }

  private assertOpen(): void {
    if (this.finished) throw new Error(`Draft ${this.info.id} has ended (committed or discarded)`);
  }

  async openDB(dbId: string): Promise<MindooDB> {
    this.assertOpen();
    const db = await this.host.openDraftDB(this.info.id, dbId);
    if (!this.info.databases.includes(dbId)) {
      this.info = { ...this.info, databases: [...this.info.databases, dbId] };
      await this.host.saveDraftInfo(this.info.id, this.info);
    }
    return db;
  }

  private stores(dbId: string): { docs: ContentAddressedStore; attachments: ContentAddressedStore } {
    const created = this.host.overlayStores(this.info.id, dbId);
    return { docs: created.docStore, attachments: created.attachmentStore };
  }

  private async overlayContent(dbId: string): Promise<OverlayContent> {
    const stores = this.stores(dbId);
    const [docs, attachments] = await Promise.all([scanAllMetadata(stores.docs), scanAllMetadata(stores.attachments)]);
    return { docs: groupByDoc(docs), attachments: groupByDoc(attachments) };
  }

  private databasesFor(dbId?: string): string[] {
    if (dbId === undefined) return [...this.info.databases];
    return this.info.databases.includes(dbId) ? [dbId] : [];
  }

  async listChanges(dbId?: string): Promise<MindooDraftDatabaseChanges[]> {
    this.assertOpen();
    const out: MindooDraftDatabaseChanges[] = [];
    for (const id of this.databasesFor(dbId)) {
      const content = await this.overlayContent(id);
      const live = await this.host.openLiveDB(id);
      const draft = await this.openDB(id);
      const docs: MindooDraftDocChange[] = [];
      let entries = 0;
      let bytes = 0;
      for (const list of content.attachments.values()) {
        entries += list.length;
        for (const entry of list) bytes += entry.encryptedSize ?? 0;
      }
      for (const [docId, list] of content.docs) {
        const lifecycle = list.filter((entry) => LIFECYCLE_TYPES.has(entry.entryType));
        let docBytes = 0;
        for (const entry of list) docBytes += entry.encryptedSize ?? 0;
        entries += list.length;
        bytes += docBytes;
        if (lifecycle.length === 0) continue;
        const inLive = (await live.getStore().findNewEntriesForDoc([], docId)).length > 0;
        const state = (await readData(draft, docId)).state;
        const created = lifecycle.map((entry) => entry.createdAt);
        docs.push({
          docId,
          kind: state !== "present" ? "deleted" : inLive ? "changed" : "created",
          entries: list.length,
          bytes: docBytes,
          firstChangedAt: Math.min(...created),
          lastChangedAt: Math.max(...created),
        });
      }
      docs.sort((a, b) => a.firstChangedAt - b.firstChangedAt || (a.docId < b.docId ? -1 : 1));
      out.push({
        dbId: id,
        docs,
        created: docs.filter((doc) => doc.kind === "created").length,
        changed: docs.filter((doc) => doc.kind === "changed").length,
        deleted: docs.filter((doc) => doc.kind === "deleted").length,
        entries,
        bytes,
      });
    }
    return out;
  }

  async diff(dbId: string, docId: string): Promise<MindooDraftDocDiff> {
    this.assertOpen();
    const live = await readData(await this.host.openLiveDB(dbId), docId);
    const draft = await readData(await this.openDB(dbId), docId);
    const fields: MindooDraftFieldDiff[] = [];
    const before = live.state === "present" ? live.data : {};
    const after = draft.state === "present" ? draft.data : {};
    // `_lastModified` moves with every change: not a difference of its own.
    const names = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((name) => name !== "_lastModified").sort();
    for (const field of names) {
      const has = { before: Object.prototype.hasOwnProperty.call(before, field), after: Object.prototype.hasOwnProperty.call(after, field) };
      if (has.before && !has.after) fields.push({ field, kind: "removed", before: before[field] });
      else if (!has.before && has.after) fields.push({ field, kind: "added", after: after[field] });
      else if (!sameValue(before[field], after[field])) fields.push({ field, kind: "changed", before: before[field], after: after[field] });
    }
    const kind =
      live.state !== "present" && draft.state === "present"
        ? "created"
        : live.state === "present" && draft.state !== "present"
          ? "deleted"
          : fields.length > 0
            ? "changed"
            : "unchanged";
    return { dbId, docId, kind, fields };
  }

  async commit(options?: { dbId?: string; docIds?: readonly string[] }): Promise<MindooDraftCommitResult> {
    this.assertOpen();
    if (options?.docIds && options.dbId === undefined) {
      throw new Error("commit with docIds needs the dbId of the documents");
    }
    const databases: MindooDraftCommitResult["databases"] = [];
    for (const dbId of this.databasesFor(options?.dbId)) {
      databases.push(await this.commitDatabase(dbId, options?.docIds ?? null));
    }
    const finished = await this.finishIfEmpty();
    return { databases, finished };
  }

  private async commitDatabase(dbId: string, only: readonly string[] | null): Promise<{ dbId: string; docIds: string[]; entries: number }> {
    const stores = this.stores(dbId);
    const content = await this.overlayContent(dbId);
    const wanted = only ? new Set(only) : null;
    const docIds = [...content.docs.keys()].filter((docId) => !wanted || wanted.has(docId));
    const attachmentIds: string[] = [];
    for (const [docId, list] of content.attachments) {
      if (wanted && !wanted.has(docId)) continue;
      for (const entry of list) attachmentIds.push(entry.id);
    }
    const docEntries: StoreEntryMetadata[] = [];
    for (const docId of docIds) docEntries.push(...content.docs.get(docId)!);
    if (docEntries.length === 0 && attachmentIds.length === 0) return { dbId, docIds: [], entries: 0 };

    const live = await this.host.openLiveDB(dbId);
    // Attachments first: the document changes refer to their chunks.
    if (attachmentIds.length > 0) {
      const chunks = await stores.attachments.getEntries(attachmentIds);
      await live.getAttachmentStore().putEntries(chunks);
    }
    // Causal order, so a store that checks dependencies finds them.
    const byId = new Map(docEntries.map((entry) => [entry.id, entry]));
    const ordered = topologicalByDependencies(new Set(byId.keys()), byId);
    const full = await stores.docs.getEntries(ordered);
    await live.getStore().putEntries(full);
    await live.syncStoreChanges();

    // Out of the draft: the live database has them now.
    await stores.docs.deleteEntriesById?.(ordered);
    if (attachmentIds.length > 0) await stores.attachments.deleteEntriesById?.(attachmentIds);
    await this.forgetDocuments(dbId, docIds, false);
    return { dbId, docIds, entries: full.length + attachmentIds.length };
  }

  /**
   * Take documents out of the draft instance's touched set and summary.
   * `refresh`: read them again from the store (their draft entries were
   * dropped, not committed).
   */
  private async forgetDocuments(dbId: string, docIds: readonly string[], refresh: boolean): Promise<void> {
    if (docIds.length === 0) return;
    const draftDb = (await this.host.openDraftDB(this.info.id, dbId)) as MindooDB & {
      getDraftContext(): { touched: { remove(ids: Iterable<string> | null): void } } | null;
      refreshDocumentFromStore(docId: string): Promise<void>;
    };
    const context = draftDb.getDraftContext();
    context?.touched.remove(docIds);
    const summary = (draftDb as { summaryStoreIfOpen?: () => unknown }).summaryStoreIfOpen?.();
    if (summary instanceof DraftSummaryStore) {
      await summary.forget(docIds);
    }
    const fulltext = (draftDb as { fulltextIndexIfOpen?: () => unknown }).fulltextIndexIfOpen?.();
    if (fulltext instanceof DraftFullTextIndex) {
      await fulltext.forget(docIds);
    }
    if (refresh) {
      for (const docId of docIds) await draftDb.refreshDocumentFromStore(docId);
    }
  }

  async discard(options?: { dbId?: string; docIds?: readonly string[] }): Promise<void> {
    this.assertOpen();
    if (options?.docIds) {
      if (options.dbId === undefined) throw new Error("discard with docIds needs the dbId of the documents");
      if (!this.info.databases.includes(options.dbId)) return;
      await this.discardDocuments(options.dbId, options.docIds);
      await this.finishIfEmpty();
      return;
    }
    for (const dbId of this.databasesFor(options?.dbId)) {
      await this.discardDatabase(dbId);
    }
    if (options?.dbId === undefined) {
      await this.finish();
      return;
    }
    await this.finishIfEmpty();
  }

  private async discardDocuments(dbId: string, docIds: readonly string[]): Promise<void> {
    const stores = this.stores(dbId);
    const content = await this.overlayContent(dbId);
    const ids: string[] = [];
    const attachmentIds: string[] = [];
    const affected: string[] = [];
    for (const docId of docIds) {
      const list = content.docs.get(docId);
      if (list) {
        affected.push(docId);
        for (const entry of list) ids.push(entry.id);
      }
      for (const entry of content.attachments.get(docId) ?? []) attachmentIds.push(entry.id);
    }
    if (ids.length > 0) await stores.docs.deleteEntriesById?.(ids);
    if (attachmentIds.length > 0) await stores.attachments.deleteEntriesById?.(attachmentIds);
    await this.forgetDocuments(dbId, affected, true);
  }

  private async discardDatabase(dbId: string): Promise<void> {
    await this.host.dropDraftDB(this.info.id, dbId);
    const stores = this.stores(dbId);
    await stores.docs.clearAllLocalData?.();
    await stores.attachments.clearAllLocalData?.();
  }

  /** Drop databases without draft entries; end the draft when none is left. */
  private async finishIfEmpty(): Promise<boolean> {
    for (const dbId of this.info.databases) {
      const stores = this.stores(dbId);
      const [docs, attachments] = await Promise.all([stores.docs.getAllIds(), stores.attachments.getAllIds()]);
      if (docs.length > 0 || attachments.length > 0) return false;
    }
    for (const dbId of this.info.databases) await this.discardDatabase(dbId);
    await this.finish();
    return true;
  }

  private async finish(): Promise<void> {
    this.finished = true;
    await this.host.saveDraftInfo(this.info.id, null);
  }
}
