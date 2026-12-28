/**
 * Peer-device records: how one device advertises its Iroh endpoint id to the
 * other members of a tenant.
 *
 * A device publishes one `dev_<fingerprint>` document into `userdirectory`,
 * encrypted with the tenant `default` key. That placement is deliberate:
 *
 * - **`userdirectory`, not `grantaccess`.** Every member already replicates
 *   `userdirectory`, and a device can write its own record there without an
 *   administrator approving anything.
 * - **`default`, not `$publicinfos`.** The hoster holds the `$publicinfos`
 *   key, and who talks to whom over Iroh is none of the hoster's business.
 *   `default` keeps the record readable for every tenant member and opaque to
 *   the server.
 * - **`dev_` prefix.** That makes it a *personal document* (see
 *   {@link PERSONAL_DOC_ID_PREFIXES}), so the write invariant lets its creator
 *   — and only its creator — change and delete it.
 *
 * ## Why records must be verified on read
 *
 * Any tenant member can write a `dev_` document holding any endpoint id they
 * like. The doc id and payload are therefore claims, not facts.
 * {@link verifyPeerDeviceRecord} only accepts a record when all three hold:
 *
 * 1. the doc id starts with the fingerprint of the `signingPublicKey` in the
 *    payload,
 * 2. the `doc_create` entry was signed by exactly that key, and
 * 3. that key is an active (non-revoked) grant in the tenant.
 *
 * Together these mean a record can only be published by the device that owns
 * the signing key it names, so nobody can put their own endpoint id under
 * someone else's device.
 *
 * ## When somebody else has taken the id
 *
 * Servers refuse a record that another key signed ({@link
 * mayCreatePeerDeviceDoc}), but an older server may have accepted one. It
 * fails step 2 and impersonates nobody. The device then writes its record
 * under `dev_<fingerprint>_<random>`, which counts just the same.
 */

import { DEFAULT_TENANT_KEY_ID } from "../types";
import type { MindooDB, MindooDoc, SigningKeyPair } from "../types";
import { fingerprintPublicKeyPem, normalizePublicKeyPem } from "../userkeys/fingerprint";
import { generateObjectId } from "../utils/idGeneration";

export const PEER_DEVICE_DOC_ID_PREFIX = "dev_";
export const PEER_DEVICE_FORM = "userdirectory";
export const PEER_DEVICE_TYPE = "peerdevice";
export const PEER_DEVICE_SCHEMA_VERSION = 1;

/** Payload of a `dev_` document. Encrypted with {@link DEFAULT_TENANT_KEY_ID}. */
export interface PeerDeviceDocumentPayload {
  form: typeof PEER_DEVICE_FORM;
  type: typeof PEER_DEVICE_TYPE;
  schemaVersion: number;
  /**
   * 64-char lowercase hex Iroh endpoint id of this device. Peers dial this
   * directly; the pkarr address lookup resolves the current relay, so the
   * value stays valid when the device changes networks.
   */
  irohEndpointId: string;
  /**
   * Signing public key (PEM) of the device that owns this record. The whole
   * verification chain hangs off this field.
   */
  signingPublicKey: string;
  /** Human label shown in the peer picker, e.g. "Laptop (office)". */
  label?: string;
  updatedAt: number;
}

/** A record that passed {@link verifyPeerDeviceRecord}. */
export interface PeerDeviceRecord {
  docId: string;
  irohEndpointId: string;
  signingPublicKey: string;
  /** Fingerprint of {@link signingPublicKey}, colon-separated hex. */
  signingKeyFingerprint: string;
  label?: string;
  updatedAt: number;
}

/** The directory calls a peer-device record needs to verify a claim. */
export interface PeerDeviceDirectory {
  /** True when the key belongs to an active, non-revoked grant. */
  validatePublicSigningKey(publicKey: string, opts?: { forceRefresh?: boolean }): Promise<boolean>;
}

/**
 * Deterministic document id for a device, derived from its signing key
 * fingerprint.
 *
 * Deterministic so a device republishing after a reload updates its record
 * instead of accumulating a new one per session. Colons are stripped because
 * custom ids must match `^[a-z][a-z0-9_]*$` (`CUSTOM_DOC_ID_REGEX`).
 */
export function peerDeviceDocumentId(signingKeyFingerprint: string): string {
  return `${PEER_DEVICE_DOC_ID_PREFIX}${signingKeyFingerprint.replace(/:/g, "").toLowerCase()}`;
}

export function isPeerDeviceDocId(docId: string): boolean {
  return docId.startsWith(PEER_DEVICE_DOC_ID_PREFIX);
}

/** Whether `docId` is one of those the device with this fingerprint may use. */
function belongsToFingerprint(docId: string, signingKeyFingerprint: string): boolean {
  const own = peerDeviceDocumentId(signingKeyFingerprint);
  return docId === own || docId.startsWith(`${own}_`);
}

/**
 * Whether the key may sign the `doc_create` of this `userdirectory` document:
 * a peer-device record is only created by the device it is named after. True
 * for all other documents. Id and signer are readable for a server.
 */
export async function mayCreatePeerDeviceDoc(
  docId: string,
  signingPublicKey: string,
  subtle: SubtleCrypto,
): Promise<boolean> {
  return (
    !isPeerDeviceDocId(docId) ||
    belongsToFingerprint(docId, await fingerprintPublicKeyPem(signingPublicKey, subtle))
  );
}

/** The ids of the records this device has made itself, and whether another key made one with the usual id. */
async function findOwnRecords(
  db: MindooDB,
  signingPublicKey: string,
  usualId: string,
): Promise<{ own: string[]; isTaken: boolean }> {
  const own: string[] = [];
  let isTaken = false;
  const ids = new Set([usualId, ...(await db.getAllDocumentIds({ idPrefix: usualId }))]);
  for (const docId of ids) {
    const creator = await resolveCreateSigner(db, docId);
    if (creator && normalizePublicKeyPem(creator) === normalizePublicKeyPem(signingPublicKey)) {
      own.push(docId);
    } else if (creator && docId === usualId) {
      isTaken = true;
    }
  }
  return { own, isTaken };
}

/**
 * Publish (or refresh) this device's record.
 *
 * Idempotent: the id is derived from the device's own signing key, so calling
 * this on every unlock keeps one record per device and updates the endpoint id
 * and label in place.
 *
 * Note this does *not* pass `assumeUniqueId`. The id is deterministic rather
 * than random, so two replicas creating it concurrently must share Automerge
 * ancestry in order to converge instead of forking. That code path also
 * forbids `initialValues`, which is why the payload is written with a
 * follow-up `changeDoc` — the same call that refreshes an existing record.
 */
export async function publishPeerDeviceRecord(input: {
  db: MindooDB;
  /** Signing public key (PEM) of this device — must match the signing identity writing the document. */
  signingPublicKey: string;
  irohEndpointId: string;
  label?: string;
  subtle: SubtleCrypto;
  signingKeyPair?: SigningKeyPair;
  signingKeyPassword?: string;
}): Promise<MindooDoc> {
  const fingerprint = await fingerprintPublicKeyPem(input.signingPublicKey, input.subtle);
  const usualId = peerDeviceDocumentId(fingerprint);
  const { own, isTaken } = await findOwnRecords(input.db, input.signingPublicKey, usualId);
  const docId = own[0] ?? (isTaken ? `${usualId}_${generateObjectId()}` : usualId);
  const doc =
    (await input.db.getDocument(docId).catch(() => null)) ??
    (await input.db.createDocument({
      id: docId,
      decryptionKeyId: DEFAULT_TENANT_KEY_ID,
      signingKeyPair: input.signingKeyPair,
      signingKeyPassword: input.signingKeyPassword,
    }));

  const label = input.label ?? "";
  const current = doc.getData() as unknown as Partial<PeerDeviceDocumentPayload>;
  const unchanged =
    current.type === PEER_DEVICE_TYPE &&
    current.schemaVersion === PEER_DEVICE_SCHEMA_VERSION &&
    current.irohEndpointId === input.irohEndpointId &&
    current.signingPublicKey === input.signingPublicKey &&
    (current.label ?? "") === label;

  // Callers republish on every unlock and after every `userdirectory` sync.
  // Rewriting `updatedAt` unconditionally would append an entry each time,
  // and since that entry syncs and triggers the next refresh, the two halves
  // would keep feeding each other. Only a real change is worth a write.
  if (unchanged) {
    return doc;
  }

  await input.db.changeDoc(doc, (editable) => {
    const data = editable.getData() as unknown as Record<string, unknown>;
    data.form = PEER_DEVICE_FORM;
    data.type = PEER_DEVICE_TYPE;
    data.schemaVersion = PEER_DEVICE_SCHEMA_VERSION;
    data.irohEndpointId = input.irohEndpointId;
    data.signingPublicKey = input.signingPublicKey;
    data.label = label;
    data.updatedAt = Date.now();
  });
  return doc;
}

/** Withdraw this device's record, e.g. when signing out of the tenant. */
export async function removePeerDeviceRecord(input: {
  db: MindooDB;
  signingPublicKey: string;
  subtle: SubtleCrypto;
}): Promise<void> {
  const fingerprint = await fingerprintPublicKeyPem(input.signingPublicKey, input.subtle);
  const { own } = await findOwnRecords(
    input.db,
    input.signingPublicKey,
    peerDeviceDocumentId(fingerprint),
  );
  for (const docId of own) {
    await input.db.deleteDocument(docId).catch(() => {
      // Already gone.
    });
  }
}

/**
 * Check one record's claim. Returns the verified record, or `null` when any
 * step of the chain described in the module docs fails.
 */
export async function verifyPeerDeviceRecord(input: {
  db: MindooDB;
  directory: PeerDeviceDirectory;
  doc: MindooDoc;
  subtle: SubtleCrypto;
}): Promise<PeerDeviceRecord | null> {
  const docId = input.doc.getId();
  const data = input.doc.getData() as unknown as Partial<PeerDeviceDocumentPayload>;
  const signingPublicKey = typeof data.signingPublicKey === "string" ? data.signingPublicKey : "";
  const irohEndpointId =
    typeof data.irohEndpointId === "string" ? data.irohEndpointId.trim().toLowerCase() : "";
  if (data.type !== PEER_DEVICE_TYPE || !signingPublicKey || !/^[0-9a-f]{64}$/.test(irohEndpointId)) {
    return null;
  }

  // 1. The id must start with the fingerprint of the key the payload names, so a
  //    record cannot sit under a device id it does not belong to.
  const fingerprint = await fingerprintPublicKeyPem(signingPublicKey, input.subtle);
  if (!belongsToFingerprint(docId, fingerprint)) {
    return null;
  }

  // 2. That key must be the one that actually created the document. Without
  //    this, any member could publish a record naming someone else's key.
  const creatorKey = await resolveCreateSigner(input.db, docId);
  if (!creatorKey || normalizePublicKeyPem(creatorKey) !== normalizePublicKeyPem(signingPublicKey)) {
    return null;
  }

  // 3. And it must still be a live grant, so revoked devices drop out.
  if (!(await input.directory.validatePublicSigningKey(signingPublicKey).catch(() => false))) {
    return null;
  }

  return {
    docId,
    irohEndpointId,
    signingPublicKey,
    signingKeyFingerprint: fingerprint,
    label: typeof data.label === "string" && data.label ? data.label : undefined,
    updatedAt: typeof data.updatedAt === "number" ? data.updatedAt : 0,
  };
}

/**
 * Every verified peer-device record in this `userdirectory` replica.
 *
 * Requires the tenant `default` key to be unlocked; records that cannot be
 * decrypted are simply absent. Unverifiable records are skipped silently —
 * they are the expected shape of an attack, not an error to surface.
 */
export async function listPeerDeviceRecords(input: {
  db: MindooDB;
  directory: PeerDeviceDirectory;
  subtle: SubtleCrypto;
  /** Endpoint id of the local device, excluded from the result. */
  excludeEndpointId?: string;
}): Promise<PeerDeviceRecord[]> {
  // `idPrefix` matching is boundary-aware: "dev" matches `dev_…`, not `device…`.
  const docIds = await input.db.getAllDocumentIds({ idPrefix: "dev" });
  const records: PeerDeviceRecord[] = [];
  for (const docId of docIds) {
    if (!isPeerDeviceDocId(docId)) {
      continue;
    }
    const doc = await input.db.getDocument(docId).catch(() => null);
    if (!doc) {
      continue;
    }
    const record = await verifyPeerDeviceRecord({
      db: input.db,
      directory: input.directory,
      doc,
      subtle: input.subtle,
    });
    if (record && record.irohEndpointId !== input.excludeEndpointId) {
      records.push(record);
    }
  }
  return records;
}

/** Signing key that wrote the `doc_create` entry, or null when it is not here yet. */
async function resolveCreateSigner(db: MindooDB, docId: string): Promise<string | null> {
  try {
    // History is ordered causally, so `doc_create` is on the first page.
    const page = await db.getDocumentHistoryPage(docId, { limit: 10 });
    const create = page.entries.find((entry) => entry.entryType === "doc_create");
    return create?.changeCreatedByPublicKey ?? null;
  } catch {
    return null;
  }
}
