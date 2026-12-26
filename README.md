# MindooDB - Your Data. Your Control.

**Sleep well, even if your hosting service gets hacked.** 🔒

MindooDB is an **end-to-end encrypted, local-first sync database**.
Apps collaborate and sync data without ever giving a server access to the contents.

Data is encrypted on the client before it leaves the device. Even someone with full access to your infrastructure — database dumps, backups, logs — gets nothing but ciphertext. No plaintext on the server, no server-side keys, no trust required.

Use AI to explore this repository:

[![Ask DeepWiki](https://deepwiki.com/badge.svg)](https://deepwiki.com/klehmann/MindooDB)

## The Problem

Traditional databases trust the server. If your hosting provider is compromised, your data is exposed. Even "encrypted at rest" solutions decrypt data on the server to answer queries. **MindooDB takes a different approach**: encryption keys never leave your clients, and all querying happens on the client.

## How It Works

```mermaid
flowchart TB
    subgraph clients["Your Clients: keys stay on devices"]
        direction LR
        A["Alice's Device<br/>🔑 private keys<br/>🔒 local encrypted store"]
        B["Bob's Device<br/>🔑 private keys<br/>🔒 local encrypted store"]
        C["Charlie's Device<br/>🔑 private keys<br/>🔒 local encrypted store"]
    end

    subgraph server["Server (or P2P Peers): can sync & store data, but CANNOT read it"]
        S[("🔒 Encrypted Blobs<br/>(same entries, unreadable)")]
        D[("📇 Directory DB<br/>public keys, admin-signed grants")]
    end

    A <-- "sync missing entries" --> S
    B <-- "sync missing entries" --> S
    C <-- "sync missing entries" --> S
    clients <-. "public keys synced like any other data" .-> D
```

Every device keeps its own local, encrypted copy of the data it syncs, so reading, writing, and querying work offline. **Sync happens through content-addressed stores**: two sides compare what they have and exchange only the encrypted entries they're missing. This works peer-to-peer, client-server, or any mix of the two, for documents and attachments alike.

Public keys are not secret and travel the same way: users and their devices are registered in the tenant's **directory database** through admin-signed grant documents, which every member syncs like any other database. That is how any client can check who signed a change, and how keys are handed to new members without a central key server.

## Key Features

| Feature | What It Means |
|---------|---------------|
| 🛡️ **End-to-End Encrypted** | Data encrypted on client before sync. Servers can't decrypt. |
| 📴 **Local-First** | Create and edit documents without network. Sync when online. |
| ✍️ **Signed Changes** | Every change is digitally signed. Proves authorship, prevents tampering. |
| 🔗 **Tamperproof History** | Append-only and hash-chained, so any tampering is detectable. |
| 🤝 **Collaboration** | Built on [Automerge](https://automerge.org/) CRDTs. Concurrent edits merge automatically. |
| 🔑 **Fine-grained Access** | Named encryption keys for sensitive documents, shared only with the users you choose. |
| 🔎 **Full-Text Search & OCR** | Built-in encrypted full-text index. The Haven client extracts text from PDF/Office files and OCRs images. |

## MindooDB Haven — the graphical client

MindooDB is the database engine. **[Haven](https://haven.mindoodb.com)** is the graphical workspace you actually look at — a browser-based, installable PWA that turns MindooDB into a calm, end-to-end encrypted collaboration client you can use without writing any code.

![MindooDB Haven workspace](./docs/images/haven-workspace.png)

Haven is the fastest way to see MindooDB in action, and a real home for day-to-day work:

- **Local-first & offline** — everything is served from a browser-local replica, so browsing, editing, and searching stay instant and keep working with no network. The server is only contacted on sync, and only ever sees ciphertext.
- **Workspace of tiles** — arrange databases, apps, notes, web pages, videos, and live diagrams as draggable tiles across multiple pages, like home screens on a phone.
- **App runtime** — launches MindooDB apps (built with the [App SDK](https://github.com/klehmann/mindoodb-app-sdk)) inside a sandboxed iframe, brokering every read and write through a permissioned bridge. Hosted apps can even run offline from Haven's own service worker.
- **Virtual Views** — spreadsheet-like trees that filter, categorize, sort, and total documents across one database, several databases, or even several tenants — exportable to `.xlsx`.
- **Database Browser & history** — inspect documents, compare any two revisions side by side, and explore the full signed change graph (DAG) of every edit.
- **Multi-tenant by design** — run work, personal, and cross-company tenants side by side, each cryptographically independent, all in one browser.
- **Installable PWA** — add it to an iPhone, iPad, or Android home screen and launch it in standalone mode; encrypted `.mdbhaven-backup` files move a whole environment between browsers.

Haven Community is **free** and is the same client the MindooDB team uses in-house. Try it at **[haven.mindoodb.com](https://haven.mindoodb.com)**, read the full [Haven Handbook](./docs/haven-handbook.md), or explore more at [mindoodb.com](https://www.mindoodb.com).

> Prefer to build directly on the engine? Keep reading — the Quick Start below is all code.

## Quick Start

### Installation

```bash
pnpm add mindoodb
```

> 📦 **Published regularly on npm.** We ship new versions frequently to [npmjs.com/package/mindoodb](https://www.npmjs.com/package/mindoodb), so pull updates often to stay current with fixes and API changes.

> 📱 **React Native / Expo?** See the [React Native setup guide](./docs/reactnative.md) for mobile-specific instructions with native performance.
>
> ☕ **Kotlin or Java?** See [MindooDB for Kotlin and Java](./docs/kotlin-jvm.md): a coroutine client that drives the same engine through a Node.js sidecar.

### Pick Your Runtime

| Runtime | Fastest start | Recommended path |
|---------|---------------|------------------|
| Node.js | Use `mindoodb` directly in a Node script | [Getting Started](./docs/getting-started.md#nodejs) |
| Web | Import from `mindoodb/browser` | [Getting Started](./docs/getting-started.md#web-browser) |
| React Native / Expo | Run `pnpm dlx mindoodb setup-react-native` in your app root | [React Native Guide](./docs/reactnative.md) |

### React Native Recommendation

- Use **native Automerge** (`react-native-automerge-generated`) and native crypto for production.
- Treat Expo Go / JS fallback as a convenience path for prototyping, not the default production runtime.

### Create a Tenant and Start Working

```typescript
import { 
  BaseMindooTenantFactory, 
  InMemoryContentAddressedStoreFactory,
  createCryptoAdapter,
} from "mindoodb";

// 1. Set up storage (in-memory for demo; use file/server-backed for production)
const storeFactory = new InMemoryContentAddressedStoreFactory();
const factory = new BaseMindooTenantFactory(storeFactory, createCryptoAdapter());

// 2. Create tenant (generates all keys, opens tenant, registers user — single call)
const { tenant, adminUser, appUser, keyBag } = await factory.createTenant({
  tenantId: "acme-corp",
  adminName: "cn=admin/o=acme",
  adminPassword: "admin-password",
  userName: "cn=alice/o=acme",
  userPassword: "user-password",
});

// 3. Open a database and create documents
const db = await tenant.openDB("contacts");
const doc = await db.createDocument();

await db.changeDoc(doc, async (d) => {
  const data = d.getData();
  data.name = "John Doe";
  data.email = "john@example.com";
});

// 4. Read it back
const contacts = await db.getAllDocumentIds();
const loaded = await db.getDocument(contacts[0]);
console.log(loaded.getData()); // { name: "John Doe", email: "john@example.com" }
```

### Sync Between Users

```typescript
// Alice creates a document
const aliceDB = await aliceTenant.openDB("projects");
const project = await aliceDB.createDocument();
await aliceDB.changeDoc(project, (d) => { d.getData().title = "Secret Project"; });

// Bob pulls Alice's changes
const bobDB = await bobTenant.openDB("projects");
await bobDB.pullChangesFrom(aliceDB.getStore());

// Bob edits the document
const projectDoc = await bobDB.getDocument(project.id);
await bobDB.changeDoc(projectDoc, (d) => { d.getData().status = "In Progress"; });

// Alice pulls Bob's changes
await aliceDB.pullChangesFrom(bobDB.getStore());
// Alice now sees: { title: "Secret Project", status: "In Progress" }
```

## Core Concepts

### Tenants
An organization or team that shares access. Created on the client, with no server registration needed.
- Has a **default encryption key** shared with all members
- Has an **admin key** for registering and revoking users
- Contains any number of databases

### Users
Identified by cryptographic key pairs and registered by an admin:
- **Signing key** (Ed25519): proves authorship of every change
- **Encryption key** (RSA-OAEP): lets other members wrap symmetric keys for this user's devices
- Keys are generated on the device; only the public halves are handed to the admin, who records them in the directory. See [User Keys](./docs/userkeys.md).

### Databases
Each tenant can have multiple databases, created on-demand:
```typescript
const contacts = await tenant.openDB("contacts");
const invoices = await tenant.openDB("invoices");
```
A special **directory** database holds user registrations, public keys, key distributions, and access policies. Only admins can write to it; every member syncs it.

Databases that outgrow their store can be split. `copyDocumentsTo()` moves whole
document histories into a new database with every original signature still
valid — and does it **without any encryption key**, because entry signatures
don't bind the database id, so the entries move as ciphertext. An operator who
cannot read a single document can still shard the database, which keeps
"administer the data" and "read the data" as separate privileges. See
[Document Copy & Sharding](./docs/document-copy.md).

### Documents
[Automerge](https://automerge.org/) CRDTs with full history:
- Every change is signed and encrypted
- Automatic conflict resolution for concurrent edits
- Time travel: reconstruct any historical state of documents (e.g. run queries on historic data) — see [Time Travel Documentation](./docs/timetravel.md)

### Attachments
Files attached to documents:
- Chunked (256KB) and encrypted
- Streaming upload/download for large files
- Deduplication across the tenant

See: [Attachments Documentation](./docs/attachments.md)

### Document Indexing & Queries
MindooDB provides a flexible, **incremental indexing** facility plus a built-in query engine that answers dynamic filtering, sorting, grouping, and aggregation **without materializing** (loading and decrypting) documents:

- **Cursor-based processing**: Only index documents that changed since the last run — no full rescans
- **Document summary buffer**: A changefeed-maintained cache of each document's queryable field values (`DocumentSummaryStore`). It is built once (interruptible, with progress reporting) and then kept up to date incrementally. Plaintext of encrypted fields is never stored in it.
- **Fast ad-hoc queries — `db.query()`**: Dynamic filtering, sorting, and paging answered entirely against the summary buffer, so no document is loaded or decrypted. Ideal for search-as-you-type UIs.
- **Ad-hoc query views — `db.queryView()`**: Ephemeral [Virtual Views](./docs/virtualview.md) with grouping/categorization, aggregation (totals), and dynamic re-sorting (`resort()`), also served straight from the summary buffer.
- **Built-in [Virtual Views](./docs/virtualview.md)**: Persistent, spreadsheet-like views that categorize, sort, and aggregate documents. They resolve **summary-first** and only fall back to the materialized full documents when the design requires it — for example to decrypt encrypted fields.
- **View expression language**: A declarative, JSON-serializable expression language computes view columns and query filters — built with `createViewLanguage()` or parsed from formula text. Because query and view definitions are plain data, they can be stored, transmitted, and run safely.
- **Cross-boundary queries**: Virtual Views (and `queryViewAcross()`) can span multiple databases, mix local and remote data, or even query across tenants
- **Pluggable indexers**: Add any external indexer you need (full-text search, custom aggregations) on top of the changefeed

```typescript
// Fast ad-hoc query — runs against the summary buffer, no documents materialized
import { createViewLanguage } from "mindoodb";

const v = createViewLanguage();
const { rows, total, coverage } = await db.query({
  filter: v.and(
    v.eq(v.field("type"), "task"),
    v.neq(v.field("status"), "done"),
  ),
  sortBy: [{ field: "due", direction: "ascending" }],
  limit: 50,
});
```

```typescript
// Nested lookups: join related documents (same or another database) onto
// every returned row — one extra scan per slot, never a query per row.
const invoices = await invoicesDb.query({
  filter: v.eq(v.field("type"), "invoice"),
  include: {
    customer: { db: customersDb, cardinality: "one", localKey: "customerId", fields: ["name"] },
    lines: { cardinality: "many", filter: v.eq(v.field("invoiceId"), v.parentDocId()) },
  },
});
// invoices.rows[0].includes.customer / .includes.lines
```

```typescript
// Incremental indexing: process only what's new (foundation for the above)
let cursor = null;
while (true) {
  for await (const { doc, cursor: newCursor } of db.iterateChangesSince(cursor)) {
    if (doc.isDeleted()) {
      mySearchIndex.remove(doc.getId());
    } else {
      mySearchIndex.update(doc);  // Flexsearch, Lunr, or custom
    }
    cursor = newCursor;
  }
  await sleep(1000);
}
```

See: [Ad-hoc Queries & Reactive Updates](./docs/adhoc-queries.md) and [Data Indexing](./docs/dataindexing.md)

### Full-Text Search

A built-in, **client-side full-text index** (`DocumentFullTextIndex`, powered by MiniSearch) sits next to the summary buffer. It is fed from the same changefeed, persisted encrypted, and is opt-in per database:

- **Standalone or combined**: search on its own with `db.searchText("solar panels")`, or blend relevance with structured filters and sorting in a single call — `db.query({ text, filter, sortBy })`.
- **Indexes every text field**: plain strings, Automerge/rich-text, and nested content are all searchable with no schema.
- **Attachment text extraction**: with registered extractors, attachment contents are indexed too. The **Haven client** ships extractors for plain text/CSV/JSON/Markdown/XML/SVG, PDF (pdf.js), and Office formats (docx, pptx, xlsx) on every database it opens.
- **Image OCR**: Haven also runs an OCR extraction service (tesseract.js) for images and scanned documents. Expensive extraction results are persisted at the attachment entry, so text is extracted once on any device and then **syncs everywhere**.
- **End-to-end encrypted**: each device builds its own local index from decrypted content — the server never sees the plaintext or the index.

Documents near in meaning, by vectors your app computes: `db.query({ near: { field: "meaning", vector } })`.

See: [Full-Text Search](./docs/fulltext-search.md), [Vector Search](./docs/vector-search.md)

## Security

### Cryptographic Guarantees
- **Signatures**: Ed25519 on every change - proves who wrote it
- **Encryption**: AES-256-GCM - servers see only ciphertext
- **Integrity**: Changes are hash-chained - tampering breaks the chain
- **Trusted time**: when a sync server accepts an entry it signs a **witness receipt** attesting *when* it was accepted - a clock no client can rewind

### Encryption-based Access Control
Read access is governed by **key possession**, not server-side permissions. If you hold the key you can decrypt; if you don't, the document stays ciphertext wherever it travels (server, peer, or relay). Each device keeps its keys in the **KeyBag**, a local, password-protected key store.

| Key | Scope |
|-----|-------|
| **`default` key** | Tenant-wide data; every member receives it during onboarding |
| **Named keys** | Need-to-know documents; shared only with the users you choose |
| **`$publicinfos` key** | Encrypts directory access-control metadata so servers can validate signing keys without seeing usernames or business data |

Keys are distributed through the directory: an admin publishes a signed key distribution that wraps the key to each recipient's public encryption key, and the recipient's devices import it on their next sync. Rotating a named key is the cryptographic cutoff for read access: new data is encrypted under the new key, which is withheld from anyone who should no longer see it.

### Write Governance (opt-in)
On top of the encryption model, MindooDB adds fine-grained, **admin-signed** control over write operations (`doc_create`, `doc_change`, `doc_delete`, `doc_undelete`, `doc_snapshot`). Policies, rules, groups, and grants are append-only documents in the directory database that every participant already syncs:
- **Two tiers**: identity / database / operation rules are cryptographically enforced by the server *and* clients (Tier 1); document-content rules are re-checked by every honest client on receipt and a violation is quarantined, never materialized (Tier 2).
- **Offline-honest**: every change is judged against the policy in force at its **trusted time** (from the witness receipt), so replicas always agree and an offline client cannot rewind its clock to slip a change past a rule.
- **Reproducible & auditable**: because policy is versioned, append-only data, you can replay *who was allowed to do what, and when* for any point in the past.

Governance stays **opt-in and backward-compatible**: a tenant behaves exactly as before until an admin writes a policy, and pre-existing data is never retroactively invalidated. See: [Access Control & Governance](./docs/accesscontrol.md)

### User Revocation
Revocation is performed by **removing a user's keys** from the admin-signed grant document — there are no separate revocation records. Revoked users:
- ❌ Cannot sync with peers or servers
- ❌ Cannot make new changes (signatures rejected; trusted time prevents backdating around the revocation)
- ❌ Stop receiving future documents encrypted with keys they no longer hold (the server withholds them; honest clients drop revoked keys on the next directory pull)
- ⚠️ May still hold previously-synced local data — mitigate with named keys (smaller blast radius) and key rotation, or issue an explicit **remote device wipe** that drops the tenant from a device the next time it connects

### Audit Trail
Append-only storage means nothing is silently lost:
- Complete, hash-chained history of who changed what and when
- Cryptographic proof of all operations, reproducible for any point in time
- GDPR-style erasure via `purgeDocHistory()` when legally required

## Supported Platforms

- ✅ **Node.js** - Server-side and desktop apps
- ✅ **Web Browsers** - Progressive web apps with Web Crypto API
- ✅ **React Native / Expo** - iOS and Android with native Automerge (Rust via JSI)
- ✅ **Electron** - Cross-platform desktop apps

## Use Cases

- **Multi-Tenant SaaS**: Each customer isolated with encrypted data
- **Collaborative Editing**: Real-time co-editing with signed changes
- **Secure File Sharing**: Named keys for need-to-know access
- **Audit-Critical Systems**: Tamperproof history meets compliance requirements
- **Local-First Apps**: Full functionality without network; sync when connected
- **Mobile Apps**: End-to-end encrypted sync with native performance
- **Data Migration**: Import existing records with their original creation dates so [Time Travel](./docs/timetravel.md) reflects real history — see the [mindoodb-data-import](https://github.com/klehmann/mindoodb-data-import) example CLI (backdated import + server push)

See: [Use Cases Documentation](./docs/usecases/README.md)

## Documentation

- [Haven Handbook](./docs/haven-handbook.md) — Complete guide to Haven, the graphical MindooDB collaboration client
- [Getting Started](./docs/getting-started.md) — Fast setup for Node.js, Web, and React Native
- [Reading and Writing Documents](./docs/reading-and-writing.md) — `getData()`, nested and list edits in `changeDoc()`, field types (`MindooValue.atomic`/`counter`/`timestamp`, text, rich text), `getFieldType()`, patch APIs and how concurrent edits merge
- [Best Practices](./docs/best-practices.md) — What append-only storage, local-first replicas, client-side-only querying, and encryption-based read access mean for application design: summary-first querying, patch-sized writes, growth planning, collaboration expectations, and Haven app mappings
- [Example Snippets](./docs/examples/README.md) — Copy-paste Todo starters for all runtimes
- [Architecture Specification](./docs/specification.md) — Full technical details
- [React Native Guide](./docs/reactnative.md) — Native Automerge setup and troubleshooting
- [Kotlin and Java](./docs/kotlin-jvm.md) — JVM backends via the Kotlin client and the Node.js sidecar
- [Virtual Views](./docs/virtualview.md) — Aggregations and cross-database views
- [Folders (Filing)](./docs/folders.md) — File documents into folders without changing them: sidecar documents, private and cross-database folders, folder views, comparison with HCL Domino folders
- [Ad-hoc Queries & Reactive Updates](./docs/adhoc-queries.md) — Summary buffer, `db.query()`, nested `include` lookups, ephemeral views, live queries and change listeners
- [Geo Search](./docs/geo-search.md) — Find documents by place: circles, map sections and distances, the query `geo` clause
- [Vector Search](./docs/vector-search.md) — Find documents by meaning: embeddings as encrypted document fields, the query `near` clause
- [Full-Text Search](./docs/fulltext-search.md) — Client-side encrypted full-text index, `db.searchText()`, the query `text` clause, attachment text extraction
- [Data Indexing](./docs/dataindexing.md) — Incremental indexing and search integration
- [Time Travel](./docs/timetravel.md) — Historical document retrieval and history traversal
- [Change Attribution](./docs/change-attribution.md) — Marking changes made by AI agents, stored encrypted inside the change
- [Document Copy & Sharding](./docs/document-copy.md) — Copying documents between databases with or without history, verifiable provenance, and splitting a growing database into shards as a keyless operation
- [Document Archives](./docs/document-archive.md) — Exporting documents with full history, attachments and authors for support, and importing them elsewhere with verifiable provenance
- [Access Control & Governance](./docs/accesscontrol.md) — Encryption-key read access, admin-signed write policies, the two-tier model, witness receipts and trusted-time enforcement
- [Invitations](./docs/invitations.md) — Invitation links and the admin-only join-request inbox: requests go to the server sealed to the admins, the admin admits matching ones in bulk, discovery brings the device in
- [P2P Sync](./docs/p2psync.md) — Peer-to-peer synchronization
- [Iroh transport](./docs/iroh.md) — QUIC sync without a public HTTPS URL (server, Node CLI, Haven, React Native)
- [Attachments](./docs/attachments.md) — File storage and streaming
- [Data Import Example](https://github.com/klehmann/mindoodb-data-import) — CLI tool that imports external data into MindooDB with historical `createdAt` timestamps for Time Travel

## Testing

Run tests from the command line:

```bash
# Node.js unit/integration tests (Jest)
pnpm test

# Install Chromium once for browser tests
pnpm test:browser:install

# Real browser runtime tests (Playwright + headless Chromium)
pnpm test:browser

# Run Node + browser lanes
pnpm test:all
```

### Test coverage by environment

| Environment | Command | What is covered today |
|-------------|---------|------------------------|
| Node.js | `pnpm test` | Full Jest suite for core APIs (documents, sync logic, indexing, virtual views, settings, trust model, attachments, etc.) |
| Browser | `pnpm test:browser` | Real Chromium runtime via Playwright, including browser entrypoint usage, document lifecycle, real HTTP sync endpoint flows, and browser Virtual View update behavior |
| React Native / Expo | `pnpm test -- ReactNativeCrypto.test.ts` | Crypto adapter behavior in Jest (uses `src/__mocks__/expo-standard-web-crypto.ts`), not a device/simulator E2E run |

### Browser sync test behavior

- Browser tests run in headless Chromium and execute MindooDB browser code in a real page runtime.
- During test setup, an ephemeral HTTP server is started automatically and exposes the real sync endpoints.
- Sync assertions use real HTTP requests against that temporary endpoint (no mocked transport for sync tests).
- The server binds to an OS-assigned free port and is shut down after the suite completes.

### Current parity status

- The package exports and core API shape are aligned across Node.js, browser, and React Native entrypoints.
- Node and browser tests both run from the command line against real runtimes.
- React Native coverage is currently adapter-focused in Jest and does not yet validate full app-level behavior inside a real React Native runtime.
- For high confidence in three-environment parity, add a React Native integration lane (Expo/Detox or RN test app) that exercises document lifecycle, sync, and virtual view updates on device/simulator.
- For Expo Go / JS fallback scenarios, PBKDF2 iterations can be tuned at runtime; native RN builds should keep strong defaults.

## Support

Need commercial support, have a question, or want to request a feature? We're happy to help.

- 🐛 **Bug Reports**: [Open an issue on GitHub](https://github.com/klehmann/mindoodb/issues)
- 💬 **Questions & Discussions**: [GitHub Discussions](https://github.com/klehmann/mindoodb/discussions)
- ✨ **Feature Requests**: [Create a feature request](https://github.com/klehmann/mindoodb/issues/new?template=feature_request.md)

## License

MindooDB is released under the [Apache License 2.0](./LICENSE). See the [`LICENSE`](./LICENSE) file for the full text.

Copyright (c) 2026 Mindoo GmbH.

## Author

Mindoo GmbH

---

**Your data. Your keys. Your control.** With MindooDB, even a complete server breach doesn't expose your documents. Sleep well! 😴🔒
