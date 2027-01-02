/**
 * An administrator key in parts on the devices of one person
 * (docs/userkeys.md §13). Reached through the tenant:
 * `tenant.shareAdminKey`, `listSharedAdminKeys`, `requestAdminKeyPart`, …
 *
 * What the devices need of it lives in `userdirectory` as personal documents
 * sealed to their owner, with the prefix every server already knows from the
 * roamed workspace (`wks_`, docs/userkeys.md §7.6) and a `type` of their own:
 *
 * - `adminkey`: the administrator identity, encrypted with the secret
 * - `adminpart`: the part of one device, sealed for that device's own key
 * - `adminrequest`: one device asks the others to open the key
 * - `adminanswer`: another device's part, sealed for a one-time key that only
 *   the memory of the asking device holds — or a refusal
 *
 * Entries stay in the history after a document is deleted. That is why a
 * device never gets more than one part of a secret, and why answers are
 * encrypted for a one-time key: a stolen device must not find two parts.
 */
import type { BaseMindooTenant } from "../BaseMindooTenant";
import { decryptPrivateKey, encryptPrivateKey } from "../crypto/privateKeyEncryption";
import { RSAEncryption } from "../crypto/RSAEncryption";
import { entryTrustedTime } from "../storeEntryTime";
import { USER_DIRECTORY_DB_ID, type MindooDB } from "../types";
import type { PrivateUserId } from "../userid";
import { fingerprintPublicKeyPem, normalizePublicKeyPem, spkiToPem } from "../userkeys/fingerprint";
import { USERKEY_FORM } from "../userkeys/types";
import type { UserKeyManager } from "../userkeys/UserKeyManager";
import {
  combineAdminKeyParts,
  createAdminEmergencyCode,
  generateAdminKeySecret,
  isAdminKeyPart,
  makeAdminKeyParts,
  type AdminKeyPart,
} from "./adminKeyParts";

export const SHARED_ADMIN_KEY_DOC_ID_PREFIX = "wks_";
/** How long a request waits for an answer. */
export const ADMIN_KEY_REQUEST_PATIENCE_MS = 10 * 60_000;

const KEY_TYPE = "adminkey";
const PART_TYPE = "adminpart";
const REQUEST_TYPE = "adminrequest";
const ANSWER_TYPE = "adminanswer";
const SCHEMA_VERSION = 1;
/** x-coordinates for devices. 1 and 2 are Haven's first device, 250 and 251 the emergency code. */
const FIRST_DEVICE_X = 3;
const LAST_DEVICE_X = 249;
const MAX_REASON_LENGTH = 500;

export type SharedAdminKeyErrorCode =
  | "no-user-key"
  | "unknown-key"
  | "unknown-device"
  | "wrong-secret"
  | "no-part"
  | "no-request"
  | "too-many-devices"
  /** `share` without `devices`, and a device that was removed since had added some of them. */
  | "doubtful-devices";

export class SharedAdminKeyError extends Error {
  constructor(
    readonly code: SharedAdminKeyErrorCode,
    message: string,
    /** The devices in question, for `doubtful-devices`. */
    readonly devices: Array<{ fingerprint: string; label: string }> = [],
  ) {
    super(message);
    this.name = "SharedAdminKeyError";
  }
}

/** An administrator whose key this person's devices hold in parts. */
export interface SharedAdminKey {
  docId: string;
  /** The administrator identity, encrypted with the shared secret as its password. */
  admin: PrivateUserId;
  createdAt: number;
}

export interface ShareAdminKeyInput {
  admin: PrivateUserId;
  adminPassword: string;
  /**
   * `adminPassword` already is a secret as {@link generateAdminKeySecret}
   * makes them, and parts of it exist (MindooDB Haven makes them before there
   * is a second device). Keep it, so they and the emergency code stay valid.
   */
  keepSecret?: boolean;
  /**
   * Encryption-key fingerprints of the own devices that get a part. Default:
   * every own device that holds the User-Key, without rescue devices. It
   * fails with `doubtful-devices` if a device that was removed since had added
   * some of them: a thief may have, so the person has to choose.
   */
  devices?: string[];
}

export interface ShareAdminKeyResult extends SharedAdminKey {
  /** Opens {@link SharedAdminKey.admin}. Keep it in memory at most. */
  secret: string;
  /** To print: opens the key together with any device of the person. It cannot be shown again. */
  emergencyCode: string;
  holders: AdminKeyPartHolder[];
}

export interface AdminKeyPartHolder {
  docId: string;
  /** Fingerprint of the device's encryption key. */
  fingerprint: string;
  label: string;
  x: number;
}

/** Another device of this person wants to act as administrator. */
export interface AdminKeyPartRequest {
  id: string;
  /** Document id of the {@link SharedAdminKey}. */
  sharedKey: string;
  /** Label of the asking device. */
  device: string;
  /** What for, as the asking device says. */
  reason: string;
  createdAt: number;
}

/** What this device asked. Keep it in memory: only its private key reads the answer. */
export interface PendingAdminKeyRequest {
  id: string;
  sharedKey: string;
  createdAt: number;
  privateKey: CryptoKey;
}

export type AdminKeyPartAnswer =
  | { state: "waiting" }
  | { state: "refused" }
  /** Nobody answered in time, or the key was shared anew. */
  | { state: "expired" }
  | { state: "allowed"; part: AdminKeyPart };

type OwnDevice = Awaited<ReturnType<UserKeyManager["listOwnDevicesHoldingUserKey"]>>[number];

interface OwnDoc {
  id: string;
  data: Record<string, unknown>;
  /** Signing key of the device that created it. */
  createdBy: string;
}

const text = (value: unknown): string => (typeof value === "string" ? value : "");
const time = (value: unknown): number => (typeof value === "number" ? value : 0);

export class SharedAdminKeyManager {
  constructor(
    private readonly tenant: BaseMindooTenant,
    private readonly userKeys: UserKeyManager,
  ) {}

  /** Not made in the constructor: the tenant has no crypto adapter yet when it makes this. */
  private get rsa(): RSAEncryption {
    return new RSAEncryption(this.tenant.getCryptoAdapter());
  }

  private async userDirectory(): Promise<MindooDB> {
    return this.tenant.openDB(USER_DIRECTORY_DB_ID);
  }

  private fingerprint(publicKey: string): Promise<string> {
    return fingerprintPublicKeyPem(publicKey, this.tenant.getCryptoAdapter().getSubtle());
  }

  private async ownFingerprint(): Promise<string> {
    return this.fingerprint((await this.tenant.getCurrentUserId()).userEncryptionPublicKey);
  }

  private async write(type: string, fields: Record<string, unknown>): Promise<string> {
    if (!(await this.userKeys.resolveOwnUserKeyDocument())) {
      throw new SharedAdminKeyError("no-user-key", "This person has no published User-Key yet.");
    }
    const db = await this.userDirectory();
    const doc = await db.createDocument({
      idPrefix: SHARED_ADMIN_KEY_DOC_ID_PREFIX.replace(/_$/, ""),
      recipients: [],
      initialValues: { ...fields, form: USERKEY_FORM, type, schemaVersion: SCHEMA_VERSION, createdAt: Date.now() },
    });
    return doc.getId();
  }

  /**
   * Readable documents of one type that a device of this person created,
   * newest first. Sealing says who may read a document, not who wrote it, so
   * the creator is checked. A device counts as it did when it wrote: the
   * person may have lost it since. A document that another device has changed
   * does not count: every device of the person may do that, and a stolen one
   * could put its own key into a request, so that the answer goes to it.
   */
  private async ownDocs(type: string): Promise<OwnDoc[]> {
    const db = await this.userDirectory();
    const directory = await this.tenant.openDirectory();
    const me = await this.tenant.getCurrentUserId();
    const now = Date.now();
    const out: OwnDoc[] = [];
    for (const id of await db.getAllDocumentIds()) {
      if (!id.startsWith(SHARED_ADMIN_KEY_DOC_ID_PREFIX)) continue;
      try {
        const doc = await db.getDocument(id);
        const data = doc.getData();
        if (doc.isDeleted() || data.form !== USERKEY_FORM || data.type !== type) continue;
        const entries = await db.getStore().findNewEntriesForDoc([], id);
        const create = entries.find((m) => m.entryType === "doc_create");
        const author = create && normalizePublicKeyPem(create.createdByPublicKey);
        if (
          create &&
          entries.every((m) => normalizePublicKeyPem(m.createdByPublicKey) === author) &&
          (await directory.isSamePerson!({
            creatorSigningKey: create.createdByPublicKey,
            creatorTrustedTime: entryTrustedTime(create, now),
            signerSigningKey: me.userSigningPublicKey,
            signerTrustedTime: Number.MAX_SAFE_INTEGER,
          }))
        ) {
          out.push({ id, data: JSON.parse(JSON.stringify(data)), createdBy: create.createdByPublicKey });
        }
      } catch {
        // unreadable for this device: not one of ours
      }
    }
    return out.sort((a, b) => time(b.data.createdAt) - time(a.data.createdAt) || (a.id < b.id ? -1 : 1));
  }

  private async delete(ids: string[]): Promise<void> {
    const db = await this.userDirectory();
    for (const id of ids) await db.deleteDocument(id);
  }

  /** The newest one for each administrator. */
  async list(): Promise<SharedAdminKey[]> {
    const out = new Map<string, SharedAdminKey>();
    for (const { id, data } of await this.ownDocs(KEY_TYPE)) {
      const admin = data.admin as PrivateUserId | undefined;
      const key = admin?.userSigningKeyPair?.publicKey;
      if (typeof key !== "string" || out.has(normalizePublicKeyPem(key))) continue;
      out.set(normalizePublicKeyPem(key), { docId: id, admin: admin!, createdAt: time(data.createdAt) });
    }
    return [...out.values()];
  }

  private async find(docId: string): Promise<SharedAdminKey> {
    const found = (await this.list()).find((shared) => shared.docId === docId);
    if (!found) throw new SharedAdminKeyError("unknown-key", "This administrator key is not shared, or was shared anew.");
    return found;
  }

  /** `admin` encrypted with `next` instead of `password`, without the keys of a person it may carry. */
  private async withPassword(admin: PrivateUserId, password: string, next: string): Promise<PrivateUserId> {
    const crypto = this.tenant.getCryptoAdapter();
    const change = async (key: PrivateUserId["userSigningKeyPair"], purpose: string) => {
      const open = new Uint8Array(await decryptPrivateKey(crypto, key.privateKey, password, purpose));
      try {
        return { publicKey: key.publicKey, privateKey: await encryptPrivateKey(crypto, open, next, purpose) };
      } finally {
        open.fill(0);
      }
    };
    return {
      username: admin.username,
      userSigningKeyPair: await change(admin.userSigningKeyPair, "signing"),
      userEncryptionKeyPair: await change(admin.userEncryptionKeyPair, "encryption"),
    };
  }

  private async checkSecret(admin: PrivateUserId, secret: string): Promise<void> {
    try {
      await decryptPrivateKey(this.tenant.getCryptoAdapter(), admin.userSigningKeyPair.privateKey, secret, "signing");
    } catch {
      throw new SharedAdminKeyError("wrong-secret", "The secret does not open the administrator identity.");
    }
  }

  /**
   * Those that a device added which is none of the person's any more, or that
   * was itself added like that. The author of the certificate document counts:
   * what the certificate says about its issuer is only a claim.
   */
  private async doubtful(devices: OwnDevice[], all: OwnDevice[]): Promise<OwnDevice[]> {
    const store = (await this.userDirectory()).getStore();
    const addedBy = new Map<string, string>();
    for (const { docId, certificate } of await this.userKeys.listOwnDeviceCertificates()) {
      const create = (await store.findNewEntriesForDoc([], docId)).find((m) => m.entryType === "doc_create");
      if (create) {
        addedBy.set(normalizePublicKeyPem(certificate.deviceSigningPublicKey), normalizePublicKeyPem(create.createdByPublicKey));
      }
    }
    const mine = new Set(all.map((device) => normalizePublicKeyPem(device.signingPublicKey)));
    const me = normalizePublicKeyPem((await this.tenant.getCurrentUserId()).userSigningPublicKey);
    return devices.filter((device) => {
      let at = normalizePublicKeyPem(device.signingPublicKey);
      const seen = new Set<string>();
      // It ends at this device, which the person has in hand: a rescue device may have added it that is withdrawn by now.
      for (let by = addedBy.get(at); at !== me && by && by !== at; by = addedBy.get(at)) {
        if (!mine.has(by) || seen.has(by)) return true;
        seen.add(by);
        at = by;
      }
      return false;
    });
  }

  async share(input: ShareAdminKeyInput): Promise<ShareAdminKeyResult> {
    const crypto = this.tenant.getCryptoAdapter();
    const all = await this.userKeys.listOwnDevicesHoldingUserKey();
    let devices = all;
    if (input.devices) {
      const unknown = input.devices.find((f) => devices.every((device) => device.fingerprint !== f));
      if (unknown) throw new SharedAdminKeyError("unknown-device", `No own device with the key ${unknown}.`);
      devices = devices.filter((device) => input.devices!.includes(device.fingerprint));
    } else {
      const rescue = new Set(
        (await this.tenant.listRescueDeviceSigningKeys()).map((r) => normalizePublicKeyPem(r.signingPublicKey)),
      );
      devices = devices.filter((device) => !rescue.has(normalizePublicKeyPem(device.signingPublicKey)));
      const doubtful = await this.doubtful(devices, all);
      if (doubtful.length > 0) {
        throw new SharedAdminKeyError(
          "doubtful-devices",
          `Added by a device that has been removed: ${doubtful.map((d) => d.label ?? d.fingerprint).join(", ")}. Say which devices get a part.`,
          doubtful.map((d) => ({ fingerprint: d.fingerprint, label: d.label ?? "" })),
        );
      }
    }
    if (input.keepSecret && !/^[0-9a-f]{64}$/.test(input.adminPassword)) {
      // One part reveals nothing only because the secret is random (§13.2).
      throw new SharedAdminKeyError("wrong-secret", "Only a generated secret can be kept, not a password.");
    }
    const secret = input.keepSecret ? input.adminPassword : generateAdminKeySecret(crypto);
    // A kept one stays byte for byte as it is: by that a device recognizes what its part belongs to.
    const admin = input.keepSecret
      ? {
          username: input.admin.username,
          userSigningKeyPair: input.admin.userSigningKeyPair,
          userEncryptionKeyPair: input.admin.userEncryptionKeyPair,
        }
      : await this.withPassword(input.admin, input.adminPassword, secret);
    await this.checkSecret(admin, secret);
    const signingKey = normalizePublicKeyPem(admin.userSigningKeyPair.publicKey);
    const earlier = new Set(
      (await this.ownDocs(KEY_TYPE))
        .filter(({ data }) => {
          const key = (data.admin as PrivateUserId | undefined)?.userSigningKeyPair?.publicKey;
          return typeof key === "string" && normalizePublicKeyPem(key) === signingKey;
        })
        .map(({ id }) => id),
    );

    const docId = await this.write(KEY_TYPE, { adminUsername: admin.username, admin });
    for (const device of devices) await this.writePart(docId, secret, device);

    // Not sooner: when something above fails, the earlier parts still work.
    for (const type of [PART_TYPE, REQUEST_TYPE, ANSWER_TYPE, KEY_TYPE]) {
      const docs = await this.ownDocs(type);
      await this.delete(docs.filter(({ id, data }) => earlier.has(id) || earlier.has(text(data.key))).map(({ id }) => id));
    }
    return {
      docId,
      admin,
      createdAt: (await this.find(docId)).createdAt,
      secret,
      emergencyCode: await createAdminEmergencyCode(crypto, admin.username, secret),
      holders: await this.listHolders(docId),
    };
  }

  async listHolders(docId: string): Promise<AdminKeyPartHolder[]> {
    const out = new Map<string, AdminKeyPartHolder>();
    // Oldest first: if there are two for one device, the first one counts.
    for (const { id, data } of (await this.ownDocs(PART_TYPE)).reverse()) {
      if (data.key !== docId || typeof data.device !== "string" || typeof data.x !== "number") continue;
      if (out.has(data.device)) continue;
      out.set(data.device, { docId: id, fingerprint: data.device, label: text(data.label), x: data.x });
    }
    return [...out.values()];
  }

  async givePart(docId: string, secret: string, deviceFingerprint: string): Promise<void> {
    await this.checkSecret((await this.find(docId)).admin, secret);
    const device = (await this.userKeys.listOwnDevicesHoldingUserKey()).find((d) => d.fingerprint === deviceFingerprint);
    if (!device) {
      throw new SharedAdminKeyError("unknown-device", `No own device with the key ${deviceFingerprint}.`);
    }
    await this.writePart(docId, secret, device);
  }

  /**
   * Publish the part this device already has of a secret that was kept
   * ({@link ShareAdminKeyInput.keepSecret}). Giving it another one would leave
   * two parts on one device, which open the key alone.
   */
  async saveOwnPart(docId: string, part: AdminKeyPart): Promise<void> {
    await this.find(docId);
    if (!isAdminKeyPart(part)) throw new SharedAdminKeyError("no-part", "The part is damaged.");
    const me = await this.ownFingerprint();
    if ((await this.listHolders(docId)).some((holder) => holder.fingerprint === me)) return;
    const device = (await this.userKeys.listOwnDevicesHoldingUserKey()).find((d) => d.fingerprint === me);
    if (!device) throw new SharedAdminKeyError("unknown-device", "This device does not hold the User-Key yet.");
    await this.writeSealedPart(docId, device, part);
  }

  private async writePart(
    docId: string,
    secret: string,
    device: { fingerprint: string; encryptionPublicKey: string; label?: string },
  ): Promise<void> {
    const holders = await this.listHolders(docId);
    if (holders.some((holder) => holder.fingerprint === device.fingerprint)) return;
    const crypto = this.tenant.getCryptoAdapter();
    // Derived, not random: two devices that do this at the same time write
    // the same part, so nobody ends up with two.
    const digest = await crypto.getSubtle().digest("SHA-256", new TextEncoder().encode(device.fingerprint));
    const start = new Uint8Array(digest)[0]!;
    const taken = new Set(holders.map((holder) => holder.x));
    let x: number | null = null;
    for (let i = 0; i < 256 && x === null; i++) {
      const candidate = (start + i) % 256;
      if (candidate >= FIRST_DEVICE_X && candidate <= LAST_DEVICE_X && !taken.has(candidate)) x = candidate;
    }
    if (x === null) throw new SharedAdminKeyError("too-many-devices", "Too many devices have a part.");
    const [part] = await makeAdminKeyParts(crypto, secret, [x]);
    await this.writeSealedPart(docId, device, part!);
  }

  private async writeSealedPart(
    docId: string,
    device: { fingerprint: string; encryptionPublicKey: string; label?: string },
    part: AdminKeyPart,
  ): Promise<void> {
    await this.write(PART_TYPE, {
      key: docId,
      device: device.fingerprint,
      label: device.label ?? "",
      x: part.x,
      sealed: await this.sealPart({ x: part.x, y: part.y }, device.encryptionPublicKey),
    });
  }

  private sealPart(part: AdminKeyPart, publicKey: string): Promise<string> {
    return this.rsa.encryptToBase64(new TextEncoder().encode(JSON.stringify(part)), publicKey);
  }

  private async openPart(sealed: string, privateKey: CryptoKey): Promise<AdminKeyPart> {
    const part: unknown = JSON.parse(new TextDecoder().decode(await this.rsa.decryptFromBase64(sealed, privateKey)));
    if (!isAdminKeyPart(part)) throw new SharedAdminKeyError("no-part", "The part is damaged.");
    return { x: part.x, y: part.y };
  }

  async ownPart(docId: string): Promise<AdminKeyPart | null> {
    const me = await this.ownFingerprint();
    const mine = (await this.ownDocs(PART_TYPE)).reverse().find(({ data }) => data.key === docId && data.device === me);
    const privateKey = mine && (await this.tenant.getEncryptionPrivateKeyForReconcile());
    return privateKey ? this.openPart(text(mine!.data.sealed), privateKey) : null;
  }

  async open(docId: string, otherPart: AdminKeyPart): Promise<string> {
    const { admin } = await this.find(docId);
    const own = await this.ownPart(docId);
    if (!own) throw new SharedAdminKeyError("no-part", "This device has no part of that administrator key.");
    const secret = combineAdminKeyParts([own, otherPart]);
    await this.checkSecret(admin, secret);
    return secret;
  }

  // ---- one device asks the others

  async request(docId: string, reason: string): Promise<PendingAdminKeyRequest> {
    await this.find(docId);
    const subtle = this.tenant.getCryptoAdapter().getSubtle();
    const pair = await subtle.generateKey(
      { name: "RSA-OAEP", modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
      false,
      ["encrypt", "decrypt"],
    );
    const id = await this.write(REQUEST_TYPE, {
      key: docId,
      reason: [...reason].slice(0, MAX_REASON_LENGTH).join(""),
      answerTo: spkiToPem(await subtle.exportKey("spki", pair.publicKey)),
    });
    return { id, sharedKey: docId, createdAt: Date.now(), privateKey: pair.privateKey };
  }

  /** Unanswered requests of other devices that hold the User-Key now. */
  private async openRequests(): Promise<Array<AdminKeyPartRequest & { answerTo: string }>> {
    const me = normalizePublicKeyPem((await this.tenant.getCurrentUserId()).userSigningPublicKey);
    const devices = new Map(
      (await this.userKeys.listOwnDevicesHoldingUserKey()).map((d) => [normalizePublicKeyPem(d.signingPublicKey), d]),
    );
    devices.delete(me);
    const answered = new Set((await this.ownDocs(ANSWER_TYPE)).map(({ data }) => data.request));
    const out: Array<AdminKeyPartRequest & { answerTo: string }> = [];
    for (const { id, data, createdBy } of await this.ownDocs(REQUEST_TYPE)) {
      const device = devices.get(normalizePublicKeyPem(createdBy));
      const createdAt = time(data.createdAt);
      // Both directions: the clocks of two devices may differ.
      if (!device || answered.has(id) || Math.abs(Date.now() - createdAt) >= ADMIN_KEY_REQUEST_PATIENCE_MS) continue;
      out.push({
        id,
        sharedKey: text(data.key),
        device: device.label ?? "",
        reason: text(data.reason),
        createdAt,
        answerTo: text(data.answerTo),
      });
    }
    return out;
  }

  async listRequests(): Promise<AdminKeyPartRequest[]> {
    const mine = new Set<string>();
    for (const { docId } of await this.list()) if (await this.ownPart(docId)) mine.add(docId);
    return (await this.openRequests())
      .filter((request) => mine.has(request.sharedKey))
      .map(({ answerTo: _, ...request }) => request);
  }

  async answer(requestId: string, allow: boolean): Promise<void> {
    const request = (await this.openRequests()).find((r) => r.id === requestId);
    if (!request) throw new SharedAdminKeyError("no-request", "This request is not waiting any more.");
    let sealed: string | null = null;
    if (allow) {
      const part = await this.ownPart((await this.find(request.sharedKey)).docId);
      if (!part) throw new SharedAdminKeyError("no-part", "This device has no part of that administrator key.");
      sealed = await this.sealPart(part, request.answerTo);
    }
    await this.write(ANSWER_TYPE, { key: request.sharedKey, request: requestId, sealed });
  }

  async readAnswer(request: PendingAdminKeyRequest): Promise<AdminKeyPartAnswer> {
    const answers = (await this.ownDocs(ANSWER_TYPE)).filter(({ data }) => data.request === request.id);
    const allowed = answers.find(({ data }) => typeof data.sealed === "string");
    if (allowed) {
      return { state: "allowed", part: await this.openPart(text(allowed.data.sealed), request.privateKey) };
    }
    if (answers.length > 0) return { state: "refused" };
    const isCurrent = (await this.list()).some(({ docId }) => docId === request.sharedKey);
    const isOld = Date.now() - request.createdAt > ADMIN_KEY_REQUEST_PATIENCE_MS;
    return { state: isCurrent && !isOld ? "waiting" : "expired" };
  }

  async withdraw(request: PendingAdminKeyRequest): Promise<void> {
    const answers = (await this.ownDocs(ANSWER_TYPE)).filter(({ data }) => data.request === request.id);
    await this.delete([...answers.map(({ id }) => id), request.id]);
  }
}
