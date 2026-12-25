import { addDevice, addPerson, makeTenant, syncAll } from "./_helpers/multiDevice";
import { USER_DIRECTORY_DB_ID, type MindooDB, type StoreEntryMetadata } from "../core/types";
import { generateRsaOaep3072 } from "../core/crypto/rsaOaep3072";
import { fingerprintPublicKeyPem } from "../core/userkeys/fingerprint";
import {
  deriveGenerationSigningKey,
  signEd25519,
  userKeyGenerationSigningMessage,
} from "../core/userkeys/generationSignature";
import { loadGenerationHistory } from "../core/userkeys/generationValidity";
import type { UserKeyDocumentPayload, UserKeyGeneration } from "../core/userkeys";
import { asUserKeyPayload } from "../core/userkeys/validateUserKeyDocument";
import { replaceUserKeys } from "../core/userkeys/UserKeyDocument";
import type { BaseMindooTenantDirectory } from "../core/BaseMindooTenantDirectory";

/** docs/userkeys.md §9.3, rule 3: a document is adopted only while nobody uses it. */
describe("order of parallel User-Key changes", () => {
  jest.setTimeout(180000);

  type Change = { id: string; on: string[]; key: string; wrapped: boolean; receivedAt?: number };

  /** Which keys of epoch 1 were set while the document was still pending. */
  async function pendingBefore(db: MindooDB): Promise<Record<string, boolean>> {
    const versions = (await loadGenerationHistory(db, "userkey_x")).get("1")!;
    return Object.fromEntries(versions.map((v) => [v.generation.publicKey, v.pendingBefore]));
  }
  function database(changes: Change[]): MindooDB {
    const metas = () =>
      changes.map((c) => ({
        id: c.id,
        entryType: c.on.length === 0 ? "doc_create" : "doc_change",
        dependencyIds: c.on,
        createdAt: 1,
        entryVersion: 1,
        receivedAt: c.receivedAt,
      })) as unknown as StoreEntryMetadata[];
    return {
      getStore: () => ({ findNewEntriesForDoc: async () => metas() }),
      materializeDocumentAtHeads: async (_id: string, [head]: string[]) => {
        const at = changes.find((c) => c.id === head)!;
        const generation = { publicKey: at.key, deviceWraps: at.wrapped ? { d: {} } : {} };
        return { doc: { getData: () => ({ userKeys: { "1": generation } }) } };
      },
    } as unknown as MindooDB;
  }
  const create: Change = { id: "c", on: [], key: "K", wrapped: false, receivedAt: 100 };
  const wrap = (receivedAt?: number): Change => ({ id: "w", on: ["c"], key: "K", wrapped: true, receivedAt });
  const other = (receivedAt?: number): Change => ({ id: "o", on: ["c"], key: "O", wrapped: false, receivedAt });

  it("compares parallel changes by trusted time", async () => {
    expect((await pendingBefore(database([create, wrap(200), other(300)]))).O).toBe(false);
    expect((await pendingBefore(database([create, wrap(300), other(200)]))).O).toBe(true);
    expect((await pendingBefore(database([create, wrap(200), other()]))).O).toBe(false);
    // Same time: the created key keeps its place.
    expect((await pendingBefore(database([create, wrap(), other()]))).O).toBe(false);
  });

  it("does not count wraps that build on the change itself", async () => {
    const own: Change = { id: "x", on: ["o"], key: "O", wrapped: true, receivedAt: 200 };
    expect((await pendingBefore(database([create, other(200), own]))).O).toBe(true);
    // Not even with a receipt of an earlier time.
    expect((await pendingBefore(database([create, other(200), { ...own, receivedAt: 150 }]))).O).toBe(true);
  });

  it("decides again when receipts arrive", async () => {
    const [w, o] = [wrap(), other(200)];
    const db = database([create, w, o]);
    expect((await pendingBefore(db)).O).toBe(true);
    w.receivedAt = 150;
    expect((await pendingBefore(db)).O).toBe(false);
  });

  it("keeps the person's key when another device only knew the created document", async () => {
    const fixture = await makeTenant({ tenantId: "tenant-adoption-order" });
    const alice = await addPerson(fixture, "alice", "laptop");
    await alice.factory.ensureUserKeyPair!(alice.user, alice.password);
    const tablet = await addDevice(fixture, alice, "tablet");
    const directory = (await fixture.host.tenant.openDirectory()) as BaseMindooTenantDirectory;
    await directory.requireUserKeyGenerationSignatures(
      fixture.adminUser.userSigningKeyPair.privateKey,
      fixture.adminPassword,
    );
    await syncAll(fixture, "directory");
    alice.tenant.noteUserDirectoryFetched!();
    await alice.tenant.reconcileUserKeys!({ allowSelfCreate: true });
    const docId = (await alice.tenant.getUserKeyManager().resolveOwnUserKeyDocument())!.doc.getId();

    const from = (await alice.tenant.openDB(USER_DIRECTORY_DB_ID)).getStore();
    const db = await tablet.tenant.openDB(USER_DIRECTORY_DB_ID);
    const metas = await from.findNewEntriesForDoc([], docId);
    const first = metas.filter((m) => m.entryType === "doc_create").map((m) => m.id);
    await db.getStore().putEntries(await from.getEntries(first));
    await db.syncStoreChanges();

    const doc = await db.getDocument(docId);
    const raw = asUserKeyPayload(doc.getData()) as UserKeyDocumentPayload;
    const pair = await generateRsaOaep3072(fixture.crypto);
    const signer = await deriveGenerationSigningKey(fixture.crypto, pair.privateKeyBytes);
    const gen: UserKeyGeneration = {
      publicKey: pair.publicKeyPem,
      fingerprint: await fingerprintPublicKeyPem(pair.publicKeyPem, fixture.crypto.getSubtle()),
      createdAt: Date.now(),
      deviceWraps: {},
      signingPublicKey: signer.publicKeyPem,
    };
    const message = userKeyGenerationSigningMessage(raw.username_hash, "1", gen);
    gen.signatures = [
      { signerPublicKey: signer.publicKeyPem, signature: await signEd25519(fixture.crypto, signer.privateKey, message) },
    ];
    await replaceUserKeys(db, doc, { "1": gen });
    await syncAll(fixture, USER_DIRECTORY_DB_ID);

    for (const device of [fixture.host, alice]) {
      const published = await device.tenant.getUserKeyManager().publishedUserKeyFor(alice.username);
      expect(published?.publicKey).toBe(alice.user.userKeyPair!.publicKey);
    }
  });
});
