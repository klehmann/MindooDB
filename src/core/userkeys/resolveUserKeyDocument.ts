import type { MindooDB, MindooDoc, MindooTenantDirectory, StoreEntryMetadata } from "../types";
import { userKeyDocumentId, type UserKeyDocumentPayload } from "./types";
import { validateUserKeyDocument } from "./validateUserKeyDocument";
import { filterValidGenerations, loadGenerationHistory } from "./generationValidity";
import { isSealedKeyId } from "./sealedTypes";
import { Ed25519WitnessProvider } from "../accesscontrol/timestamp/Ed25519WitnessProvider";
import { semanticNow } from "../utils/timeSource";

export interface ResolveUserKeyDocumentInput {
  db: MindooDB;
  directory: MindooTenantDirectory;
  username: string;
  usernameHashCandidates: string[];
  grantDocIds: string[];
  adminPublicKey?: string;
}

export interface ResolvedUserKeyDocument {
  doc: MindooDoc;
  /**
   * The document with only the generations that count (docs/userkeys.md
   * §9.3). Use this to decide what is current.
   */
  payload: UserKeyDocumentPayload;
  /** The document as stored, including generations that do not count. */
  rawPayload: UserKeyDocumentPayload;
  /** Epochs present in the document that do not count. */
  rejectedEpochs: string[];
}

/**
 * §5.1 lookup: canonical `userkey_<grantDocId>` first, then a scan over
 * `username_hash`. Invalid squatters are ignored. Ties break by highest
 * epoch, then lowest fingerprint (byte-deterministic).
 */
export async function resolveUserKeyDocument(
  input: ResolveUserKeyDocumentInput,
): Promise<ResolvedUserKeyDocument | null> {
  const valid: ResolvedUserKeyDocument[] = [];

  for (const grantDocId of input.grantDocIds) {
    const canonicalId = userKeyDocumentId(grantDocId);
    try {
      const doc = await input.db.getDocument(canonicalId);
      if (doc.isDeleted()) continue;
      const resolved = await validateLoaded(doc, input);
      if (resolved) valid.push(resolved);
    } catch {
      // missing or unreadable
    }
  }

  if (valid.length === 0) {
    const ids = await input.db.getAllDocumentIds();
    for (const id of ids) {
      if (valid.some((v) => v.doc.getId() === id)) continue;
      try {
        // User-Key documents are never sealed. Loading a sealed document needs
        // the User-Key, whose lookup lands here again and waited for its own
        // load (Mindoo Mail hung at "Loading…" when the canonical document
        // failed validation).
        const create = await createEntryMeta(input.db, id);
        if (!create || isSealedKeyId(create.decryptionKeyId)) continue;
        const doc = await input.db.getDocument(id);
        if (doc.isDeleted()) continue;
        const resolved = await validateLoaded(doc, input);
        if (resolved) valid.push(resolved);
      } catch {
        // skip
      }
    }
  }

  if (valid.length === 0) return null;
  valid.sort(compareResolved);
  return valid[0];
}

async function validateLoaded(
  doc: MindooDoc,
  input: ResolveUserKeyDocumentInput,
): Promise<ResolvedUserKeyDocument | null> {
  const create = await createEntryMeta(input.db, doc.getId());
  if (!create) return null;
  const payload = await validateUserKeyDocument({
    payload: doc.getData(),
    signerKey: create.createdByPublicKey,
    usernameHashCandidates: input.usernameHashCandidates,
    directory: input.directory,
    adminPublicKey: input.adminPublicKey,
    createEntry: { meta: create, dbid: input.db.getStore().getId() },
    witnessedAt: await provenReceiptTime(create, input),
  });
  if (!payload) return null;
  return applyGenerationValidity(doc, payload, input);
}

/**
 * Drop generations nobody may rely on (docs/userkeys.md §9.3). Exported so
 * callers that already hold a validated payload use the same rule.
 */
export async function applyGenerationValidity(
  doc: MindooDoc,
  payload: UserKeyDocumentPayload,
  input: { db: MindooDB; directory: MindooTenantDirectory },
): Promise<ResolvedUserKeyDocument> {
  const directory = input.directory;
  const selfGrant =
    typeof directory.getDeviceSelfGrantForUsernameHash === "function"
      ? await directory.getDeviceSelfGrantForUsernameHash(payload.username_hash)
      : null;
  const tenantCutoff =
    typeof directory.getRequireUserKeyGenerationSignatureSince === "function"
      ? await directory.getRequireUserKeyGenerationSignatureSince()
      : undefined;
  const cutoffs = [tenantCutoff, selfGrant?.grantedAt].filter(
    (t): t is number => typeof t === "number" && Number.isFinite(t),
  );
  const history = await loadGenerationHistory(input.db, doc.getId());
  const filtered = await filterValidGenerations({
    payload,
    history,
    crypto: input.db.getTenant().getCryptoAdapter(),
    policy: {
      usernameHash: payload.username_hash,
      cutoff: cutoffs.length > 0 ? Math.min(...cutoffs) : undefined,
      selfGrant: selfGrant
        ? { signingPublicKey: selfGrant.signingPublicKey, revokedAt: selfGrant.revokedAt }
        : null,
    },
  });
  if (filtered.rejectedEpochs.length > 0) {
    console.warn("[userkeys] ignoring User-Key generations that do not count", {
      docId: doc.getId(),
      rejectedEpochs: filtered.rejectedEpochs,
    });
  }
  return {
    doc,
    payload: filtered.payload,
    rawPayload: payload,
    rejectedEpochs: filtered.rejectedEpochs,
  };
}

/**
 * The entry's witness time, when a witness trusted at that time vouches for it.
 * Anything else proves nothing: a revoked device could name an earlier time.
 */
async function provenReceiptTime(
  entry: StoreEntryMetadata,
  input: { db: MindooDB; directory: MindooTenantDirectory },
): Promise<number | undefined> {
  if (entry.receivedAt === undefined || typeof input.directory.getTrustedWitnessKeysAt !== "function") {
    return undefined;
  }
  const receipt = await new Ed25519WitnessProvider({
    subtle: input.db.getTenant().getCryptoAdapter().getSubtle(),
  })
    .createVerifier()
    .validate(entry, {
      dbid: input.db.getStore().getId(),
      trustedWitnessKeys: await input.directory.getTrustedWitnessKeysAt(entry.receivedAt),
      nowMs: semanticNow(),
    });
  return receipt.ok ? entry.receivedAt : undefined;
}

async function createEntryMeta(db: MindooDB, docId: string): Promise<StoreEntryMetadata | null> {
  const store = db.getStore();
  const metas = await store.findNewEntriesForDoc([], docId);
  return metas.find((m) => m.entryType === "doc_create") ?? null;
}

function compareResolved(a: ResolvedUserKeyDocument, b: ResolvedUserKeyDocument): number {
  const epochA = maxEpoch(a.payload);
  const epochB = maxEpoch(b.payload);
  if (epochA !== epochB) return epochB > epochA ? 1 : -1;
  const fpA = currentFingerprint(a.payload);
  const fpB = currentFingerprint(b.payload);
  if (fpA !== fpB) return fpA < fpB ? -1 : 1;
  return a.doc.getId() < b.doc.getId() ? -1 : 1;
}

function maxEpoch(payload: UserKeyDocumentPayload): bigint {
  const epochs = Object.keys(payload.userKeys ?? {}).filter((k) => /^\d+$/.test(k));
  if (epochs.length === 0) return 0n;
  return epochs.reduce((acc, k) => {
    const n = BigInt(k);
    return n > acc ? n : acc;
  }, 0n);
}

function currentFingerprint(payload: UserKeyDocumentPayload): string {
  const epochs = Object.keys(payload.userKeys ?? {}).filter((k) => /^\d+$/.test(k));
  if (epochs.length === 0) return "";
  const current = epochs.reduce((a, b) => (BigInt(a) > BigInt(b) ? a : b));
  return payload.userKeys[current]?.fingerprint ?? "";
}
