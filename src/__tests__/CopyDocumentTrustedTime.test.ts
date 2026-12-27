/**
 * `copyDocumentTo(id, target, { atTimestamp, timeBasis: "trusted" })` copies
 * what `openDB(id, { timeTravelDate, timeBasis: "trusted" })` shows
 * (docs/document-copy.md): the server's clock counts, not the author's.
 */
import { BaseMindooTenantFactory } from "../core/BaseMindooTenantFactory";
import { InMemoryContentAddressedStoreFactory } from "../appendonlystores/InMemoryContentAddressedStoreFactory";
import type { InMemoryContentAddressedStore } from "../core/appendonlystores/InMemoryContentAddressedStore";
import { PUBLIC_INFOS_KEY_ID, type CopyDocumentOptions, type MindooDB, type StoreEntryMetadata } from "../core/types";
import { DocumentDeletedError } from "../core/errors";
import { KeyBag } from "../core/keys/KeyBag";
import { NodeCryptoAdapter } from "../node/crypto/NodeCryptoAdapter";
import { stampEntryReceipt, type WitnessSigner } from "../core/crypto/WitnessReceipt";
import { installManualSemanticClock, type ManualSemanticClock } from "./_helpers/manualSemanticClock";
import { createTestWitness } from "./_helpers/witnessingStore";

const T0 = Date.UTC(2026, 0, 1);
const MIN = 60_000;
const TIMEOUT = 60_000;

describe("copying the state of a past time on the trusted clock", () => {
  let clock: ManualSemanticClock;
  let factory: BaseMindooTenantFactory;
  let admin: any;
  let adminKey: [any, string];
  let anna: any;
  let ben: any;
  let keyBag: KeyBag;
  let witness: WitnessSigner;
  let tenant: any;
  let dir: any;
  let db: MindooDB;
  const opened: any[] = [];
  const BEN = "CN=ben/OU=sales/O=acl";

  const openTenant = async (tenantFactory: BaseMindooTenantFactory): Promise<any> => {
    const t = await tenantFactory.openTenant("acl", admin.userSigningKeyPair.publicKey, admin.userEncryptionKeyPair.publicKey, anna, "annapass", keyBag);
    opened.push(t);
    return t;
  };

  /** Gives every entry of `target` without a receipt one at `at`. */
  const stamp = async (target: MindooDB, at: number): Promise<void> => {
    const store = target.getStore() as InMemoryContentAddressedStore;
    const metas = (await store.scanEntriesSince!(null, 100_000)).entries.filter((meta) => meta.receivedAt === undefined);
    const receipts: StoreEntryMetadata[] = [];
    for (const meta of metas) receipts.push({ ...meta, ...(await stampEntryReceipt(meta as any, { dbid: store.getId(), receivedAt: at }, witness)) });
    await store.applyWitnessReceipts(receipts);
    await target.syncStoreChanges();
  };

  /** A directory change, witnessed at `at`; time moves on afterwards. */
  const directory = async (change: () => Promise<unknown>, at = clock.now()): Promise<void> => {
    await change();
    await stamp(await tenant.openDB("directory"), at);
    clock.advance(MIN);
  };

  /** Ben sets `stage`; his device says it is `clockSays`. */
  const benWrites = async (docId: string, stage: string, clockSays = clock.now()): Promise<void> => {
    const now = clock.now();
    clock.set(clockSays);
    await db.changeDoc(
      await db.getDocument(docId),
      (d) => {
        d.getData().stage = stage;
      },
      { signingKeyPair: ben.userSigningKeyPair, signingKeyPassword: "benpass", bypassAccessControlPrecheck: true } as any,
    );
    clock.set(now);
  };

  const witnessed = async (at = clock.now()): Promise<void> => {
    await stamp(db, at);
    clock.advance(MIN);
  };

  const createDeal = async (stage = "lead"): Promise<string> => {
    const doc = await db.createDocument({ initialValues: { stage } } as any);
    await witnessed();
    return doc.getId();
  };

  /** A moment between what was witnessed before and after it. */
  const pause = (): number => {
    const cutoff = clock.now();
    clock.advance(MIN);
    return cutoff;
  };

  const copied = async (id: string, options: CopyDocumentOptions): Promise<any> => {
    const { targetDocId } = await db.copyDocumentTo!(id, target, options);
    return (await target.getDocument(targetDocId)).getData();
  };
  let target: MindooDB;

  beforeEach(async () => {
    clock = installManualSemanticClock(T0);
    const crypto = new NodeCryptoAdapter();
    factory = new BaseMindooTenantFactory(new InMemoryContentAddressedStoreFactory(), crypto);
    admin = await factory.createUserId("CN=admin/O=acl", "adminpass");
    adminKey = [admin.userSigningKeyPair.privateKey, "adminpass"];
    anna = await factory.createUserId("CN=anna/O=acl", "annapass");
    ben = await factory.createUserId(BEN, "benpass");
    keyBag = new KeyBag(anna.userEncryptionKeyPair.privateKey, "annapass", crypto);
    await keyBag.createDocKey("acl", PUBLIC_INFOS_KEY_ID);
    await keyBag.createTenantKey("acl");
    witness = await createTestWitness();
    tenant = await openTenant(factory);
    dir = await tenant.openDirectory();
    await directory(() => dir.addTrustedWitness({ witnessPublicKey: witness.publicKeyPem }, ...adminKey));
    await directory(() => dir.registerUser(factory.toPublicUserId(anna), ...adminKey));
    await directory(() => dir.registerUser(factory.toPublicUserId(ben), ...adminKey));
    db = await tenant.openDB("deals");
    target = await tenant.openDB("copies");
  }, TIMEOUT);

  afterEach(async () => {
    clock.restore();
    for (const t of opened.splice(0)) await t.disposeCacheManager?.();
  });

  it("leaves out an entry its author backdated", async () => {
    const id = await createDeal();
    clock.advance(MIN);
    const cutoff = pause();
    await benWrites(id, "poisoned", cutoff - MIN);
    await witnessed();
    expect((await copied(id, { atTimestamp: cutoff })).stage).toBe("poisoned");
    const copy = await copied(id, { atTimestamp: cutoff, timeBasis: "trusted" });
    expect(copy.stage).toBe("lead");
    expect(copy._provenance).toMatchObject({ sourceAtTimestamp: cutoff, sourceTimeBasis: "trusted" });
    // No instance was opened, and the live document is untouched.
    expect([...tenant.databaseCache.keys()].filter((key: string) => key.includes("::tt:"))).toEqual([]);
    expect(((await db.getDocument(id)).getData() as any).stage).toBe("poisoned");
  }, TIMEOUT);

  it("takes an entry witnessed in time although its author's clock ran ahead, and no un-witnessed one", async () => {
    const id = await createDeal();
    await benWrites(id, "early", clock.now() + 100 * MIN);
    await witnessed();
    const cutoff = pause();
    await benWrites(id, "offline", cutoff - MIN);
    expect((await copied(id, { atTimestamp: cutoff, timeBasis: "trusted" })).stage).toBe("early");
  }, TIMEOUT);

  it("ends just before the instant, like openDB; the author clock includes it", async () => {
    const id = await createDeal();
    const instant = clock.now();
    await benWrites(id, "won");
    await witnessed(instant);
    const past = await tenant.openDB("deals", { timeTravelDate: instant, timeBasis: "trusted" });
    expect(((await past.getDocument(id)).getData() as any).stage).toBe("lead");
    expect((await copied(id, { atTimestamp: instant, timeBasis: "trusted" })).stage).toBe("lead");
    expect((await copied(id, { atTimestamp: instant + 1, timeBasis: "trusted" })).stage).toBe("won");
    expect((await copied(id, { atTimestamp: instant })).stage).toBe("won");
  }, TIMEOUT);

  it("does not copy a document that did not exist or was deleted then", async () => {
    const before = pause();
    const id = await createDeal();
    const alive = pause();
    await db.deleteDocument(id);
    await witnessed();
    const deleted = pause();
    const at = (atTimestamp: number) => copied(id, { atTimestamp, timeBasis: "trusted" });
    await expect(at(before)).rejects.toThrow(`did not exist at timestamp ${before}`);
    expect((await at(alive)).stage).toBe("lead");
    await expect(at(deleted)).rejects.toThrow(DocumentDeletedError);
  }, TIMEOUT);

  it("copies only what the access rules accept", async () => {
    await directory(() => dir.setDefaultAccessPolicy({}, ...adminKey));
    await directory(() => dir.setDatabaseAccessPolicy("deals", { denyDocChange: true, denyDocDelete: true }, ...adminKey));
    await directory(() => dir.createAccessRule({ ruleId: "sales", type: "doc_change", dbid: "deals", action: "allow", groups: ["sales"] }, ...adminKey));
    const id = await createDeal();
    await benWrites(id, "refused");
    await witnessed();
    const refused = pause();
    await directory(() => dir.addUsersToGroup("sales", [BEN], ...adminKey));
    await benWrites(id, "accepted");
    await db.deleteDocument(id, { signingKeyPair: ben.userSigningKeyPair, signingKeyPassword: "benpass", bypassAccessControlPrecheck: true });
    await witnessed();
    const accepted = pause();
    for (const [cutoff, stage] of [[refused, "lead"], [accepted, "accepted"]] as const) {
      const past = await tenant.openDB("deals", { timeTravelDate: cutoff, timeBasis: "trusted" });
      expect(((await past.getDocument(id)).getData() as any).stage).toBe(stage);
      expect((await copied(id, { atTimestamp: cutoff, timeBasis: "trusted" })).stage).toBe(stage);
    }
  }, TIMEOUT);

  it("copies the attachments of that state", async () => {
    const id = await createDeal();
    const attach = async (name: string, text: string) => {
      await db.changeDoc(await db.getDocument(id), async (d) => {
        await d.addAttachment(new TextEncoder().encode(text), name, "text/plain");
      });
      await witnessed();
    };
    await attach("then.txt", "then");
    const cutoff = pause();
    await attach("later.txt", "later");
    const { targetDocId, copiedAttachments } = await db.copyDocumentTo!(id, target, { atTimestamp: cutoff, timeBasis: "trusted" });
    expect(copiedAttachments).toBe(1);
    const copy = await target.getDocument(targetDocId);
    const [attachment, ...others] = copy.getAttachments();
    expect([attachment.fileName, others.length]).toEqual(["then.txt", 0]);
    expect(new TextDecoder().decode(await copy.getAttachment(attachment.attachmentId))).toBe("then");
  }, TIMEOUT);

  it("works for many documents and is ignored where atTimestamp is", async () => {
    const ids = [await createDeal("a"), await createDeal("b")];
    const cutoff = pause();
    for (const id of ids) await benWrites(id, "later", cutoff - 2 * MIN);
    await witnessed();
    const options = { atTimestamp: cutoff, timeBasis: "trusted" } as const;
    expect((await db.canCopyDocumentTo!(ids[0], target, options)).allowed).toBe(true);
    const result = await db.copyDocumentsTo!({ docIds: ids }, target, options);
    expect(result.failed).toEqual([]);
    const stages = await Promise.all((await target.getAllDocumentIds()).map(async (id) => ((await target.getDocument(id)).getData() as any).stage));
    expect(stages.sort()).toEqual(["a", "b"]);

    // Without a point in time, and with the whole history, there is nothing to choose.
    expect((await copied(ids[0], { timeBasis: "trusted" })).stage).toBe("later");
    expect((await copied(ids[0], { ...options, mode: "history" })).stage).toBe("later");
    await expect(copied(ids[0], { atTimestamp: cutoff, timeBasis: "server" as any })).rejects.toThrow('use "author" or "trusted"');
  }, TIMEOUT);
});
