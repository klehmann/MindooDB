/**
 * The access-control verdicts for the entries of one document
 * (docs/accesscontrol.md §10): entries are judged one after the other in
 * trusted-time order, and an entry is quarantined when its author or witness
 * receipt is not trusted, when it violates a rule, or when it causally depends
 * on a quarantined entry. What is left is the set the document is built from.
 *
 * The one implementation of these rules: document materialization
 * (BaseMindooDB.materializeWithAccessControl) and the history index
 * (docs/history-index.md) both use it.
 *
 * With `content: "assume-valid"` nothing is decrypted. That is enough while no
 * content (Tier 2) rule applies: then only the signature and the decoding of
 * the payloads remain unchecked, and the caller has to check them (the history
 * index does so in its workers). Whenever a verdict would depend on them,
 * {@link DocumentVerdictFold.needsContent} is set and the document must be
 * judged again with `content: "check"`.
 */
import type * as AutomergeTypes from "@automerge/automerge/slim";
import { Automerge } from "../automerge-adapter";
import type { Logger } from "../logging";
import { isProvisional } from "../storeEntryTime";
import type { MindooDocPayload, StoreEntry, StoreEntryMetadata } from "../types";
import type { QuarantineRecord } from "./materializationGuard";
import { Ed25519WitnessProvider } from "./timestamp/Ed25519WitnessProvider";
import type { TimestampVerifier } from "./timestamp/TimestampProvider";
import type { AccessDecision, RuleType } from "./types";

/** The directory methods a fold asks. */
export interface VerdictDirectory {
  evaluateClientAccess(input: {
    op: RuleType;
    dbid: string;
    signingKey: string;
    trustedTime: number;
    isAuthor: boolean;
    beforeDoc: Record<string, unknown> | null;
    afterDoc: Record<string, unknown> | null;
  }): Promise<AccessDecision>;
  getTrustedWitnessKeysAt?(T: number): Promise<Set<string>>;
  isSamePerson?(input: {
    creatorSigningKey: string;
    signerSigningKey: string;
    creatorTrustedTime: number;
    signerTrustedTime: number;
  }): Promise<boolean>;
}

/** What a fold needs of its database. */
export interface VerdictFoldHost {
  readonly dbid: string;
  readonly logger: Logger;
  readonly subtle: SubtleCrypto;
  readonly directory: VerdictDirectory;
  now(): number;
  /** The author's verify key when the directory trusts it at `trustedTime`, else `null`. */
  trustedAuthorKey(publicKey: string, trustedTime: number): Promise<CryptoKey | null>;
  /** The verify key of an entry a guest ticket wrote, or `null` when it is none. */
  guestKey(entry: StoreEntry): Promise<CryptoKey | null>;
  verifySignature(key: CryptoKey, entry: StoreEntry): Promise<boolean>;
  decrypt(entry: StoreEntry): Promise<Uint8Array>;
  toJs(doc: AutomergeTypes.Doc<MindooDocPayload>): Record<string, unknown>;
  onUntrustedAuthor?(publicKey: string, docId: string): void;
  onAccepted?(entry: StoreEntry): void;
}

/**
 * Order in which the entries of a document are judged: witness time, or the
 * author's time while there is none (NOT the provisional `now`, which would
 * put all un-witnessed entries at one instant and lose their causal order).
 */
export function compareVerdictOrder(a: StoreEntryMetadata, b: StoreEntryMetadata): number {
  const left = a.receivedAt ?? a.createdAt;
  const right = b.receivedAt ?? b.createdAt;
  return left === right ? a.id.localeCompare(b.id) : left - right;
}

/** The trusted time an entry's author and rules are judged at (un-witnessed: the directory's head). */
export function verdictTime(meta: StoreEntryMetadata): number {
  return isProvisional(meta) ? Number.MAX_SAFE_INTEGER : (meta.receivedAt ?? meta.createdAt);
}

export class DocumentVerdictFold {
  /** Accepted entries, in verdict order. */
  readonly accepted: StoreEntryMetadata[] = [];
  /** One record per quarantined entry. */
  readonly records: QuarantineRecord[] = [];
  /** The document built from the accepted entries (`content: "check"` only). */
  doc: AutomergeTypes.Doc<MindooDocPayload> | null = null;
  /**
   * False once a verdict could not be reached (the directory or the receipt
   * check threw). Such an entry counts as quarantined for this pass, and the
   * result must not be kept.
   */
  cacheable = true;
  /**
   * Whether an author was matched by device key because the directory could
   * not say which person it belongs to.
   */
  authorshipUncertain = false;
  /** `content: "assume-valid"`: the verdicts depend on contents, judge again with `"check"`. */
  needsContent = false;

  private readonly quarantined = new Set<string>();
  private readonly verifier: TimestampVerifier;
  private readonly nowMs: number;
  private creator: { key: string; trustedTime: number } | null = null;

  constructor(
    private readonly host: VerdictFoldHost,
    private readonly docId: string,
    private readonly content: "check" | "assume-valid" = "check",
  ) {
    // One verifier per fold enforces per-witness `receivedAt` monotonicity
    // across the entries it accepts, in trusted-time order (§5.4). A
    // verify-only provider (no signer) routes receipts to the right scheme.
    this.verifier = new Ed25519WitnessProvider({ subtle: host.subtle }).createVerifier();
    this.nowMs = host.now();
  }

  private quarantine(meta: StoreEntryMetadata, reason: QuarantineRecord["reason"], detail: string): void {
    this.quarantined.add(meta.id);
    this.records.push({
      entryId: meta.id,
      docId: this.docId,
      dbid: this.host.dbid,
      entryType: meta.entryType,
      reason,
      detail,
      // Audit record: the entry's own (stable) time (receipt time if
      // witnessed, else author time), not the provisional head `now`.
      trustedTime: meta.receivedAt ?? meta.createdAt,
      recordedAt: this.host.now(),
    });
  }

  /**
   * Judge `metas`: lifecycle entries in {@link compareVerdictOrder}, all of
   * them after the entries judged before. Entries missing from `entries` are
   * left out. Throws when the author's trust cannot be looked up or a payload
   * cannot be decrypted.
   */
  async judge(metas: StoreEntryMetadata[], entries: Map<string, StoreEntry>): Promise<void> {
    const { host } = this;
    const { directory, dbid } = host;
    if (!this.creator) {
      const create = metas.find((m) => m.entryType === "doc_create");
      if (create?.createdByPublicKey) {
        this.creator = { key: create.createdByPublicKey, trustedTime: create.receivedAt ?? create.createdAt };
      }
    }

    for (const meta of metas) {
      const entry = entries.get(meta.id);
      if (!entry) continue;

      // Cascade: any quarantined dependency taints this entry (§10).
      if (meta.dependencyIds.some((dep) => this.quarantined.has(dep))) {
        this.quarantine(meta, "cascade_dependent", "causally depends on a quarantined entry");
        continue;
      }

      // Verify the author signature over the encrypted payload. Trust the
      // signing key at the entry's trusted time (not HEAD) so a later revoke
      // does not rewrite history.
      const trustedTime = verdictTime(meta);
      const authorKey = await host.trustedAuthorKey(entry.createdByPublicKey, trustedTime);
      // A delivery by a guest ticket (docs/accesscontrol.md §6.14) is not
      // signed by a grant key; the tenant's entry check knows its shape.
      const verifyKey = authorKey ?? (await host.guestKey(entry));
      if (!verifyKey) {
        // Author key not (yet) trusted by the directory. The host remembers it
        // so a later grantaccess sync can re-materialize the document.
        host.onUntrustedAuthor?.(entry.createdByPublicKey, this.docId);
        this.quarantine(meta, "invalid_signature", "author key not trusted by directory");
        continue;
      }
      if (this.content === "check" && !(await host.verifySignature(verifyKey, entry))) {
        this.quarantine(meta, "invalid_signature", "signature verification failed");
        continue;
      }

      // Validate the witness receipt, if any (§5.4): a present receipt must come
      // from a currently-trusted witness, carry a valid signature, and respect
      // per-witness monotonicity and the future-time bound. Entries with no
      // receipt are local/not-yet-witnessed and pass this check.
      if (directory.getTrustedWitnessKeysAt && (meta.receivedAt !== undefined || meta.receivedByPublicKey)) {
        try {
          const receipt = await this.verifier.validate(meta, {
            dbid,
            trustedWitnessKeys: await directory.getTrustedWitnessKeysAt(meta.receivedAt ?? meta.createdAt),
            nowMs: this.nowMs,
          });
          if (!receipt.ok) {
            this.quarantine(meta, "invalid_witness_receipt", receipt.reason ?? "invalid witness receipt");
            continue;
          }
        } catch (error) {
          // Fail closed (audit finding #2): a malformed receipt or adapter bug
          // must NOT bypass the witness check. Quarantine this entry for now and
          // mark the result non-cacheable so a later load retries once the
          // verifier is healthy again.
          host.logger.warn(`[ACL] receipt validation failed for ${meta.id}, quarantining (will retry): ${error}`);
          this.cacheable = false;
          this.quarantine(meta, "directory_unavailable", `witness receipt validation error: ${error}`);
          continue;
        }
      }

      const isGenesis = this.accepted.length === 0;
      if (isGenesis && meta.entryType !== "doc_create") {
        // Not a valid document start (mirrors the fast path); skip. With an
        // unchecked signature it might have to be quarantined instead, which
        // would taint its dependents.
        if (this.content === "assume-valid") this.needsContent = true;
        continue;
      }
      // Op-type defense in depth (§10): a doc_create must be a genesis change.
      if (meta.entryType === "doc_create" && !isGenesis) {
        this.quarantine(meta, "op_type_mismatch", "signed doc_create but not a genesis change");
        continue;
      }

      let afterDoc: AutomergeTypes.Doc<MindooDocPayload> | null = null;
      let before: Record<string, unknown> | null = null;
      let after: Record<string, unknown> | null = null;
      if (this.content === "check") {
        // Decrypt and compute the candidate (after) state.
        const decrypted = await host.decrypt(entry);
        const baseDoc = this.doc ?? Automerge.init<MindooDocPayload>();
        try {
          afterDoc = Automerge.loadIncremental(Automerge.clone(baseDoc), decrypted);
        } catch (error) {
          this.quarantine(meta, "op_type_mismatch", `failed to decode change: ${error}`);
          continue;
        }
        before = this.doc ? host.toJs(this.doc) : null;
        after = host.toJs(afterDoc);
      }

      let decision: AccessDecision;
      try {
        decision = await directory.evaluateClientAccess({
          op: meta.entryType as RuleType,
          dbid,
          signingKey: entry.createdByPublicKey,
          trustedTime,
          isAuthor: await this.isAuthor(entry.createdByPublicKey, trustedTime),
          beforeDoc: before,
          afterDoc: after,
        });
      } catch (error) {
        // Fail closed (audit finding #2): a transient directory error must not
        // silently materialize an entry the policy might reject. Quarantine it
        // for this pass and mark the result non-cacheable so the next load
        // retries and self-heals once the directory is reachable again.
        host.logger.warn(`[ACL] evaluation failed for ${meta.id}, quarantining (will retry): ${error}`);
        this.cacheable = false;
        this.quarantine(meta, "directory_unavailable", `directory unavailable during evaluation: ${error}`);
        continue;
      }
      if (!decision.allowed) {
        // A payload that does not decrypt or decode is reported differently
        // (or fails the load), so an unchecked one may not be denied here.
        if (this.content === "assume-valid") this.needsContent = true;
        this.quarantine(meta, decision.tier === "tier2" ? "tier2_denied" : "tier1_recheck_denied", decision.reason);
        continue;
      }

      this.doc = afterDoc;
      this.accepted.push(meta);
      host.onAccepted?.(entry);
    }
  }

  /** Whether the signer is the person who created the document (`$author`, §6.3). */
  private async isAuthor(signerKey: string, signerTrustedTime: number): Promise<boolean> {
    if (!this.creator) return false;
    const { directory } = this.host;
    if (!directory.isSamePerson) return signerKey === this.creator.key;
    try {
      return await directory.isSamePerson({
        creatorSigningKey: this.creator.key,
        signerSigningKey: signerKey,
        creatorTrustedTime: this.creator.trustedTime,
        signerTrustedTime,
      });
    } catch (error) {
      this.host.logger.debug(`[ACL] grant-level $author resolution failed during materialization: ${error}`);
      this.authorshipUncertain = true;
      return signerKey === this.creator.key;
    }
  }
}
