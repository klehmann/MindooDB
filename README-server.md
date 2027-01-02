# MindooDB reference server

Node.js/Express sources: `src/node/server/`. Docker: `src/node/server/Dockerfile`.
Serverless on Cloudflare Workers + Durable Objects: `cloudflare/README.md` (same API, same core: `docs/server-hosts.md`).

A Node.js/Express server implementing the MindooDB sync API with:

- **Client-to-server sync** — clients push/pull encrypted entries
- **Server-to-server mirroring** — servers relay ciphertext without decryption
- **Capabilities-based system admin security** — challenge/response auth with JWT and fine-grained route authorization
- **Multi-tenant** — each tenant is isolated with its own config, keybag, and stores

## Prerequisites

- **Docker** — the recommended way to build and run the server
- Node.js 24 LTS (minimum 22.13; only needed for local development without Docker — the Docker image ships its own Node.js)

## Quick Start

For a server on the internet use [`serversetup.sh` and `install.sh`](#a-server-on-the-internet). This section is for a laptop, a router or a network of your own.

The fastest way to get a server running is the interactive setup script. It prompts for the data directory first, detects whether this is a fresh setup or an existing deployment, and then asks only for the values needed for the chosen path (for example server name and password for fresh setup, or just bind settings for safe update). It then builds the Docker image and initialises the server identity when needed (including optional system admin creation):

```bash
# 1. Clone and enter the repo
git clone https://github.com/klehmann/MindooDB.git && cd MindooDB

# 2. Run the interactive setup
bash docker-setup.sh

# 3. Start the server
docker compose up -d

# 4. Verify
curl http://localhost:1661/health
```

The setup script:
- builds the `mindoodb-server` Docker image
- creates the data directory (`../mindoodb-data/server`) and password file (`../mindoodb-data/.server_unlock`, mode 600)
- initialises the server identity and optionally creates a system admin keypair interactively
- writes a `docker-compose.override.yml` with your current host uid/gid, bind mounts, and one or more published port bindings based on your chosen bind address and host port

For an existing deployment, use one of these update paths instead of reinitialising blindly:

```bash
# Safe interactive update for an existing server
bash docker-setup.sh --update

# Or rebuild the image and restart without touching setup files
docker compose up -d --build
```

`bash docker-setup.sh --update` preserves the existing `server.identity.json`, `server.keybag`, `config.json`, tenant data, `trusted-servers.json`, and `.server_unlock`, while still rebuilding the Docker image (including `@number0/iroh`) and regenerating `docker-compose.override.yml`. Before the override is rewritten, the script now saves the previous file as `docker-compose.override.<timestamp>.yml`. Existing `config.json` files are not patched — add `"iroh": { "enabled": true, "secretKeyPath": "iroh-secret.key" }` yourself if you want the rebuilt image to join the Iroh network, as described in [Reaching the server over Iroh](#reaching-the-server-over-iroh).

The setup and update flows now prompt for a separate `Host port`. This lets you keep MindooDB listening on its internal container port `1661` while publishing a different host port such as `80`.

For example, if you want to run behind the Cloudflare DNS proxy, rerun `bash docker-setup.sh --update` and choose `Host port: 80`. The generated compose override will publish `80:1661`, which Cloudflare can reach, while the application inside the container continues to use port `1661`.

After setup, manage the server with:

```bash
docker compose up -d        # start
docker compose down          # stop
docker compose logs -f       # follow logs
docker compose up -d --build # rebuild image and restart
```

When rerunning `bash docker-setup.sh` without `--update`, the script now detects an existing `server.identity.json` and offers three choices:

- safe update (preserve identity, keybag, config, tenant data, and password file)
- overwrite identity (destructive re-init)
- abort

Only choose overwrite if you intentionally want to replace the server identity and reinitialise the deployment.

For identity utilities on a Docker-deployed server, use the wrapper script from the repository root:

```bash
./mindoodb-cli.sh identity:info server.identity.json
./mindoodb-cli.sh identity:change-password server.identity.json
./mindoodb-cli.sh identity:export-public system-admin-cn-sysadmin-o-myorg.identity.json --output ./system-admin.public-identity.json
```

Files inside the mounted server data directory can be referenced by filename alone. Running `./mindoodb-cli.sh` without arguments prints a command overview, and each `identity:*` command prints its own help when called without the required parameters.

### What was created on disk?

After running `docker-setup.sh` (with system admin creation), the data directory contains:

```
../mindoodb-data/server/
├── server.identity.json                            # Server keypair (Ed25519 + RSA, password-encrypted)
├── config.json                                     # Admin access rules — who can call which /system/* endpoints
├── trusted-servers.json                            # Public keys of remote servers trusted for sync (initially empty)
└── system-admin-cn-sysadmin-o-myorg.identity.json  # System admin keypair (password-encrypted)
```

The most important file for day-to-day operations is **`config.json`**. After a fresh setup with one system admin, it looks like this:

```json
{
  "capabilities": {
    "ALL:/system/*": [
      {
        "username": "cn=sysadmin/o=myorg",
        "publicsignkey": "-----BEGIN PUBLIC KEY-----\nMCow...base64...\n-----END PUBLIC KEY-----"
      }
    ]
  },
  "iroh": {
    "enabled": false,
    "secretKeyPath": "iroh-secret.key"
  }
}
```

This single rule grants the admin `cn=sysadmin/o=myorg` full access to **all** `/system/*` endpoints -- tenant management, trusted server management, config updates, and everything else. The next section explains how to customize these rules.

## A server on the internet

Two scripts, the same way as for the Mindoo gateways (mail, media, events). On a fresh Debian 12/13 or Ubuntu 22.04/24.04 server, for example at Hetzner, as root:

```bash
git clone https://github.com/klehmann/MindooDB.git && cd MindooDB
./serversetup.sh    # hardens the host
./install.sh        # MindooDB and Caddy with Docker
```

**`serversetup.sh`** brings the packages up to date, sets up a WireGuard tunnel (network `10.11.0.0/24`, UDP 51820; another one with `WG_NET`), an admin user, SSH with keys only and only over the tunnel, a host firewall (443, 80 and WireGuard), automatic security updates, and installs Docker. SSH moves to the tunnel only after you logged in over it once, and opens again by itself unless you confirm. If the host already runs a Mindoo gateway, its tunnel, SSH and firewall stay as they are. `./serversetup.sh --help` lists commands and settings.

**`install.sh`** asks for the host name, the name of the server and an e-mail address, checks the DNS records, builds the image, creates the identity and a system admin, and starts the server behind Caddy with a Let's Encrypt certificate. The server's own port is reachable on `127.0.0.1` only. `./install.sh --dry-run` shows everything without changing anything.

```bash
./install.sh update      # fetch, build, restart; BACKUP=yes makes a backup first
./install.sh backup      # everything into <data>/backups/ (stops the server meanwhile)
./install.sh status      # containers, version, certificate
```

`update` builds while the old version keeps running, and goes back to it if the new one does not get healthy. It works for servers from `docker-setup.sh`, too. Answers are in `.env`; other `MINDOODB_*` variables go into `server.env`, followed by `docker compose up -d`.

A system admin's private key is better not created on the server. Create it elsewhere, export the public part (`identity:export-public`) and give it to the installation: `SYSTEM_ADMIN_FILE=admin.public.json ./install.sh`.

**From `docker-setup.sh` to `install.sh`:** `ADOPT=yes ./install.sh` in the same directory. Data, identity and password stay where they are, `MINDOODB_*` settings move to `server.env`, and the old override file is kept as `docker-compose.override.before-install.yml`. Clients need the new `https://` address; whoever published port 1661 or 80 before should tell them, or keep their own proxy with `PROXY=none`.

**Next to a gateway on the same host** port 443 is taken. Either Caddy gets a second IP address of the server (`BIND_ADDRESS="203.0.113.8"`), or the gateway's Caddy passes the name through: `TLS_PASSTHROUGH="sync.acme.example=127.0.0.1:8444"` in the gateway's `install.sh`, and `BIND_ADDRESS=127.0.0.1 HTTPS_PORT=8444 HTTP_REDIRECT=no BEHIND_FRONT=yes` here. In the second case the server sees the gateway instead of the clients as the source of all requests, so rate limits count for all of them together.

**The scripts' names:** `docker-setup.sh` was called `serversetup.sh` up to version 0.5.2. `bash serversetup.sh --update` still works and calls it. Without arguments, `serversetup.sh` stops on a host where a server from `docker-setup.sh` runs, so that nobody locks the public SSH port by accident; `./serversetup.sh setup` hardens such a host.

The scripts have tests in containers: `test/serversetup/renumber.sh` (tunnel, SSH, changing the network) and `test/deploy/run.sh` (installation with a test CA, backup, update and going back, taking over an old server).

### What's next?

Once the server is healthy, a nice real-world workflow is:

1. Create the tenant locally. This generates the tenant's own admin identity (`result.adminUser`).
2. Share the tenant admin's **public** identity with the server owner.
3. The server owner grants that admin access to `POST /system/tenants/...` via `MindooDBServerAdmin`, after which the tenant admin can publish the tenant directly.

### 1. Create the tenant locally and export a public identity

```typescript
import { writeFileSync } from "fs";
import { BaseMindooTenantFactory, InMemoryContentAddressedStoreFactory } from "mindoodb";

const factory = new BaseMindooTenantFactory(new InMemoryContentAddressedStoreFactory());

const result = await factory.createTenant({
  tenantId: "acme",
  adminName: "cn=admin/o=acme",
  adminPassword: "admin-pass",
  userName: "cn=alice/o=acme",
  userPassword: "alice-pass",
});

const tenantAdminPublic = factory.toPublicUserId(result.adminUser);

writeFileSync(
  "./acme-admin.public-identity.json",
  JSON.stringify(tenantAdminPublic, null, 2),
  "utf-8",
);
```

The file `acme-admin.public-identity.json` contains only the tenant admin's public keys, so it can be shared with the server owner.

### 2. Server owner grants tenant-creation access

The server owner loads the tenant admin's public identity and grants access for one tenant, a prefix, or all tenants:

```typescript
import { readFileSync } from "fs";
import {
  BaseMindooTenantFactory,
  InMemoryContentAddressedStoreFactory,
  MindooDBServerAdmin,
} from "mindoodb";
import { NodeCryptoAdapter } from "mindoodb/node";

const factory = new BaseMindooTenantFactory(new InMemoryContentAddressedStoreFactory());
const tenantAdminPublic = JSON.parse(
  readFileSync("./acme-admin.public-identity.json", "utf-8"),
);
const systemAdminIdentity = JSON.parse(
  readFileSync(
    "../mindoodb-data/server/system-admin-cn-sysadmin-o-myorg.identity.json",
    "utf-8",
  ),
);

const serverAdmin = new MindooDBServerAdmin({
  serverUrl: "http://localhost:1661",
  systemAdminUser: systemAdminIdentity,
  systemAdminPassword: "sysadmin-pass",
  cryptoAdapter: new NodeCryptoAdapter(),
});

await serverAdmin.grantSystemAdminAccess(
  {
    username: tenantAdminPublic.username,
    publicsignkey: tenantAdminPublic.userSigningPublicKey,
  },
  [
    "POST:/system/tenants/acme",       // exactly one tenant
    // "POST:/system/tenants/customer-*", // or a naming prefix
    // "POST:/system/tenants/*",          // or all tenants
  ],
);
```

At that point the tenant admin is recognized by `/system/auth/challenge` and is allowed to create only the tenants covered by the granted rules.

### 3. Tenant admin publishes the tenant

Now the tenant admin can authenticate with their own private identity and publish the tenant:

```typescript
await result.tenant.publishToServer("http://localhost:1661", {
  systemAdminUser: result.adminUser,
  systemAdminPassword: "admin-pass",
  adminUsername: result.adminUser.username,
  registerUsers: [factory.toPublicUserId(result.appUser)],
});
```

Here, `systemAdminUser` is the delegated tenant admin identity, while `adminUsername: result.adminUser.username` tells the server which tenant admin identity should be stored in the new tenant's `config.json`. Because that identity is the tenant admin, publishing also adds this server as a trusted witness of the tenant (its signing key from `/.well-known/mindoodb-server-info`), so the receipts the server stamps on incoming entries are accepted when access control is enabled. When a separate system admin publishes, pass `adminSigningKey` and `adminPassword` for the same effect.

```typescript
const remoteStore = await result.tenant.connectToServer(
  "http://localhost:1661",
  "main",
);

const db = await result.tenant.openDB("main");

await db.pushChangesTo(remoteStore);

await db.pullChangesFrom(remoteStore);
await db.syncStoreChanges();
```

## How `config.json` controls admin access

MindooDB uses a **capabilities-based model** for server administration. Instead of a single shared API key, each admin has their own Ed25519 keypair, and `config.json` declares exactly which endpoints each admin is allowed to call.

The server has two authentication tiers:

1. **System admin** — `config.json` capabilities + Ed25519 challenge/response + short-lived JWT for `/system/*`. Optional **`MINDOODB_ADMIN_ALLOWED_IPS`** restricts which client IPs may use the `/system/*` HTTP surface.
2. **User (per-tenant)** — Ed25519 challenge-response for sync endpoints (`/:tenantId/sync/*`). Users are authenticated against the tenant directory (admin-signed).

This section covers tier 1 -- system admin access. For the design rationale behind this model, see [Server Security](docs/server-security.md).

### Rule format

Each rule in `config.json` is a key-value pair where:

- The **key** is `METHOD:PATHPATTERN` — an HTTP method (or `ALL`) paired with a URL path pattern
- The **value** is an array of **principals** (admin identities), each identified by `username` + `publicsignkey`

```json
{
  "capabilities": {
    "METHOD:PATHPATTERN": [
      { "username": "<admin-username>", "publicsignkey": "<ed25519-public-key-pem>" }
    ]
  }
}
```

**METHOD** can be `GET`, `POST`, `PUT`, `DELETE`, `PATCH`, or `ALL` (matches any HTTP method).

**PATHPATTERN** is a URL path that may end with `*` to match any remaining characters.

### Wildcard patterns

| Rule | What it grants |
|------|---------------|
| `ALL:/system/*` | Full access to all system endpoints |
| `POST:/system/tenants/*` | Can create any tenant (but not delete, update, or list) |
| `POST:/system/tenants/acme` | Can only create the specific tenant `acme` |
| `PUT:/system/tenants/company-*` | Can update any tenant whose ID starts with `company-` |
| `GET:/system/tenants` | Read-only: can list tenants but not modify anything |
| `DELETE:/system/tenants/*` | Can delete any tenant. Tenant admins can also delete **their own** tenant without this rule (see [Own-tenant delete](#own-tenant-delete)). |

### Multiple admins with different roles

A realistic production config might look like this:

```json
{
  "capabilities": {
    "ALL:/system/*": [
      { "username": "cn=admin/o=myorg", "publicsignkey": "<key-admin>" }
    ],
    "POST:/system/tenants/*": [
      { "username": "cn=provisioner/o=myorg", "publicsignkey": "<key-provisioner>" }
    ],
    "GET:/system/tenants": [
      { "username": "cn=auditor/o=myorg", "publicsignkey": "<key-auditor>" }
    ]
  }
}
```

- **`cn=admin`** is the super-admin with full access
- **`cn=provisioner`** can create tenants but cannot delete them, manage trusted servers, or change the config
- **`cn=auditor`** can list tenants (read-only) but has no write access

To delegate tenant management for a specific prefix to a team, add a scoped rule:

```json
"PUT:/system/tenants/team-alpha-*": [
  { "username": "cn=lead/o=alpha", "publicsignkey": "<key-lead>" }
]
```

### How matching works at request time

On each `/system/*` request the server:

1. Extracts the HTTP method and path from the request
2. Validates the JWT and extracts `username` + `publicsignkey` from its payload
3. Finds all capability rules whose method and path pattern match
4. Unions all principal entries from matching rules
5. **Allows** the request if any entry has **both** a matching `username` AND `publicsignkey`
6. If that fails, **also allows** `DELETE /system/tenants/:tenantId` when the JWT signing key is that tenant's registered admin signing key (see [Own-tenant delete](#own-tenant-delete))

A principal is identified by the combination of username + public key. Two admins may share a username but have different keys -- they are treated as distinct identities.

### Updating config at runtime

You do not need to restart the server to change access rules. Use the system admin API:

- **`GET /system/config`** — read the current config
- **`PUT /system/config`** — replace the config (takes effect immediately)
- **`GET /system/config/backups`** — list previous config snapshots created by runtime updates
- **`GET /system/config/backups/:backupFile`** — read one previous validated config snapshot

Before overwriting, the server creates a timestamped backup (e.g., `config.2026-03-27T16-30-45.123Z.json`). Self-lockout protection rejects any change that would remove the calling admin's own `PUT /system/config` access.

In Node you can use `MindooDBServerAdmin` instead of raw HTTP:

```typescript
const admin = new MindooDBServerAdmin({
  serverUrl: "http://localhost:1661",
  systemAdminUser: adminIdentity,
  systemAdminPassword: "your-admin-password",
  cryptoAdapter: new NodeCryptoAdapter(),
});

await admin.grantSystemAdminAccess(
  {
    username: "cn=newauditor/o=myorg",
    publicsignkey: "<new-auditor-key>",
  },
  ["GET:/system/tenants"],
);

const access = await admin.findSystemAdminAccess({
  username: "cn=newauditor/o=myorg",
  publicsignkey: "<new-auditor-key>",
});

const backups = await admin.listConfigBackups();
const previousConfig = await admin.getConfigBackup(backups[0].file);
```

#### Demo server `config.json` examples

For isolated demo environments, MindooDB Server also supports a special wildcard principal:

```json
{ "username": "*", "publicsignkey": "*" }
```

This wildcard is intentionally narrow:

- It is only valid on `POST:/system/tenants/...` capability rules
- It allows any username + any signing key to authenticate for tenant creation
- It does **not** unlock `GET /system/tenants`, `PUT /system/config`, or any other `/system/*` route

Open demo server (allow creation of any tenant name):

```json
{
  "capabilities": {
    "POST:/system/tenants/*": [
      { "username": "*", "publicsignkey": "*" }
    ]
  }
}
```

Prefix-restricted demo server (allow only tenant names starting with `demo_`):

```json
{
  "capabilities": {
    "POST:/system/tenants/demo_*": [
      { "username": "*", "publicsignkey": "*" }
    ]
  }
}
```

These examples are useful for public demos or temporary onboarding servers, but they are intentionally less strict than normal production setups. For regular servers, prefer explicit principals with real public keys.

### Own-tenant delete

Independently of `config.json`, `DELETE /system/tenants/:tenantId` is also allowed when the caller's JWT signing key equals that tenant's registered `adminSigningPublicKey`. The tenant admin can remove **their own** tenant from the server. They cannot list tenants, change server config, touch sync-server sub-resources, or delete anyone else's tenant.

This is not a wildcard capability. `{ "username": "*", "publicsignkey": "*" }` remains valid only on `POST:/system/tenants/...`. A demo server that already allows open tenant creation therefore needs no extra `DELETE` rule — the creator's tenant-admin key is enough to unpublish that same tenant.

A system admin with `DELETE:/system/tenants/*` or `ALL:/system/*` can still delete any tenant.

For key rotation, adding/removing admins, and the full authentication flow (challenge/response, JWT lifecycle), see [Server Security](docs/server-security.md).

## Reaching the server over Iroh

Most of the machines people actually want to run this on are not in a data centre. They sit in a practice, an office, or a cupboard at home — behind a router that does NAT, on a connection whose public address changes every few days. Publishing such a server the usual way means DynDNS, a port forward, and a TLS certificate for a hostname you only half control.

[Iroh](https://www.iroh.computer/) is the alternative. It is a QUIC-based peer protocol in which endpoints identify each other by public key rather than by DNS name. Two endpoints hole-punch a direct path when the networks allow it and fall back through public relays when they do not. Payloads stay end-to-end encrypted either way — a relay forwards packets and holds no key.

For MindooDB, Iroh is an alternative `NetworkTransport`, not a second protocol: the same sync RPCs, the same challenge/response and JWT, the same encrypted entries, the same access rules. HTTP remains the default and is still what you want whenever the server *does* have a public URL. Transport reference: [docs/iroh.md](docs/iroh.md).

### It is off by default

A fresh `docker-setup.sh` writes the block into `config.json` with `"enabled": false`. The Docker image already contains the native `@number0/iroh` package, so nothing has to be installed on the host — but the server does not join the Iroh network until you turn it on, and `docker-setup.sh --update` never rewrites an existing `config.json`.

### Enabling it

Edit `config.json` in the server data directory, then restart:

```json
{
  "capabilities": {
    "ALL:/system/*": [
      {
        "username": "cn=sysadmin/o=myorg",
        "publicsignkey": "-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----"
      }
    ]
  },
  "iroh": {
    "enabled": true,
    "secretKeyPath": "iroh-secret.key"
  }
}
```

```bash
docker compose restart
```

`secretKeyPath` is relative to the data directory and the file is created on first start. It holds the server's long-term Iroh identity, so back it up with the rest of the data directory: replacing it changes the endpoint id, and every client that stored the old one has to be repointed.

On start the server joins the network, waits until it has a home relay, and logs its endpoint id and a ticket. Listen is asynchronous, so these lines appear shortly after `Listening on 0.0.0.0:1661`:

```
[Iroh] Listening on ALPN mindoodb/sync-v5
[Iroh] Endpoint id: 1b5fb57653d25ae7b0ef8a30fe8b3f4bf9b60283cc3afe1d38f0ff9a8412dc0b
[Iroh] Ticket: endpointaanv7nlwkpjfvz5q56fdb7ulh5f7tnqcqpgdv7q5hdyp7guecloawayaenuhi5dqom5c6l3fovrtcljrfzzgk3dbpexg4mbonfzg62bonruw42zof4aqalxbs5x6thicaeakyeqaaluz2aq
```

### What to enter in the Haven client

Take the **`Ticket:` line and prefix it with `iroh:`**. That string goes into the **Base URL** field of Haven's **Push to server** dialog — and equally into **Add existing location** and **Join tenant**:

```
iroh:endpointaanv7nlwkpjfvz5q56fdb7ulh5f7tnqcqpgdv7q5hdyp7gue...
```

The raw `endpoint...` ticket without the `iroh:` prefix is accepted too. What does **not** work as a pairing value is the bare `Endpoint id:` line — `iroh:<64-hex>` is the stable label Haven keeps internally, but a first dial needs the full ticket, which is what carries the current relay and socket addresses.

A ticket can go stale after the server changes its IP or its home relay. If an existing connection stops working, copy a fresh ticket out of the log and paste it again.

A Node CLI or service uses the same ticket through `createNodeIrohStreamIO` from `mindoodb/iroh/node` — see [docs/iroh.md](docs/iroh.md#node-cli).

### Notes before you rely on it

- **Iroh replaces the address, not the security.** Clients still sign a challenge, the server still stores ciphertext, and the capability rules in `config.json` apply exactly as they do over HTTP. A ticket is neither a secret nor a credential.
- **Cluster admin stays on HTTP.** Tenant publication and the auth handshake are answered over Iroh; `/system/cluster/*` and `add-to-network` are HTTP only.
- **Server-to-server mirroring works over Iroh too.** Put `iroh:<ticket>` in `trusted-servers.json` as the peer's `url` — see [Walkthrough: Multi-Server Setup](#walkthrough-multi-server-setup).
- **Relays are shared by default.** Endpoints use the free public n0 relays: rate-limited, no SLA, fine for development. Production deployments should use dedicated or self-hosted relays ([iroh.computer/pricing](https://www.iroh.computer/pricing)).
- **Browsers are relay-only.** A page cannot open raw UDP sockets, so Haven never hole-punches; every byte travels through a relay. Native clients try a direct path first.
- **Health checks stay on HTTP.** `curl http://localhost:1661/health` is still how you verify the process, from the LAN or on the box itself.

Live tests against real relays: `MINDOODB_IROH_LIVE=1 pnpm test:iroh` in this repo, and `pnpm test:e2e:iroh` in Haven.

## Walkthrough: Multi-Server Setup

MindooDB servers can mirror encrypted data between each other. This section covers the full workflow: initializing servers, establishing trust, seeding a tenant onto a second server, and running the mesh.

**The model in one paragraph.** Replication is configured per *peer*, not per tenant. Each trusted server with a `url` becomes one replication session, and over that session the two servers mirror **every tenant they both host** — all databases, documents and attachments. Which tenants those are is negotiated, not configured: the peers exchange a Bloom summary of their tenant ids and intersect it, so a tenant only one side hosts is never replicated and the other side never learns it exists. Servers relay encrypted entries and never see plaintext; a mirror is a full replica that cannot read what it stores.

### 1. Initialize servers

Run `bash docker-setup.sh` on each machine (or in separate data directories for local testing):

```bash
# Server 1
bash docker-setup.sh
# Choose: name=server1, data dir=../mindoodb-data-s1, bind 127.0.0.1

# Server 2
bash docker-setup.sh
# Choose: name=server2, data dir=../mindoodb-data-s2, bind 127.0.0.1
```

Both runs print the server's public keys. Start both servers:

```bash
docker compose up -d
```

### 2. Server discovery

Every initialized server exposes its public identity at a well-known URL:

```bash
curl https://server1.example.com/.well-known/mindoodb-server-info
```

```json
{
  "name": "CN=server1",
  "signingPublicKey": "-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----",
  "encryptionPublicKey": "-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----",
  "clusterRole": "peer"
}
```

This eliminates the need to manually copy public keys between servers. `clusterRole` is the role this server announces for itself (`peer`, `hub` or `spoke`), which `add-to-network` records on the other side.

### 3. Establish trust

The `add-to-network` CLI automates mutual trust exchange. It fetches each server's public keys, url and cluster role from `/.well-known/mindoodb-server-info` and calls `POST /system/trusted-servers` on each side using your system admin identity. Because it records the peer's url, trust and replication are established in the same step — there is no separate "now configure sync" pass.

```bash
printf '%s' 'admin-pass' > ./.admin-password && chmod 600 ./.admin-password
pnpm server:add-to-network -- \
  --new-server http://localhost:3001 \
  --servers http://localhost:1661 \
  --identity ../mindoodb-data-s1/system-admin-cn-sysadmin-o-myorg.identity.json \
  --password-file ./.admin-password
```

The CLI authenticates with the `--identity` file against every server it contacts (`--new-server` **and** each URL in `--servers`), so that identity's principal must be listed in each server's `config.json`. If a server pair is already trusted, the CLI skips it instead of failing.

**Secrets:** Prefer **`--password-file`** so secrets are not placed in the process environment. Use **`MINDOODB_SYSTEM_ADMIN_PASSWORD`** only when you must script without files. A leading space before the command or `HISTCONTROL=ignorespace` reduces shell-history leakage.

Alternatively, you can exchange trust manually via curl:

```bash
curl -X POST http://server1:1661/system/trusted-servers \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $SYSTEM_ADMIN_JWT" \
  -d '{
    "name": "CN=server2",
    "signingPublicKey": "-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----",
    "encryptionPublicKey": "-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----",
    "url": "http://server2:3001",
    "direction": "bidirectional",
    "role": "peer",
    "attachments": "eager"
  }'
```

When both servers have `iroh.enabled`, `url` may be `iroh:<ticket>` instead of an HTTPS origin. Admin APIs stay on HTTP; only the replicator session uses QUIC. See [docs/iroh.md](docs/iroh.md).

Only `name` and the two public keys are required. The rest describe the replication session and all have defaults:

| Field | Values | Default | Meaning |
| --- | --- | --- | --- |
| `url` | HTTPS origin or `iroh:<ticket>` | *(none)* | Where to reach the peer. **Without it the server is trusted but never dialled** — it can push to us, we never pull from it. |
| `direction` | `bidirectional`, `push`, `pull`, `disabled` | `bidirectional` | Which legs are allowed. `pull` makes a read-only mirror; `disabled` keeps the trust but stops replicating. |
| `role` | `peer`, `hub`, `spoke` | `peer` | Mesh shape. Two `spoke`s do not open a session with each other — they exchange data through their hub. |
| `attachments` | `eager`, `lazy`, `never` | `eager` | `eager` completes each database before the next. `lazy` replicates every document store first and attachments afterwards, so an interrupted or slow run has spent its bandwidth on the text. `never` mirrors metadata only. |

Trust and configuration changes take effect immediately -- no restart required.

### 4. Seed the tenant onto both servers

**A tenant is defined by its administration keypair, so "create the same tenant id on both servers" produces two different tenants that happen to share a name.** The second server would refuse every replicated entry as *not signed by a trusted user* — correctly, because for it the signer really is a stranger. Create the tenant once and publish it to each server that should host it:

```typescript
for (const url of ["http://server1:1661", "http://server2:3001"]) {
  await result.tenant.publishToServer(url, {
    systemAdminUser: systemAdminIdentity,
    systemAdminPassword: "sysadmin-pass",
    adminUsername: result.adminUser.username,
    // Each server becomes a trusted witness of the tenant.
    adminSigningKey: result.adminUser.userSigningKeyPair.privateKey,
    adminPassword: "admin-pass",
  });
}
```

Publishing registers the tenant and its admin keys, and adds each server as a trusted witness. The first server that accepts an entry stamps it; the receipt replicates with the entry. The data itself arrives through replication; you do not have to push it to both servers by hand.

To add a mirror for a tenant that already exists, publish that same tenant object to the new server and let the mesh fill it.

### 5. Enable replication

Add `--auto-sync` via the `command` key in each server's `docker-compose.override.yml`, or set `"cluster": { "autoSync": true }` in `config.json`:

```yaml
services:
  mindoodb:
    command: ["--auto-sync"]
```

Then restart:

```bash
docker compose up -d
```

Each peer with a `url` gets one session. A session catches up on start, then follows the peer's change feed over SSE and pushes local writes as they happen, with a periodic full pass as a safety net. Nothing is per-tenant: adding a tenant to both servers is enough for it to start replicating.

### 6. Watch the mesh

`/system/cluster/*` is the administrative view, behind the same system-admin JWT and capability rules as the rest of `/system`:

```bash
curl http://server1:1661/system/cluster/status \
  -H "Authorization: Bearer $SYSTEM_ADMIN_JWT"
```

The status reports, per peer: session state, health with classified reasons, shared tenant count, lag, retry depth, rejected entries and the last error. Counts and classifications only — never a document id, so the console does not become a way around admin-blindness.

Two health reasons are worth recognizing:

- **`access-denied-backoff`** — the peer refused a batch (a purged document, a revoked key). The replicator holds its cursor and retries; it does not skip past the entries. This usually clears itself once the directory change that caused it has replicated.
- **`entries-awaiting-directory-trust`** — entries are waiting for a grant that has not arrived yet. Also self-clearing.

Mutating actions are jobs, so a long resync does not block the request:

```bash
curl -X POST http://server1:1661/system/cluster/actions/sync-now \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $SYSTEM_ADMIN_JWT" \
  -d '{"peer": "CN=server2", "tenantId": "acme"}'
# → { "jobId": "...", "job": { "state": "running", ... } }

curl http://server1:1661/system/cluster/jobs/$JOB_ID \
  -H "Authorization: Bearer $SYSTEM_ADMIN_JWT"
```

Every action is recorded in an append-only audit log (`GET /system/cluster/audit`, paged) with who, what, where and when.

Because each server is administered independently, there is no cluster-wide aggregate endpoint: a console shows the whole mesh by asking each server for its own view. That keeps one server's admin credentials from becoming credentials for the others.

### Client failover

A client can discover where else a tenant lives, without authenticating:

```bash
curl "http://server1:1661/.well-known/mindoodb-cluster?tenantId=acme"
# → { "mirrors": [ { "name": "CN=server2", "url": "http://server2:3001", "role": "peer" } ] }
```

Only mirrors of the tenant that was asked for are listed, so the answer says nothing about peers that exist for other tenants.

### What the mesh guarantees

Three invariants make repeated replication converge rather than drift:

1. **Directory first.** Within each tenant, `directory` and `userdirectory` replicate before application databases. Application entries are signed by keys the peer only learns from the directory, so any other order rejects entries that are in fact valid.
2. **The cursor holds on rejection.** A client may skip an entry the server refuses and move on. Two servers that are meant to be identical may not: the cursor stays clamped until the entry is accepted, or the divergence would be permanent and silent.
3. **Receipts are preserved.** A replicated entry keeps the witness receipt of the server that first accepted it, verified against `trusted-servers.json` on arrival. Re-stamping would make "trusted time" mean "the time it reached the last server in the chain", and would show every mirrored document as having appeared today.

## Data Directory Layout

```
data/
├── server.identity.json          # Server keypair (Ed25519 + RSA, password-encrypted)
├── config.json                   # Admin access rules (capabilities) — see "How config.json controls admin access"
├── trusted-servers.json          # Public keys of remote servers trusted for sync
├── system-admin-*.identity.json  # System admin keypair (password-encrypted)
├── acme/                         # Tenant "acme"
│   ├── config.json               # Tenant config (admin keys, users, sync servers)
│   └── stores/                   # Content-addressed entry stores
└── other-tenant/
    ├── config.json
    └── stores/
```

## Configuration File Formats

### `config.json` (global — capabilities)

Controls which system admins can call which `/system/*` endpoints. See [How `config.json` controls admin access](#how-configjson-controls-admin-access) for a full explanation of the rule format and wildcard patterns.

```json
{
  "capabilities": {
    "ALL:/system/*": [
      {
        "username": "cn=sysadmin/o=myorg",
        "publicsignkey": "-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----"
      }
    ],
    "POST:/system/tenants/*": [
      {
        "username": "cn=provisioner/o=myorg",
        "publicsignkey": "-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----"
      }
    ]
  }
}
```

The same file carries the optional `iroh` block, which lets clients reach this
server without a public URL. It is off by default; how to enable it and what to
paste into a Haven client is in
[Reaching the server over Iroh](#reaching-the-server-over-iroh).

```json
{
  "capabilities": {},
  "iroh": {
    "enabled": true,
    "secretKeyPath": "iroh-secret.key"
  }
}
```

### `server.identity.json` (global)

Generated by `pnpm server:init`. Contains a `PrivateUserId` with encrypted private keys:

```json
{
  "username": "CN=server1",
  "userSigningKeyPair": {
    "publicKey": "-----BEGIN PUBLIC KEY-----\n...",
    "privateKey": {
      "ciphertext": "...",
      "iv": "...",
      "tag": "...",
      "salt": "...",
      "iterations": 100000
    }
  },
  "userEncryptionKeyPair": {
    "publicKey": "-----BEGIN PUBLIC KEY-----\n...",
    "privateKey": {
      "ciphertext": "...",
      "iv": "...",
      "tag": "...",
      "salt": "...",
      "iterations": 100000
    }
  }
}
```

### `trusted-servers.json` (global)

```json
[
  {
    "name": "CN=server2",
    "signingPublicKey": "-----BEGIN PUBLIC KEY-----\n...",
    "encryptionPublicKey": "-----BEGIN PUBLIC KEY-----\n...",
    "url": "https://server2.example.com",
    "direction": "bidirectional",
    "role": "peer",
    "attachments": "eager"
  }
]
```

`url` is either an HTTPS origin (`https://server2.example.com`) or an Iroh locator (`iroh:<ticket>` / raw `endpoint…` ticket). Cluster admin stays on HTTP; only the replicator session uses Iroh. Store a full ticket to pair — `iroh:<64-hex>` is a stable Node-ID label but cannot be dialled. A frozen ticket can go stale after an IP or relay change; paste a fresh one from the peer's Iroh log. See [docs/iroh.md](docs/iroh.md).

This file is the whole replication topology. An entry with a `url` becomes one replication session covering every tenant both servers host; an entry without one is trusted (it may push to us) but never dialled. See [Server-to-Server Sync](#server-to-server-sync) for the field meanings.

### `<tenantId>/config.json`

```json
{
  "adminUsername": "cn=admin/o=acme",
  "adminSigningPublicKey": "-----BEGIN PUBLIC KEY-----\n...",
  "adminEncryptionPublicKey": "-----BEGIN PUBLIC KEY-----\n...",
  "publicInfosKey": "base64-encoded-aes-key",
  "defaultStoreType": "file",
  "users": [
    {
      "comment": "alice",
      "signingPublicKey": "-----BEGIN PUBLIC KEY-----\n...",
      "encryptionPublicKey": "-----BEGIN PUBLIC KEY-----\n..."
    }
  ]
}
```

#### Store types (`defaultStoreType`, `databaseStores`)

`defaultStoreType` sets how the tenant's databases are stored (a new tenant gets the value of `MINDOODB_DEFAULT_STORE_TYPE`, else `sqlite`, unless its registration names one); `databaseStores` overrides it per database id (`{ "databaseStores": { "<dbId>": { "storeType": "sqlite" } } }`). Every store lives in `<dataDir>/<tenantId>/stores/<dbId>/<docs|attachments>/`.

| Type | Layout | Use |
|------|--------|-----|
| `file` | one JSON file per entry and one file per payload, plus an in-memory index rebuilt on start | default; simple, but many small files and a full index in RAM |
| `sqlite` | `store.db` (WAL, `synchronous=FULL`) with metadata, indexes and payloads below 64 KB; larger payloads as immutable files in `blobs/ab/cd/<hash>` | recommended for larger tenants: far fewer files, starts in milliseconds |
| `inmemory` | nothing on disk | tests |

**Switching an existing database from `file` to `sqlite`** needs only the config change and a restart. On first use the server copies the store into SQLite in receipt order, saving a checkpoint after every batch (`sqlite-migration.json`, so a crash resumes where it stopped), then verifies ids, metadata (signatures, witness receipts) and a sample of payloads. Only after that it writes `store-backend.json` and moves the old files into `legacy-file-store/`, which you can delete once you are satisfied (or move back for a rollback, after deleting `store.db*`, `blobs/` and `store-backend.json`). If copying or verifying fails, the file store keeps serving and the move is retried on the next start, at most three times; delete `sqlite-migration.json` to try again after that. Requests to a database wait while it is being moved, so prefer a restart over changing the type at runtime. A directory that was moved stays on SQLite even if its type is set back to `file`. Clients rescan the moved database once (its scan cursors start a new epoch).

**Backups.** The blob files never change once written, so any incremental file backup handles them well. Do not copy a live `store.db` with plain file tools: take a consistent copy with `sqlite3 store.db "VACUUM INTO '/backup/store.db'"`, or replicate it continuously with [Litestream](https://litestream.io/), which streams the WAL to S3-compatible storage or a local path and restores to any point in time.

Replication is not configured here. It is a property of the peer (`trusted-servers.json`), and a tenant is mirrored simply by existing on both servers.

The `users` array is a **public-key allowlist**: each entry's identity is its
`signingPublicKey` (with the paired `encryptionPublicKey`). The cleartext
`username` from previous versions is **no longer required or used for matching** — clients may
authenticate by signing key alone, so the server never needs the name. Any
`username` field is treated as documentation only; use `comment` (or any other
extra field) for human-readable notes. Entries are matched solely by
`signingPublicKey`.

## Environment Variables

| Variable | Required | Description |
|----------|----------|-------------|
| `MINDOODB_SERVER_PASSWORD` | If `server.identity.json` exists and `MINDOODB_SERVER_PASSWORD_FILE` is unset | Password to decrypt server identity and per-tenant keybags |
| `MINDOODB_SERVER_PASSWORD_FILE` | No | Path to a file whose contents are the server password (trimmed). If set, **used instead of** `MINDOODB_SERVER_PASSWORD`. Prefer for Docker: env only holds the path, not the secret. |
| `MINDOODB_DEFAULT_STORE_TYPE` | No | Store type written into the `config.json` of a **newly registered** tenant: `sqlite` (default), `file` or `inmemory`. Existing tenants keep the type in their `config.json`. See [Store types](#store-types-defaultstoretype-databasestores). |
| `MINDOODB_SYSTEM_ADMIN_PASSWORD` | No | For `server:add-to-network`: password for `--identity` (if not using `--password-file` or interactive prompt). May be visible in `ps` on shared hosts. |
| `MINDOODB_CORS_ORIGIN` | No | Browser origins allowed to call the API (CORS). Not set or empty: the built-in defaults `http://localhost:4173`, `http://localhost:4174`, `http://localhost:4175`, `https://haven.mindoodb.com`, `https://mindoodb-haven-develop.pages.dev`, `https://haven-ext.mindoodb.com` (Haven, its develop preview, the guest pages of secured links, Haven's local dev servers). A comma-separated list **replaces** the defaults (e.g. `https://app.example.com` or `http://localhost:4174,https://otherserver.com`; repeat the defaults you want to keep). `none` turns CORS off. |
| `MINDOODB_ACCEPT_LEGACY_CHALLENGE_SIGNATURES` | No | `0` or `false` refuses logins from clients that predate the v2 login-challenge signing domain (MindooDB before 0.0.87). Unset, they are accepted and the server logs each kind of such login (sync, device discovery, system admin, peer) at most once an hour with a count. Switch it off once that log line stays away. |
| `MINDOODB_ADMIN_ALLOWED_IPS` | No | Optional comma-separated client IPs/CIDRs allowed to call **`/system/*`** (all system admin routes, including `/system/auth/*`). If unset or `*`, any source IP may reach `/system/*` (JWT + `config.json` capabilities still apply). Example: `127.0.0.1,::1,172.23.248.0/24,2001:db8::/32`. Behind a reverse proxy, set `MINDOODB_TRUST_PROXY` so `req.ip` is the real client. |
| `MINDOODB_TRUST_PROXY` | Behind a proxy | Express `trust proxy` setting, so `req.ip` is the client rather than the proxy. Use the number of proxies in front of the server (`1` behind Cloudflare alone, `2` when nginx also fronts the origin), a comma-separated list of trusted addresses/CIDRs, or `loopback`. Unset means no proxy is trusted. Avoid `true`: it trusts the whole `X-Forwarded-For` chain, letting a client spoof its address and bypass per-IP limits. |

> **Set `MINDOODB_TRUST_PROXY` if anything fronts the server.** Rate limits and the `/system/*` allowlist both key on `req.ip`. Without it, every user behind the proxy shares one address, so one busy client can exhaust the address-keyed budgets for everyone and the allowlist matches the proxy instead of the operator network.

## CLI Reference

### `pnpm server:dev` / `pnpm server:start` — Start the server

Launches the MindooDB server process. `server:dev` runs via `ts-node` for development; `server:start` runs the compiled JavaScript. The server loads its identity from `server.identity.json` and the capabilities-based authorization config from `config.json` in the data directory.

| Option | Alias | Description | Default |
|--------|-------|-------------|---------|
| `--data-dir` | `-d` | Data directory path | `./data` |
| `--port` | `-p` | Server port | `1661` |
| `--auto-sync` | `-s` | Start peer replication: one session per trusted server with a `url`, mirroring every tenant both sides host. Equivalent to `"cluster": { "autoSync": true }` in `config.json` | disabled |
| `--static-dir` | `-w` | Serve static files at `/statics/` (e.g. bootstrap UI) | — |
| `--tls-cert` | — | Path to TLS certificate file (PEM) | — |
| `--tls-key` | — | Path to TLS private key file (PEM) | — |
| `--help` | `-h` | Show help message | — |

### `pnpm server:init` — Initialize server identity

One-time setup that generates the server's Ed25519/RSA keypair (`server.identity.json`) and an empty `trusted-servers.json`. It also interactively offers to create a first system admin keypair and writes the initial `config.json` with that admin's public key in the `capabilities` section.

Both names — the server's and the system admin's — are stored in canonical form (`cn=…/o=…`). An abbreviated name is expanded, a canonical one is taken as it is, and a name without an organization is rejected: the system admin is matched against `config.json` as a string, so a client sending `cn=sysadmin/o=acme` would never match a stored `sysadmin/acme`, and an identity without an organization fails later in every path that resolves recipients.

| Option | Alias | Description | Default |
|--------|-------|-------------|---------|
| `--name` | `-n` | Server name. Canonical (`cn=server1/o=acme`) or abbreviated (`server1/acme`); a common name and an organization are both required, and the value is stored in canonical form | **required** |
| `--data-dir` | `-d` | Data directory path | `./data` |
| `--force` | `-f` | Overwrite existing identity | — |
| `--help` | `-h` | Show help message | — |

### `pnpm server:add-to-network` — Add a server to the network

Automates mutual trust exchange when adding a new server to an existing network. For each existing server it fetches public keys, url and cluster role from `/.well-known/mindoodb-server-info` and calls `POST /system/trusted-servers` in both directions, so the new server and every existing server both trust *and* can dial each other.

| Option | Description | Default |
|--------|-------------|---------|
| `--new-server` | URL of the server being added | **required** |
| `--servers` | Comma-separated URLs of existing servers | **required** |
| `--identity` | Path to system admin `*.identity.json` (`PrivateUserId`) | **required** |
| `--password-file` | File containing the system admin password (optional if env or TTY) | — |
| `--help` | Show help message | — |

Password resolution order: read `MINDOODB_SYSTEM_ADMIN_PASSWORD`, then `--password-file`, then a hidden prompt on an interactive TTY. The CLI authenticates with the `--identity` file against every server it contacts (`--new-server` **and** each URL in `--servers`), so that identity's principal (username + public signing key) must be listed in the `capabilities` section of each server's `config.json`.

### `pnpm identity:info` — Show public information from an identity file

| Option | Description | Default |
|--------|-------------|---------|
| `--identity` | Path to an `*.identity.json` file | **required** |
| `--help` | Show help message | — |

Prints the username, a stable SHA-256 username hash (`Public user ID (hex)`), both public keys, the fixed salt string names (`signing`, `encryption`), and whether encrypted private keys are present.

### `pnpm identity:change-password` — Re-encrypt an identity with a new password

| Option | Description | Default |
|--------|-------------|---------|
| `--identity` | Path to an `*.identity.json` file | **required** |
| `--help` | Show help message | — |

Prompts for the current password, the new password, and confirmation using hidden input. The file is updated atomically in place.

### `pnpm identity:export-public` — Export only the public portion of an identity

| Option | Description | Default |
|--------|-------------|---------|
| `--identity` | Path to an `*.identity.json` file | **required** |
| `--output` | Write JSON to a file instead of stdout | stdout |
| `--help` | Show help message | — |

This emits the corresponding `PublicUserId` JSON object:

```json
{
  "username": "cn=sysadmin/o=myorg",
  "userSigningPublicKey": "-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----",
  "userEncryptionPublicKey": "-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----"
}
```

## API Reference

### System Admin Endpoints (`/system/*`)

All system admin endpoints require a JWT obtained via challenge/response authentication.
See [Server Security](docs/server-security.md) for full details.

The **`curl`** examples in this document use **`$SYSTEM_ADMIN_JWT`** as a placeholder for that token. In Node you can use **`MindooDBServerAdmin`** (with your `CryptoAdapter`) instead of raw `curl`.

#### Authentication

| Method | Endpoint | Auth | Description |
|--------|----------|------|-------------|
| `POST` | `/system/auth/challenge` | None | Request a challenge (body: `{ username, publicsignkey }`) |
| `POST` | `/system/auth/authenticate` | None | Submit signed challenge |

#### Tenant Management

| Method | Endpoint | Auth | Description |
|--------|----------|------|-------------|
| `POST` | `/system/tenants/:tenantId` | JWT | Create a tenant |
| `GET` | `/system/tenants` | JWT | List all registered tenants |
| `PUT` | `/system/tenants/:tenantId` | JWT | Update tenant config |
| `DELETE` | `/system/tenants/:tenantId` | JWT | Remove a tenant (capability **or** that tenant's admin signing key) |

#### Trusted Server Management

| Method | Endpoint | Auth | Description |
|--------|----------|------|-------------|
| `GET` | `/system/trusted-servers` | JWT | List trusted servers |
| `POST` | `/system/trusted-servers` | JWT | Add or update a trusted server (keys, `url`, `direction`, `role`, `attachments`) |
| `DELETE` | `/system/trusted-servers/:serverName` | JWT | Remove a trusted server |

#### Cluster Administration

The console surface for peer replication. Reads and writes are separate capabilities, so an auditor role can be granted `GET:/system/cluster/*` without the ability to change anything.

| Method | Endpoint | Auth | Description |
|--------|----------|------|-------------|
| `GET` | `/system/cluster/topology` | JWT | Configured peers and their roles |
| `GET` | `/system/cluster/status` | JWT | Live per-peer state: health, lag, retry depth, last error |
| `GET` | `/system/cluster/tenants/:tenantId` | JWT | The same, narrowed to one tenant |
| `POST` | `/system/cluster/actions/:action` | JWT | Start a job: `sync-now`, `retry-rejected`, `refresh-intersection`, `pause`, `resume` |
| `GET` | `/system/cluster/jobs` | JWT | Recent jobs |
| `GET` | `/system/cluster/jobs/:jobId` | JWT | One job's state and result |
| `GET` | `/system/cluster/audit` | JWT | Append-only record of administrative actions (paged) |
| `PUT`/`POST` | `/system/cluster/peers/:name` | JWT | Create or reconfigure a peer |
| `DELETE` | `/system/cluster/peers/:name` | JWT | Remove a peer |

Status, job and audit responses carry counts and classified reasons only — never document ids or author keys.

#### Peer Protocol

Server-to-server only, authenticated with a peer token from `trusted-servers.json` (a system-admin JWT is refused, and vice versa). Listed for completeness; operators do not call these.

| Method | Endpoint | Description |
|--------|----------|-------------|
| `POST` | `/system/peer/challenge` | Request a challenge (only for a trusted signing key) |
| `POST` | `/system/peer/authenticate` | Exchange a signed challenge for a peer token |
| `POST` | `/system/peer/tenant-bloom` | Exchange Bloom summaries of tenant ids to find the intersection |
| `GET` | `/system/peer/databases` | Database ids held for a shared tenant |
| `GET` | `/system/peer/events` | SSE change feed for shared tenants |
| `POST` | `/system/peer/sync` | Ask the peer to run a sync pass towards us |

The data itself moves over the ordinary `/:tenantId/sync/*` routes: a peer speaks the client protocol with a peer token, rather than a second replication format existing alongside it.

#### Server Config Management

| Method | Endpoint | Auth | Description |
|--------|----------|------|-------------|
| `GET` | `/system/config` | JWT | Read the current server config |
| `PUT` | `/system/config` | JWT | Replace the server config (no restart needed) |

### Authentication Endpoints

| Method | Endpoint | Description |
|--------|----------|-------------|
| `POST` | `/:tenantId/auth/challenge` | Request authentication challenge |
| `POST` | `/:tenantId/auth/authenticate` | Authenticate with signed challenge |

### Sync Endpoints (requires JWT token)

| Method | Endpoint | Description |
|--------|----------|-------------|
| `POST` | `/:tenantId/sync/findNewEntries` | Find entries we don't have |
| `POST` | `/:tenantId/sync/findNewEntriesForDoc` | Find entries for specific document |
| `POST` | `/:tenantId/sync/getEntries` | Get specific entries |
| `POST` | `/:tenantId/sync/getEntryMetadata` | Get metadata for a single entry |
| `POST` | `/:tenantId/sync/putEntries` | Push entries to server |
| `POST` | `/:tenantId/sync/hasEntries` | Check which entry IDs exist |
| `GET` | `/:tenantId/sync/getAllIds` | Get all entry IDs |
| `POST` | `/:tenantId/sync/resolveDependencies` | Resolve dependency chain |
| `POST` | `/:tenantId/sync/planAttachmentReadByWalkingMetadata` | Build an attachment read plan on the server |
| `POST` | `/:tenantId/sync/findEntries` | Find entries by type/date |
| `POST` | `/:tenantId/sync/scanEntriesSince` | Cursor-based entry scanning |
| `POST` | `/:tenantId/sync/getIdBloomSummary` | Get Bloom filter summary |
| `GET` | `/:tenantId/sync/capabilities` | Get server capabilities |

### Server Info & Health

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/health` | Server health status |
| `GET` | `/.well-known/mindoodb-server-info` | Server name and public keys (unauthenticated) |

## Security

The server includes the following hardening measures:

- **Input validation** -- all identifiers (tenantId, dbId, serverName) are validated to prevent path traversal. Only lowercase alphanumeric characters and hyphens are allowed, max 64 characters. Tenant IDs that collide with server route prefixes (`admin`, `health`, `statics`) are rejected as reserved names.
- **Rate limiting** -- tiered limits returning `429 Too Many Requests` when exceeded. Auth (120/min) and sync (3000/min) are keyed on tenant + authenticated principal + client address, so users behind one NAT or CDN do not spend each other's budgets; system endpoints (30/min) and the global fallback are keyed on the address alone. See [Rate limits](#rate-limits).
- **Security headers** -- `helmet` middleware sets X-Content-Type-Options, X-Frame-Options, Content-Security-Policy, Strict-Transport-Security, and others.
- **CORS** -- allows the built-in Haven origins by default (see `MINDOODB_CORS_ORIGIN`). Set `MINDOODB_CORS_ORIGIN` to a comma-separated allowlist to replace them, or to `none` to turn CORS off.
- **Constant-time key comparison** -- tenant creation API keys are compared using `crypto.timingSafeEqual()` where applicable.
- **Error sanitization** -- internal errors never leak file paths or stack traces to clients. Only known auth/validation errors return specific messages.
- **Request size limits** -- JSON body limited to 5MB, and to 64KB on the endpoints that need no sign-in; other endpoints check the token before they read the body. Array sizes capped (100k IDs, 10k entries for putEntries).
- **Connection timeouts** -- idle connections are closed after 30 seconds.
- **Container confinement** -- the Docker setup runs the server as a non-root user on a read-only filesystem, without Linux capabilities and with `no-new-privileges`. See [Container hardening](#container-hardening) and, for multi-organisation hosts, [Sandboxed runtime (gVisor)](#sandboxed-runtime-gvisor).
- **Optional `/system/*` IP allowlist** — set `MINDOODB_ADMIN_ALLOWED_IPS` to a comma-separated list of IPs or IPv4/IPv6 CIDRs (e.g., `127.0.0.1,::1,10.0.0.0/8,2001:db8::/32`) to restrict which client addresses may call **any** `/system/*` route (including auth). If unset or `*`, there is no IP restriction at this layer. IPv4-mapped IPv6 (`::ffff:127.0.0.1`) is normalized. Behind a reverse proxy, set `MINDOODB_TRUST_PROXY` so `req.ip` is accurate.

For production deployments, also consider:

- Enabling TLS (see below) or running behind a reverse proxy (nginx, Caddy) with TLS termination
- Setting `MINDOODB_TRUST_PROXY` whenever a proxy, load balancer, or CDN fronts the server
- Setting `MINDOODB_ADMIN_ALLOWED_IPS` if `/system/*` should only be reachable from operator networks
- Using a process manager (PM2, systemd) for automatic restarts

### Rate limits

Defaults, all per minute:

| Tier | Limit | Keyed on |
|------|-------|----------|
| `auth` | 120 | tenant + principal + address |
| `sync` | 3000 | tenant + authenticated principal + address |
| `timestamps` | 10 burst, 500/day | tenant + principal + address |
| system routes | 30 | address |
| global fallback | sync + auth + 500 | address |

Override the configurable tiers in `config.json`:

```json
{
  "capabilities": { },
  "rateLimits": {
    "sync": { "windowMs": 60000, "max": 3000 },
    "global": { "windowMs": 60000, "max": 5000 }
  }
}
```

Two things are worth knowing before tuning these.

The **global limiter runs first**, so a global `max` below a tier's `max` replaces that tier — the tier's setting then means nothing. Leave `rateLimits.global` unset unless you want a hard cap; the default is derived from the tiers so it only catches traffic no tier claims. A shadowing value is honoured but logged as a warning at startup.

The **sync ceiling is per user, not per request-heavy page**. A host that opens several databases at once (six is normal for an app workspace) spends a few hundred requests per database on a cold open, all against one principal's budget. Clients smooth this themselves — every transport to a server shares one gate that bounds in-flight requests and honours `Retry-After` — but the ceiling still has to fit the burst, which is why the default is 3000 rather than a few hundred.

## Static File Serving

The server can serve static files from a local directory, which is useful for hosting a bootstrap UI for [distributed web applications](docs/distributed-webapps.md). When `--static-dir` is provided, two additional routes are available:

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/` | Redirects to `/statics/index.html` if the file exists (302), otherwise returns 404 |
| `GET` | `/statics/*` | Serves files from the configured static directory |

### Usage

```bash
MINDOODB_SERVER_PASSWORD_FILE=./.server-password pnpm server:dev -- --static-dir ./webapp-bootstrap
```

The static directory might contain a minimal bootstrap page that registers a service worker and triggers the initial MindooDB sync for a distributed web application:

```
webapp-bootstrap/
├── index.html          # Minimal HTML shell, registers the service worker
├── bootstrap.js        # Sync logic: check pointer DB, sync UI DB
├── sw.js               # Service worker: serves UI assets from IndexedDB
└── style.css           # Loading indicator styles
```

Path traversal is prevented by an explicit guard that rejects requests containing `..`, in addition to the built-in protection provided by Express's static middleware. Dotfiles (`.env`, `.git`, etc.) are not served.

## TLS / HTTPS

The server supports TLS directly via `--tls-cert` and `--tls-key` flags. No additional dependencies are required.

### Starting with TLS

```bash
MINDOODB_SERVER_PASSWORD_FILE=./.server-password pnpm server:dev -- \
  --tls-cert /etc/letsencrypt/live/sync.example.com/fullchain.pem \
  --tls-key /etc/letsencrypt/live/sync.example.com/privkey.pem \
  -p 443
```

Both flags must be provided together. The certificate file should be the full chain (PEM format).

### Free certificates with Let's Encrypt

#### Method A: Standalone (HTTP-01)

Certbot briefly binds port 80 to prove domain ownership. Best when port 80 is available.

```bash
# Install certbot (Ubuntu/Debian)
sudo apt install certbot

# Obtain certificate
sudo certbot certonly --standalone -d sync.example.com
```

Auto-renewal is handled by certbot's systemd timer, which runs automatically on most Linux distributions. After renewal, restart the server to pick up the new certificate.

#### Method B: DNS (DNS-01)

Prove ownership via a DNS TXT record. No port 80 required -- works behind firewalls and on non-standard ports.

**Automated (recommended for production)** -- use a DNS provider plugin so renewal is fully unattended:

```bash
# Example with Cloudflare
sudo apt install certbot python3-certbot-dns-cloudflare

# Create credentials file
cat > /etc/letsencrypt/cloudflare.ini << EOF
dns_cloudflare_api_token = your-cloudflare-api-token
EOF
chmod 600 /etc/letsencrypt/cloudflare.ini

# Obtain certificate
sudo certbot certonly --dns-cloudflare \
  --dns-cloudflare-credentials /etc/letsencrypt/cloudflare.ini \
  -d sync.example.com
```

With a DNS plugin, certbot creates and removes the TXT record via the provider's API automatically. The systemd timer handles renewal with zero manual intervention.

**Manual (testing only)** -- requires updating the DNS TXT record by hand every 90 days:

```bash
sudo certbot certonly --manual --preferred-challenges dns -d sync.example.com
# Certbot will ask you to create: _acme-challenge.sync.example.com TXT "..."
```

Available DNS plugins include Cloudflare, Route53, Google Cloud DNS, DigitalOcean, Linode, and OVH. See the [certbot documentation](https://eff-certbot.readthedocs.io/en/latest/using.html#dns-plugins) for the full list.

## Docker

The server ships with a multi-stage `Dockerfile` under `src/node/server/` that produces a minimal Alpine-based image. The build context must be the **repository root** so the library and server compile together.

**Recommended:** use `bash docker-setup.sh` for first-time setup, and `bash docker-setup.sh --update` for safe interactive updates to an existing deployment. The rest of this section covers manual Docker commands for advanced use cases.

### docker-compose.yml

The repository includes a `docker-compose.yml` that uses the default data paths (`../mindoodb-data`). `docker-setup.sh` writes a `docker-compose.override.yml` that docker compose merges automatically. It pins the container to your current host uid/gid so the non-root container can read the password file and write to the mounted data directory. On SELinux hosts it also adds the required mount suffixes.

The generated override contains either published port bindings or `network_mode: host`, depending on the Docker network prompt in `docker-setup.sh`:

- **bridge** (default on a VPS or laptop) — published ports. Supports binding all interfaces (`0.0.0.0`), a single IP (for example a VPN address), or both `127.0.0.1` and one extra IP.
- **host** (default on OpenWrt / GL.iNet, and when the existing override already uses it) — the process listens on the host stack. Needed when Docker's published bridge ports appear in `docker ps` but `curl http://localhost:1661/health` gets `Connection reset by peer` (fw4/nftables cannot hairpin DNAT). Portainer on these routers is usually started with `--net=host` for the same reason.

If you only changed application code and do not need to adjust ports or bind addresses, `docker compose up -d --build` is usually enough.

Linux **image builds** always use Docker host networking so `pnpm` can resolve `registry.npmjs.org`. That is independent of the runtime choice. To force the isolated default build network: `MINDOODB_DOCKER_BUILD_NETWORK=default bash docker-setup.sh`. Skip the runtime prompt with `MINDOODB_DOCKER_NETWORK=host` or `bridge`. Health checks use `/health` — `GET /` is 404 unless a static UI is configured.

### Container hardening

`docker-compose.yml` runs the server with a small attack surface, in case a flaw in Node or a dependency ever gives an attacker code execution inside the server process:

| Setting | Effect |
|---|---|
| non-root user (image, uid/gid from the override) | no root inside the container |
| `read_only: true` + `tmpfs: /tmp` | the program files cannot be changed; the server writes only to `/data` |
| `cap_drop: [ALL]` | no Linux capabilities (port 1661 needs none) |
| `security_opt: no-new-privileges` | setuid binaries cannot raise rights |
| `pids_limit: 512` | bounds runaway process creation |

These need nothing on the host and also work on OpenWrt routers. A memory limit depends on the host and on how large your tenants are, so none is set; add one in `docker-compose.override.yml` if you want it (`mem_limit: 2g`).

With plain `docker run`, the same flags are `--read-only --tmpfs /tmp:rw,noexec,nosuid,nodev,size=64m --cap-drop ALL --security-opt no-new-privileges --pids-limit 512`.

What the container can still reach is `/data`: the stores (end-to-end encrypted content, plus metadata) and the encrypted server identity, and the unlock password it was started with. Content keys never reach the server.

### Sandboxed runtime (gVisor)

The settings above confine the process, but it still talks to the host's Linux kernel directly. On a host that serves tenants of different organisations, [gVisor](https://gvisor.dev) adds a second boundary: the container's system calls go to a user-space kernel instead of the host's. It costs some I/O throughput and needs `runsc` installed on the host (x86-64 or arm64 Linux, not available on typical router firmware).

After [installing runsc](https://gvisor.dev/docs/user_guide/install/) and registering it with Docker (`runsc install`, restart Docker), add to `docker-compose.override.yml`:

```yaml
services:
  mindoodb:
    runtime: runsc
```

`docker compose up -d` then starts the same image under gVisor; check with `docker inspect --format '{{.HostConfig.Runtime}}' <container>`. Iroh (QUIC over UDP) and the on-disk stores work under gVisor's default settings in principle, but this combination is not part of the project's test suite — try it against a copy of your data first.

### Manual Docker commands (without docker-setup.sh)

If you prefer not to use the setup script, here are the individual steps:

```bash
# Build the image (--network host: needed on OpenWrt when docker0 cannot resolve DNS)
docker build --network host -f src/node/server/Dockerfile -t mindoodb-server .

# Create data directory and password file
mkdir -p ../mindoodb-data/server
printf '%s' 'your-secret' > ../mindoodb-data/.server_unlock
chmod 600 ../mindoodb-data/.server_unlock

# Initialize server identity (interactive — prompts for system admin creation)
# Run as your current host uid/gid so the container can read/write the bind mounts.
docker run --rm -it \
  --user "$(id -u):$(id -g)" \
  -v "$(pwd)/../mindoodb-data/server:/data" \
  -v "$(pwd)/../mindoodb-data/.server_unlock:/run/secrets/server_unlock:ro" \
  -e MINDOODB_SERVER_PASSWORD_FILE=/run/secrets/server_unlock \
  --entrypoint node \
  mindoodb-server dist/node/server/serverinit.js --data-dir /data --name server1/acme

# Start the server
docker compose up -d

# Verify
curl http://localhost:1661/health
```

On SELinux hosts, append `:Z` to the `/data` bind mount and `,Z` to the read-only password-file mount.

### Bind to a specific IP

Choose **bridge** at the Docker network prompt, then restrict the published mapping to a specific interface (e.g. a VPN) via the bind-address prompt. Update mode preserves the existing server identity, keybag, config, tenant data, and password file while regenerating `docker-compose.override.yml`.

If you also want local checks from the same host, answer `y` when asked whether to also bind `127.0.0.1`. The generated override will then contain both mappings.

Host networking always listens on `0.0.0.0` (the process shares the host stack). Use bridge when you need a single-IP publish.

### Publish on a different host port

On **bridge**, `docker-setup.sh` distinguishes between:

- the container port, which stays at `1661`
- the published host port, which you choose via the `Host port` prompt

On **host**, there is no port mapping: the listen-port prompt is passed as `--port` so the process binds that port on the host.

This is useful when an upstream proxy only supports standard web ports. Examples:

- default local/demo setup: `1661`
- Cloudflare proxy or direct HTTP on port 80: `80`
- alternate public port: `8080`

To change only the published or listen port for an existing deployment, rerun:

```bash
bash docker-setup.sh --update
```

Then enter the existing data directory and choose the network mode and port.

Avoid the overwrite path unless you intentionally want to replace `server.identity.json`. Replacing the server identity breaks the relationship to server-owned encrypted state such as `server.keybag`, so it should be treated as a destructive reinitialization step, not a normal upgrade.

### Additional flags

Environment variables and CLI flags can be added to `docker-compose.override.yml`:

```yaml
services:
  mindoodb:
    environment:
      # Replaces the built-in Haven origins; leave it out to keep them.
      MINDOODB_CORS_ORIGIN: "https://haven.mindoodb.com,https://haven-ext.mindoodb.com,https://otherserver.com"
      MINDOODB_ADMIN_ALLOWED_IPS: "127.0.0.1,10.0.0.0/8"
      # One proxy in front (e.g. Cloudflare); use 2 if nginx also fronts the origin.
      MINDOODB_TRUST_PROXY: "1"
    command: ["--port", "8443", "--auto-sync"]
    ports:
      - "0.0.0.0:8443:8443"
```

If `docker-setup.sh` needs to regenerate the override later, it first creates a timestamped backup such as `docker-compose.override.20260407-103000.yml` and tells you where to find it so custom settings can be merged forward if needed.

### Password handling

Prefer **`MINDOODB_SERVER_PASSWORD_FILE`** over **`MINDOODB_SERVER_PASSWORD`** so the plaintext secret is not stored in the process environment block (visible via `docker inspect`, `/proc/<pid>/environ`). The setup script and `docker-compose.yml` use file-based passwords by default. See [Server Security](docs/server-security.md) for details on Docker secrets.

## Development

From the **repository root** (where `README-server.md` lives):

### Build

```bash
pnpm build
```

### Run in development mode

```bash
MINDOODB_SERVER_PASSWORD_FILE=./.server-password pnpm server:dev -- -d ./data -p 1661
```

### Run built version

```bash
MINDOODB_SERVER_PASSWORD_FILE=./.server-password pnpm server:start -- -d ./data -p 1661
```

## Testing

The integration tests are located in the main MindooDB package at `src/__tests__/ExampleServer.test.ts`. Run them with:

```bash
# From the root mindoodb directory
pnpm test -- ExampleServer
```
