# Getting Started with MindooDB

MindooDB is an end-to-end encrypted, local-first sync database that runs on Node.js, web browsers, and React Native. You create tenants and users entirely on the client — private keys never leave the device, and the server only ever sees encrypted blobs. This guide walks you through the complete setup: creating a tenant, publishing it to a server, inviting a second user, collaborating on shared encrypted data, and adding another device of your own.

If you have used traditional databases before, MindooDB will feel familiar in terms of reading and writing documents. The difference is that everything is cryptographically signed, encrypted, and designed for multi-device sync without trusting the server.

> **Who is this for?** Whether you are an application developer looking to ship a working integration quickly, a platform engineer evaluating security and correctness, or a technical decision maker assessing adoption risk — this guide covers the full journey from zero to a working multi-user setup. Code examples are ready to copy-paste; security context is provided inline so you understand what happens under the hood.

---

## Prerequisites

Install MindooDB in your project:

```bash
npm install mindoodb
```

MindooDB runs on three platforms. The API is identical across all of them — only the initial import differs:

| Platform | Import |
|----------|--------|
| **Node.js** | `import { BaseMindooTenantFactory, ... } from "mindoodb"` |
| **Web Browser** | `import { BaseMindooTenantFactory, ... } from "mindoodb/browser"` |
| **React Native** | `import { BaseMindooTenantFactory, ... } from "mindoodb"` (with native Automerge setup, see [React Native Guide](./reactnative.md)) |

On the JVM, use the Kotlin client described in [MindooDB for Kotlin and Java](./kotlin-jvm.md); the steps below map one to one onto its API.

For this guide, we use Node.js imports. Replace them with the browser or React Native imports if you are targeting those platforms — every other line of code stays the same.

To sync over [Iroh](./iroh.md) instead of HTTP (no public server URL), a Node CLI uses `createNodeIrohStreamIO` from `mindoodb/iroh/node` plus the same `ClientNetworkContentAddressedStore` as HTTPS. The browser needs the separate Haven WASM build; that is not required for CLI tools.

---

## Step 1: Create a Tenant

A tenant represents your organization or team. Creating one generates all the cryptographic keys, opens the tenant for use, and registers the first user in the directory.

```javascript
import {
  BaseMindooTenantFactory,
  InMemoryContentAddressedStoreFactory,
  createCryptoAdapter,
} from "mindoodb";

const storeFactory = new InMemoryContentAddressedStoreFactory();
const factory = new BaseMindooTenantFactory(storeFactory, createCryptoAdapter());

// Two identities: the administrator and Alice's everyday user
const adminUser = await factory.createUserId("cn=admin/o=acme", "strong-admin-password");
const appUser = await factory.createUserId("cn=alice/o=acme", "strong-user-password");

// Alice's User-Key: belongs to her as a person, shared by all her devices
await factory.ensureUserKeyPair(appUser, "strong-user-password");

const { tenant, keyBag } = await factory.createTenant({
  tenantId: "acme",
  adminUser,
  adminPassword: "strong-admin-password",
  appUser,
  userPassword: "strong-user-password",
});
```

`createUserId` generates an identity locally (Ed25519 signing key + RSA-OAEP encryption key). `createTenant` then generates the default data encryption key and the `$publicinfos` key in a new KeyBag, opens the tenant, registers Alice in the admin-signed `directory` database, and creates her **User-Key document** in the `userdirectory` database.

> **What is the User-Key?** The signing and encryption keys of an identity belong to one device. The User-Key belongs to the person: its public half is published in `userdirectory`, and its private half is stored there encrypted for each of the person's devices. The tenant's `default` key is delivered encrypted to the User-Key, so every device of a person can open it. You never create the User-Key document yourself: `createTenant` writes it for the founder and `approveJoinRequest` (step 4) for everyone else. Your part is to call `ensureUserKeyPair` first and to sync `userdirectory`. Details: [User Keys](./userkeys.md).

> **Shorthand:** `createTenant` also accepts `adminName` and `userName` instead of `adminUser` and `appUser` and creates both identities for you. The User-Key is then created too late to be named in Alice's grant, so she cannot add her own devices (step 6) until the administrator calls `setDeviceSelfGrant`. Use the form above if you want step 6 to work right away.

The admin identity is kept separate from the regular user identity by design. Admin credentials are used exclusively for privileged operations like registering users and changing tenant settings; the regular user identity is what you use for day-to-day document operations. This separation limits the blast radius if a user's device is compromised.

> **For platform engineers:** The admin signing key (Ed25519) is the root of trust. Every user registration in the directory is signed with this key. Clients and servers verify these signatures before trusting any user's public key. The default AES-256 data-encryption key lives at `doc:<tenantId>:default`, and the `$publicinfos` key lives at `doc:<tenantId>:$publicinfos`. The `$publicinfos` key encrypts only the directory's access-control entries so that the server can validate users without seeing plaintext usernames.

---

## Step 2: Publish the Tenant to a Server

Now that the tenant exists locally, you register it on a MindooDB sync server. The server stores only encrypted data and the admin's public keys — it never receives private keys or plaintext content.

Publishing requires a **system admin** identity. The server operator creates this during `init` (see [Server Security](./server-security.md) for the full setup). Your application needs the system admin's encrypted identity file and its password:

```javascript
import { readFileSync } from "fs";

const systemAdminIdentity = JSON.parse(
  readFileSync("system-admin-sysadmin.identity.json", "utf-8")
);

await tenant.publishToServer("https://sync.example.com", {
  adminUsername: adminUser.username,
  systemAdminUser: systemAdminIdentity,
  systemAdminPassword: "system-admin-password",
  // Adds the server as a trusted witness (see below).
  adminSigningKey: adminUser.userSigningKeyPair.privateKey,
  adminPassword: "strong-admin-password",
});
```

This authenticates as the system admin (challenge/response with Ed25519 signature), then registers the tenant on the server.

> **Trusted witness:** The server stamps every entry it accepts with a signed receipt (the trusted time used by access control). With the administration key, `publishToServer()` also writes the server's signing key into the directory as a trusted witness, before any data is pushed. Without it, the receipts come from an untrusted key and every stamped entry is quarantined as soon as access control is switched on. When `systemAdminUser` is the tenant admin itself (demo servers with open tenant creation), its key is used and `adminSigningKey` is not needed. Trust applies from the moment the witness is added, so add it before the first push; see [Access Control §6.4](./accesscontrol.md). The server receives the admin's public signing key, public encryption key, and the `$publicinfos` key from `doc:<tenantId>:$publicinfos` — it uses that key to read the directory database and validate incoming sync requests against the admin-signed user registry.

### Push the directory databases

Registering the tenant does not upload any data yet. The server decides who may sync by reading the tenant's `directory` database, so push it before anything else, followed by `userdirectory` with the User-Key documents:

```javascript
// Sync helpers used in the rest of this guide
const serverUrl = "https://sync.example.com";

async function pushDatabase(tenant, dbId, networkAuthOverride) {
  const db = await tenant.openDB(dbId);
  const remote = await tenant.connectToServer(serverUrl, dbId);
  await db.pushChangesTo(remote, { networkAuthOverride });
}

async function pullDatabase(tenant, dbId) {
  const db = await tenant.openDB(dbId);
  const remote = await tenant.connectToServer(serverUrl, dbId);
  await db.pullChangesFrom(remote);
  await db.syncStoreChanges();
  return db;
}

// 1. Users and grants. The server does not know Alice yet, so the admin signs in.
const adminAuth = { user: adminUser, password: "strong-admin-password" };
await pushDatabase(tenant, "directory", adminAuth);

// 2. User-Key documents. From here on Alice signs in as herself.
await pushDatabase(tenant, "userdirectory");
```

Repeat both pushes whenever you change users or devices. Without them the server rejects the sync of other databases with "has no active access grant", also for users passed to `publishToServer` as `registerUsers`.

> **For decision makers:** This is the extent of server-side setup. There are no server-side user accounts to manage, no passwords to store on the server, no session databases. The server is a relay for encrypted blobs. If the server is breached, the attacker gets ciphertext and metadata such as public keys and the names of devices and groups — no document content, no private keys, no plaintext usernames.

---

## Step 3: Create and Sync Your First Document

With the tenant published, you can create a database, add a document, and push the encrypted changes to the server.

```javascript
const db = await tenant.openDB("todos");

const doc = await db.createDocument();
await db.changeDoc(doc, (d) => {
  d.getData().title = "Buy groceries";
  d.getData().done = false;
});

// Connect to the server and push
const remote = await tenant.connectToServer("https://sync.example.com", "todos");
await db.pushChangesTo(remote);
```

Every document change is automatically signed with the user's Ed25519 key and encrypted with the tenant's default encryption key (AES-256-GCM) before it is stored. When you push to the server, only the encrypted entries travel over the wire.

> **Change granularity:** Inside a `changeDoc()` callback you edit `d.getData()` like a plain object, at any depth: `d.getData().meta.owner = "Jane"`, `d.getData().tags.push("urgent")`, `d.getData().rows.splice(2, 1)`. MindooDB records each edit as the matching granular operation, so list methods become list inserts and deletes that record only the delta and merge cleanly with concurrent edits. For text, `d.updateText("body", newBody)` stores just the changed part as a text splice. A plain assignment (`d.getData().title = "..."`, `d.getData().tags = [...]`) still replaces the entire value. `db.applyTextPatch()` and `db.applyJsonPatch()` remain available for edits that arrive as operations, e.g. from an editor.

> **Typed values:** Strings you write are collaborative text (edits through `d.updateText()` or `textSplice` merge character by character; a plain assignment replaces the value) and numbers are last-writer-wins. For values that need other semantics, write a typed value from `MindooValue` (exported by `mindoodb`) wherever you write a value: in `createDocument({ initialValues })`, in `changeDoc()` assignments, and in `applyJsonPatch()` `set` / `listInsert` values, also nested inside objects.
>
> - `MindooValue.atomic("open")` for ids, status values, URLs and hashes: replaced as a whole, never mixed. Reads back as a string.
> - `MindooValue.counter(0)` for votes, likes or stock levels: concurrent increments are summed. Change it with `d.incrementCounter(["stats", "views"], 1)` (adds 1 to `data.stats.views`) inside `changeDoc()` or `applyJsonPatch(doc, { counterIncrement: [{ path: ["stats", "views"], delta: 1 }] })`. Reads back as a number.
> - `MindooValue.timestamp(new Date())` for dates. Reads back as a `Date`.
>
> Reads return plain values, so write the typed value again when you change such a field. `doc.getFieldType("status")` tells you how a field is stored (`"text"`, `"richText"`, `"atomic"`, `"counter"`, `"timestamp"`, ...).
>
> More examples for every field type, rich text and how concurrent edits merge: [Reading and Writing Documents](./reading-and-writing.md).
>
> **Text cursors:** To anchor comments or highlights in a text field, create stable cursors with `db.getTextCursors(doc, ["body"], [120, 134])` (a cursor names the character at its index, so anchor a range on its first and last character and add 1 to the resolved end), store them as `MindooValue.atomic(cursor)`, and turn them back into positions with `db.resolveTextCursors(doc, ["body"], cursors)`. Cursors keep pointing at the same characters while others edit the text.

`connectToServer` creates a remote store backed by an HTTP transport. It handles authentication (challenge-response using your signing key), encryption of the sync payload, and capability negotiation with the server. You can use the returned store with `pushChangesTo` and `pullChangesFrom` just like any local store.

---

## Step 4: Invite a Second User

This is where MindooDB's security model shines. Inviting a new user is a three-step handshake where both sides keep control of their private keys, and the shared encryption keys are protected by a one-time password communicated out-of-band (for example, by phone or in person).

### 4a. The new user creates a join request

Bob wants to join the "acme" tenant. He creates his identity and his User-Key locally — his private keys are generated on his device and never leave it unencrypted. He then creates a join request that contains only his public keys and a name for the device.

```javascript
// On Bob's machine (with its own factory, created as in step 1)
const bob = await factory.createUserId("cn=bob/o=acme", "bobs-password");
await factory.ensureUserKeyPair(bob, "bobs-password");

const joinRequest = factory.createJoinRequest(bob, {
  label: "Bob's laptop",
  format: "uri",
});
// → "mdb://join-request/eyJ2IjozLCJzIjoi..."
```

Call `ensureUserKeyPair` before `createJoinRequest`: the request carries the public half of the User-Key, and approving a new person without it fails. The device label is required as well; the admin can also set it when approving.

The join request is a `mdb://join-request/...` URI containing a base64url-encoded JSON payload with Bob's username, the device label, and his public keys. It is safe to share through any channel — email, chat, QR code — because it contains no secrets.

### 4b. The admin approves the join request

Alice (the admin) receives Bob's join request and approves it. This registers Bob in the `directory` database, creates his User-Key document in `userdirectory`, encrypts the `default` key to his User-Key, and prepares a response for Bob's device. Then she pushes both databases so that the server and Bob see the change.

```javascript
// On Alice's machine
const joinResponse = await tenant.approveJoinRequest(joinRequest, {
  adminSigningKey: adminUser.userSigningKeyPair.privateKey,
  adminPassword: "strong-admin-password",
  serverUrl,
  allowDeviceSelfGrant: true, // Bob may add his own devices without an admin (step 6)
  format: "uri",
});
// → "mdb://join-response/eyJ2IjozLCJ0ZW5hbnRJZCI6..."

await pushDatabase(tenant, "directory", adminAuth);
await pushDatabase(tenant, "userdirectory");
```

The join response contains the tenant ID, admin public keys, the server URL, and the `$publicinfos` key wrapped with RSA-OAEP to Bob's encryption public key from the join request. The `default` key is not in it: it reaches Bob through the directory databases. Alice sends the `mdb://join-response/...` URI to Bob (same channels as before). Confirm the join-request verification code out of band before approving.

> **Security note:** A v3 join response is bound to the requesting device. An intercepted URI cannot be imported on another device, because only Bob's encryption private key can unwrap the key inside. Legacy v2 responses that used a separate `sharePassword` remain readable.
>
> **URL-only bootstrap:** After Alice approves and syncs the directory to the server, Bob can also connect with only the server URL. `discoverTenantsOnServer` + `bootstrapTenantFromDelivery` prove Bob's device signing key, deliver RSA-wrapped `$publicinfos` plus the per-device join bootstrap (username / tenant label / admin name), pull the directory, and import `default` from `acl_keydistribution_default` once an existing device has wrapped it to Bob's User-Key. The join-response URI remains the airgap / older-server fallback. To skip carrying the request to the admin at all, send an invitation link instead: the device posts its request to an admin-only inbox on the server ([Invitations](./invitations.md)).

### 4c. Bob joins the tenant

Bob receives the join response URI on the same device that created the request, joins the tenant, and collects his keys.

```javascript
// On Bob's machine
const { tenant: bobTenant, keyBag: bobKeyBag } = await factory.joinTenant(
  joinResponse,
  {
    user: bob,
    password: "bobs-password",
  }
);

// Fetch grants and User-Key documents, then unlock the keys in this order
await pullDatabase(bobTenant, "directory");
await pullDatabase(bobTenant, "userdirectory");
bobTenant.noteUserDirectoryFetched();
await bobTenant.reconcileUserKeys();                      // Bob's User-Key
await bobTenant.reconcileKeyDistributionsForCurrentUser(); // the tenant's default key
await pushDatabase(bobTenant, "userdirectory");

await bobTenant.hasDecryptionKey("default"); // true
```

`joinTenant` parses the response, unwraps the `$publicinfos` key with Bob's encryption private key, creates a new KeyBag with it, and opens the tenant. That key opens the two directory databases. `reconcileUserKeys` then completes Bob's User-Key document for this device, which is why he pushes `userdirectory` afterwards, and `reconcileKeyDistributionsForCurrentUser` uses the User-Key to import `doc:<tenantId>:default` into the KeyBag. Bob now has a fully operational tenant that can read and write encrypted data.

---

## Step 5: Collaborate

With both users set up, collaboration is straightforward. Bob pulls the latest data from the server, modifies a document, and pushes his changes back.

```javascript
// On Bob's machine
const remote = await bobTenant.connectToServer(serverUrl, "todos");
const db = await bobTenant.openDB("todos");

// Pull Alice's documents
await db.pullChangesFrom(remote);
await db.syncStoreChanges();

// Read and modify
const ids = await db.getAllDocumentIds();
const todo = await db.getDocument(ids[0]);
console.log(todo.getData()); // { title: "Buy groceries", done: false }

await db.changeDoc(todo, (d) => {
  d.getData().done = true;
});

// Push back to server
await db.pushChangesTo(remote);
```

Alice can then fetch Bob's changes:

```javascript
// On Alice's machine
await pullDatabase(tenant, "userdirectory"); // first: which devices belong to whom
await pullDatabase(tenant, "todos");

const updated = await db.getDocument(doc.getId());
console.log(updated.getData().done); // true
```

Documents use Automerge CRDTs under the hood, so concurrent edits from multiple users merge automatically without conflicts. If Alice and Bob both modify the same document offline, their changes are reconciled when they next sync — no manual conflict resolution needed.

> **Pull `directory` and `userdirectory` before your own databases.** They tell a client which device keys belong to which person. A client that pulls a document signed by a device it does not know yet cannot read that document.

---

## Step 6: Add Another Device of Your Own

Bob also wants to use the tenant on his phone. Because Alice approved him with `allowDeviceSelfGrant: true`, he does not need her for that: his laptop vouches for the phone. The founder of a tenant has this right automatically when the tenant is created as in step 1.

### 6a. The new device creates its own keys

```javascript
// On Bob's phone (with its own factory, created as in step 1)
const phoneUser = await factory.createUserId("cn=bob/o=acme", "phone-password");

const phoneKeys = factory.toPublicUserId(phoneUser);
// → { username, userSigningPublicKey, userEncryptionPublicKey }
```

Use the same username as on the first device. Do not copy the identity file from the laptop: two copies of one identity count as a single device and cannot be revoked separately. Do not call `ensureUserKeyPair` here either, because the phone receives Bob's existing User-Key.

`phoneKeys` contains only public keys. Transfer it to the laptop, for example as a QR code.

### 6b. An existing device certifies it

```javascript
// On Bob's laptop
if (!(await bobTenant.canIssueDeviceCertificates())) {
  throw new Error("Ask the administrator to allow adding your own devices");
}

await bobTenant.issueDeviceCertificate(
  {
    signingPublicKey: phoneKeys.userSigningPublicKey,
    encryptionPublicKey: phoneKeys.userEncryptionPublicKey,
  },
  "Bob's phone",
);
await pushDatabase(bobTenant, "userdirectory");
```

`issueDeviceCertificate` signs a certificate for the phone and encrypts Bob's User-Key to it. Both live in `userdirectory`, which Bob may write himself, so no admin key is involved.

> **Security note:** Whoever controls the certified keys can read everything Bob can. Make sure the keys really come from the phone, for example by scanning the QR code directly from its screen or by comparing a short code on both devices.

### 6c. The new device finds the tenant

```javascript
// On Bob's phone
const [delivery] = await factory.discoverTenantsOnServer(serverUrl, {
  user: phoneUser,
  password: "phone-password",
});

const { tenant: phoneTenant, keyBag: phoneKeyBag } =
  await factory.bootstrapTenantFromDelivery(delivery, {
    user: phoneUser,
    password: "phone-password",
    serverUrl,
  });

const phoneTodos = await pullDatabase(phoneTenant, "todos");
console.log((await phoneTodos.getAllDocumentIds()).length); // 1
```

`discoverTenantsOnServer` proves to the server that the phone holds its signing key and returns every tenant that key has access to; with more than one, let the user choose. `bootstrapTenantFromDelivery` pulls `directory` and `userdirectory` and imports the User-Key and the `default` key. The phone can read and write immediately, and it can certify further devices itself.

To retire a device, use `listOwnDeviceCertificates` and `revokeOwnDeviceCertificate(fingerprint)`, then push `userdirectory`. For a stolen device the administrator has to step in; see [User Keys, section 9.6](./userkeys.md#96-device-certificates).

> **Someone joined without this right?** The administrator can grant it later: `tenant.findPublishedDeviceSelfGrantKey(username)` returns the person's key, and `directory.setDeviceSelfGrant(username, record.selfGrantPublicKey, adminSigningKey, adminPassword)` allows it. Without the right, a second device goes through a join request like in step 4, and one of the person's existing devices then approves it; see [User Keys, section 4](./userkeys.md#4-adding-a-device-to-a-tenant).

---

## Step 7: Persisting and Restoring a Session

The examples above create everything in memory. In a real application, you need to persist the user identity and KeyBag so the tenant can be reopened after a restart without repeating the setup or join flow. Persist the whole KeyBag as-is; it already includes both `doc:<tenantId>:default` and `doc:<tenantId>:$publicinfos` when the user has full tenant access.

Three pieces of data need to be saved:

1. **The user identity** (`PrivateUserId`) — a plain JSON object containing the user's encrypted private keys and public keys. It is safe to write to disk because the private keys inside are already encrypted with the user's password.
2. **The KeyBag** — call `keyBag.save()` to get an encrypted `Uint8Array` containing all symmetric keys (`default` key, `$publicinfos` key, any named document keys). The blob is encrypted with the user's encryption key, so it is safe to store alongside the identity.
3. **Tenant metadata** — the tenant ID and the admin's public keys. These are not secret, but you need them to call `openTenant` on restart.

### Saving after setup or join

```javascript
import { writeFileSync } from "fs";

// After createTenant, or after joinTenant and the reconcile calls of step 4c:
const keyBagBlob = await keyBag.save();

writeFileSync("user-identity.json", JSON.stringify(appUser));   // or bob
writeFileSync("keybag.bin", Buffer.from(keyBagBlob));
writeFileSync("tenant-meta.json", JSON.stringify({
  tenantId: "acme",
  adminSigningPublicKey: adminUser.userSigningKeyPair.publicKey,
  adminEncryptionPublicKey: adminUser.userEncryptionKeyPair.publicKey,
}));
```

> **Tip:** You can combine all three into a single file if you prefer. The user identity and tenant metadata are JSON; the KeyBag blob can be stored as a base64 string inside the same JSON. The important thing is that none of this data is plaintext-sensitive — private keys and symmetric keys are already encrypted.

### Restoring on restart

```javascript
import { readFileSync } from "fs";
import {
  BaseMindooTenantFactory,
  InMemoryContentAddressedStoreFactory,
  KeyBag,
  createCryptoAdapter,
} from "mindoodb";

const cryptoAdapter = createCryptoAdapter();
const storeFactory = new InMemoryContentAddressedStoreFactory();
const factory = new BaseMindooTenantFactory(storeFactory, cryptoAdapter);

// Load persisted data
const savedUser = JSON.parse(readFileSync("user-identity.json", "utf-8"));
const keyBagBlob = new Uint8Array(readFileSync("keybag.bin"));
const meta = JSON.parse(readFileSync("tenant-meta.json", "utf-8"));

// Recreate KeyBag and load saved keys
const keyBag = new KeyBag(
  savedUser.userEncryptionKeyPair.privateKey,
  "strong-user-password",
  cryptoAdapter,
);
await keyBag.load(keyBagBlob);

// Reopen the tenant
const tenant = await factory.openTenant(
  meta.tenantId,
  meta.adminSigningPublicKey,
  meta.adminEncryptionPublicKey,
  savedUser,
  "strong-user-password",
  keyBag,
);

// Ready — sync as before, directory databases first
await pullDatabase(tenant, "directory");
await pullDatabase(tenant, "userdirectory");
const db = await pullDatabase(tenant, "todos");
```

The user's password is the only thing not stored on disk. Your application should prompt for it on startup (or use a platform-specific credential store like Keychain or Android Keystore).

> **Planned enhancement:** A future `exportSession` / `restoreSession` convenience API will collapse these three persistence steps into a single encrypted blob and a one-liner restore call.

---

## What Happens Under the Hood

For those who want to understand the cryptographic flow in more detail, here is what each step does at the protocol level.

### Tenant creation

Step 1 generates the following keys:

| Key | Type | Purpose |
|-----|------|---------|
| Admin signing key | Ed25519 | Signs directory entries (user registrations, revocations) |
| Admin encryption key | RSA-OAEP (3072-bit) | Opens what is sealed to the administrators, such as join requests |
| User signing key | Ed25519 | Signs document changes (proves authorship) |
| User encryption key | RSA-OAEP (3072-bit) | Encrypts the local KeyBag; receives the User-Key on this device |
| User-Key | RSA-OAEP (3072-bit) | Receives keys and documents addressed to the person, on all their devices |
| Device self-grant key | Ed25519 | Signs certificates for the person's own additional devices |
| Tenant key | AES-256 | Encrypts document content (default encryption key) |
| $publicinfos key | AES-256 | Encrypts directory access-control entries |

All private keys are encrypted with their respective passwords using PBKDF2 key derivation with unique salts. The KeyBag stores symmetric keys encrypted with the user's encryption key.

### Join request / response

The join request contains only public information:

```json
{
  "v": 1,
  "username": "cn=bob/o=acme",
  "label": "Bob's laptop",
  "signingPublicKey": "-----BEGIN PUBLIC KEY-----\n...",
  "encryptionPublicKey": "-----BEGIN PUBLIC KEY-----\n...",
  "userPublicKey": "-----BEGIN PUBLIC KEY-----\n...",
  "deviceSelfGrantPublicKey": "-----BEGIN PUBLIC KEY-----\n..."
}
```

With `format: "uri"` the same fields are packed into a shorter `"v": 3` form so that the request fits into a QR code.

The join response names the tenant and carries the `$publicinfos` key, encrypted to the requesting device:

```json
{
  "v": 3,
  "tenantId": "acme",
  "username": "cn=bob/o=acme",
  "adminSigningPublicKey": "-----BEGIN PUBLIC KEY-----\n...",
  "adminEncryptionPublicKey": "-----BEGIN PUBLIC KEY-----\n...",
  "serverUrl": "https://sync.example.com",
  "encryptedDocKeys": [ ... ]
}
```

Both are encoded as base64url and prefixed with `mdb://join-request/` or `mdb://join-response/` to form shareable URIs.

### Sync authentication

When a client connects to the server, the `connectToServer` method establishes a challenge-response authentication flow:

1. The client sends its public signing key to the server.
2. The server looks up the key in the directory and sends a random challenge.
3. The client signs the challenge with its private signing key and returns the signature.
4. The server verifies the signature against the registered public key.

If the key is not found in the directory or has been revoked, the server rejects the connection. No passwords or tokens are stored on the server.

---

## Platform-Specific Setup

### Node.js

No additional setup needed. Install `mindoodb` and use the examples above as-is.

### Web Browser

Use the browser-specific import path and provide a crypto adapter:

```javascript
import {
  BaseMindooTenantFactory,
  InMemoryContentAddressedStoreFactory,
  createCryptoAdapter,
} from "mindoodb/browser";

const cryptoAdapter = createCryptoAdapter();
const storeFactory = new InMemoryContentAddressedStoreFactory();
const factory = new BaseMindooTenantFactory(storeFactory, cryptoAdapter);

// Everything else is identical to the Node.js examples above
```

For persistent browser storage, use `IndexedDBContentAddressedStoreFactory` instead of `InMemoryContentAddressedStoreFactory`. See [Browser IndexedDB Store](./browser-indexeddb-store.md) for details.

### React Native / Expo

React Native requires the native Automerge backend and a set of polyfills for crypto, `TextDecoder`, and URL handling:

```bash
npm install mindoodb react-native-automerge-generated
npx mindoodb setup-react-native
```

The `react-native-automerge-generated` package provides a native Rust backend for Automerge (via UniFFI bindings) that replaces the default WASM implementation. It exports a drop-in `Automerge` class that you can use directly — no `@automerge/automerge` dependency needed:

```javascript
import { Automerge } from "react-native-automerge-generated";

// Use exactly like @automerge/automerge
let doc = Automerge.init();
doc = Automerge.change(doc, (d) => {
  d.title = "Buy groceries";
  d.done = false;
});
```

MindooDB detects and uses this native backend automatically on React Native. After the polyfill setup (crypto, `TextDecoder`, `atob`/`btoa`, URL — handled by the setup helper), all the code examples above work identically. For the full setup guide and polyfill details, see [React Native Guide](./reactnative.md).

---

## Next Steps

With the basic setup complete, there are several directions to explore depending on your needs:

- **[User Keys](./userkeys.md)** — The User-Key document, device approval, device certificates, key rotation, and documents sealed to individual people.
- **[Server Security](./server-security.md)** — System admin setup, capabilities-based authorization, `config.json` reference, and key rotation.
- **[Architecture Specification](./specification.md)** — Deep dive into the cryptographic model, store architecture, and security guarantees.
- **[Network Sync Protocol](./network-sync-protocol.md)** — Full endpoint contracts, capability negotiation, and performance optimization (bloom filters, cursor-based sync).
- **[Attachments](./attachments.md)** — Chunked, encrypted file attachments with streaming support.
- **[Named Key Encryption](./specification.md#5-encryption-model)** — Fine-grained access control where only users with a specific key can decrypt certain documents.
- **[Logging](./logging.md)** — Configurable logging for debugging and production monitoring.
- **[Data Indexing](./dataindexing.md)** — Incremental queries and cursor-based document iteration.
- **[Time Travel](./timetravel.md)** — Reconstruct any historical state of a document.
