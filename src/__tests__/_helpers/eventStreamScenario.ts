import type { BaseMindooTenantFactory } from "../../core/BaseMindooTenantFactory";
import { authChallengeSigningBytes } from "../../core/crypto/AuthChallenge";
import { decryptPrivateKey } from "../../core/crypto/privateKeyEncryption";
import type { EncryptedPrivateKey, MindooTenant, PrivateUserId } from "../../core/types";
import { NodeCryptoAdapter } from "../../node/crypto/NodeCryptoAdapter";

/** Sync token for `user` from the tenant's auth endpoints (raw HTTP). */
export async function tokenFor(
  baseUrl: string,
  tenantId: string,
  user: PrivateUserId,
  password: string,
): Promise<string> {
  const crypto = new NodeCryptoAdapter();
  const post = async (path: string, body: unknown) => {
    const response = await fetch(`${baseUrl}/${tenantId}/auth/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    return (await response.json()) as { challenge: string; token: string };
  };
  const { challenge } = await post("challenge", { signingPublicKey: user.userSigningKeyPair.publicKey });
  const keyBytes = await decryptPrivateKey(
    crypto,
    user.userSigningKeyPair.privateKey as EncryptedPrivateKey,
    password,
    "signing",
  );
  const subtle = crypto.getSubtle();
  const key = await subtle.importKey("pkcs8", keyBytes, { name: "Ed25519" }, false, ["sign"]);
  const signature = await subtle.sign({ name: "Ed25519" }, key, authChallengeSigningBytes(challenge) as BufferSource);
  return (await post("authenticate", { challenge, signature: Buffer.from(signature).toString("base64") })).token;
}

/** An open event stream; `text` grows until `ended`. */
async function openStream(baseUrl: string, tenantId: string, dbId: string, token: string) {
  const controller = new AbortController();
  const response = await fetch(`${baseUrl}/${tenantId}/sync/docs/events?dbId=${dbId}`, {
    headers: { authorization: `Bearer ${token}` },
    signal: controller.signal,
  });
  const stream = { status: response.status, text: "", ended: false, close: () => controller.abort() };
  const reader = response.body!.getReader();
  void (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        stream.text += new TextDecoder().decode(value);
      }
      stream.ended = true;
    } catch {
      // closed by the test
    }
  })();
  return stream;
}

async function until(what: string, condition: () => boolean, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** A removed device loses its open event streams, the person's other device keeps them. */
export async function runEventStreamRevocationScenario(options: {
  baseUrl: string;
  tenant: MindooTenant;
  factory: BaseMindooTenantFactory;
  adminUser: PrivateUserId;
  adminPassword: string;
  /** Push a database of the tenant to the server. */
  push: (dbId: string) => Promise<void>;
}): Promise<void> {
  const { baseUrl, tenant, factory, adminUser, adminPassword, push } = options;
  const tenantId = tenant.getId();
  const adminKey = adminUser.userSigningKeyPair.privateKey;
  const name = `cn=ben/o=${tenantId}`;
  const password = "ben-pass-123";
  const phone = await factory.createUserId(name, password);
  const laptop = await factory.createUserId(name, password);
  const directory = await tenant.openDirectory();
  await directory.registerUser(factory.toPublicUserId(phone), adminKey, adminPassword);
  await directory.addUserKeys!(
    name,
    [
      {
        signingPublicKey: laptop.userSigningKeyPair.publicKey,
        encryptionPublicKey: laptop.userEncryptionKeyPair.publicKey,
      },
    ],
    adminKey,
    adminPassword,
  );
  await push("directory");

  const phoneToken = await tokenFor(baseUrl, tenantId, phone, password);
  const laptopToken = await tokenFor(baseUrl, tenantId, laptop, password);
  const removed = [
    await openStream(baseUrl, tenantId, "directory", phoneToken),
    await openStream(baseUrl, tenantId, "notes", phoneToken),
  ];
  const kept = [
    await openStream(baseUrl, tenantId, "directory", laptopToken),
    await openStream(baseUrl, tenantId, "notes", laptopToken),
  ];
  try {
    for (const stream of [...removed, ...kept]) {
      expect(stream.status).toBe(200);
      await until("hello", () => stream.text.includes("event: hello"));
    }

    await directory.updateUserGrant!(
      name,
      { revokeSigningKeys: [phone.userSigningKeyPair.publicKey] },
      adminKey,
      adminPassword,
    );
    await push("directory");
    await until("the streams of the removed device end", () => removed.every((stream) => stream.ended));

    const before = kept.map((stream) => stream.text.length);
    const db = await tenant.openDB("notes");
    await db.changeDoc(await db.createDocument(), (d) => {
      d.getData().title = "after the removal";
    });
    await push("notes");
    await until("the other device still hears of changes", () =>
      kept.every((stream, index) => stream.text.slice(before[index]).includes('"dbId":"notes"')),
    );
    expect(kept.map((stream) => stream.ended)).toEqual([false, false]);
  } finally {
    for (const stream of [...removed, ...kept]) stream.close();
  }
}
