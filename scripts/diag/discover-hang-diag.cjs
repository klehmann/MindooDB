// Diagnose why a tenant's directory lookup never finishes (device discovery).
//
// Runs INSIDE the MindooDB container against a COPY of the data in /tmp, so the
// running server is not touched. Nothing leaves the server; the output lists
// only method names, timings and counts.
//
//   docker compose exec -T mindoodb node - kltest_1904 < discover-hang-diag.cjs
//
"use strict";
Error.stackTraceLimit = 60;
const fs = require("fs");
const path = require("path");

const tenantId = (process.argv[2] || "").toLowerCase();
if (!tenantId) {
  console.error("usage: node - <tenantId> < discover-hang-diag.cjs");
  process.exit(2);
}
const APP = process.env.MINDOODB_APP_DIR || "/app";
const DATA = process.env.MINDOODB_DATA_DIR || "/data";
const WORK = fs.mkdtempSync("/tmp/mindoodb-diag-");
const STEP_TIMEOUT_MS = Number(process.env.DIAG_TIMEOUT_MS || 30000);

// --- copy only what loading this one tenant needs -------------------------
for (const name of ["server.identity.json", "trusted-servers.json", "server.keybag"]) {
  const from = path.join(DATA, name);
  if (fs.existsSync(from)) fs.copyFileSync(from, path.join(WORK, name));
}
fs.cpSync(path.join(DATA, tenantId), path.join(WORK, tenantId), { recursive: true });

const passwordFile = process.env.MINDOODB_SERVER_PASSWORD_FILE;
const password = process.env.MINDOODB_SERVER_PASSWORD
  || (passwordFile && fs.existsSync(passwordFile) ? fs.readFileSync(passwordFile, "utf8").trim() : undefined);

// Quiet the library's own logging; we print our trace instead.
const origLog = console.log;
console.log = () => {};
console.info = () => {};
console.warn = () => {};
const out = (...a) => origLog(...a);

// --- tracing ----------------------------------------------------------------
let nextId = 1;
const open = new Map(); // id -> { name, started, depthPath }
const stats = new Map(); // name -> { calls, done, maxMs }
const stacks = []; // call stacks of directory-state lookups made inside a running state pass
const events = []; // last MAX_EVENTS lines
const MAX_EVENTS = 150;

function record(line) {
  events.push(line);
  if (events.length > MAX_EVENTS) events.shift();
}

function trace(proto, cls, name) {
  const orig = proto[name];
  if (typeof orig !== "function") {
    out(`(not found: ${cls}.${name})`);
    return;
  }
  proto[name] = function (...args) {
    const id = nextId++;
    const label = `${cls}.${name}`;
    const s = stats.get(label) || { calls: 0, done: 0, maxMs: 0 };
    s.calls++;
    stats.set(label, s);
    const started = Date.now();
    const openNow = [...open.values()].map((o) => o.label).slice(-6).join(" > ");
    if (
      /getDirectoryState(Head|At)$/.test(label) &&
      [...open.values()].some((o) => o.label === "Directory.runTimeTravelPass") &&
      stacks.length < 3
    ) {
      stacks.push(`#${id} ${label}\n${String(new Error().stack).split("\n").slice(2, 40).join("\n")}`);
    }
    open.set(id, { label, started, openNow });
    record(`${String(started % 100000).padStart(5)} → #${id} ${label}${openNow ? `   [open: ${openNow}]` : ""}`);
    const finish = (ok) => {
      const ms = Date.now() - started;
      open.delete(id);
      s.done++;
      s.maxMs = Math.max(s.maxMs, ms);
      record(`${String(Date.now() % 100000).padStart(5)} ← #${id} ${label} ${ok ? "ok" : "threw"} ${ms} ms`);
    };
    let result;
    try {
      result = orig.apply(this, args);
    } catch (error) {
      finish(false);
      throw error;
    }
    if (result && typeof result.then === "function") {
      return result.then(
        (v) => { finish(true); return v; },
        (e) => { finish(false); throw e; },
      );
    }
    finish(true);
    return result;
  };
}

const req = (p) => require(path.join(APP, "dist", p));
const { BaseMindooTenantDirectory } = req("core/BaseMindooTenantDirectory.js");
const { BaseMindooDB } = req("core/BaseMindooDB.js");
const { BaseMindooTenant } = req("core/BaseMindooTenant.js");
const { TenantManager } = req("node/server/TenantManager.js");

const D = BaseMindooTenantDirectory.prototype;
for (const m of [
  "getDirectoryDB", "updateUnifiedCache", "runUnifiedCachePass", "runTimeTravelPass",
  "getDirectoryStateHead", "getDirectoryStateAt", "loadDeviceCertificateIndex", "listAdminKeys",
  "getUserBySigningPublicKey", "listDiscoverySigningKeys", "resolveUsernameHashForSigningKey",
  "certifiedGrantInNode", "getTrustedWitnessKeysAt", "getDelegatedAdminKeyAt",
]) trace(D, "Directory", m);
const B = BaseMindooDB.prototype;
for (const m of [
  "syncStoreChanges", "resolveSignerUsernameHash", "ensurePersonalDocCreatorHash",
  "ensureUserdirectoryDocHash", "builtinSignerIsAdmin", "discoverRevisionEntries",
]) trace(B, `DB`, m);
const T = BaseMindooTenant.prototype;
for (const m of ["openDirectory", "openDB", "isAdminSigningKeyAt"]) trace(T, "Tenant", m);

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise.then((v) => ({ ok: true, v }), (e) => ({ ok: false, e })),
    new Promise((resolve) => { timer = setTimeout(() => resolve({ timeout: true }), ms); }),
  ]).finally(() => clearTimeout(timer));
}

function report(title) {
  out(`\n=== ${title} ===`);
  out("still running:");
  if (open.size === 0) out("  (none)");
  for (const [id, o] of open) out(`  #${id} ${o.label} for ${Date.now() - o.started} ms   [open when it started: ${o.openNow || "-"}]`);
  out("stacks of state lookups made while a state pass was running:");
  if (stacks.length === 0) out("  (none)");
  for (const s of stacks) out(s);
  out("calls (name: calls/finished, max ms):");
  for (const [name, s] of [...stats.entries()].sort()) out(`  ${name}: ${s.calls}/${s.done}, ${s.maxMs}`);
}

(async () => {
  out(`tenant ${tenantId}, copy in ${WORK}, password ${password ? "set" : "MISSING"}`);
  const tm = new TenantManager(WORK, password);
  const steps = [
    ["getTenant", () => tm.getTenant(tenantId)],
    ["getUserBySigningPublicKey(unknown key)", async () => {
      const { directory } = await tm.getTenant(tenantId);
      return directory.getUserBySigningPublicKey(
        "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=\n-----END PUBLIC KEY-----",
      );
    }],
    ["listDiscoverySigningKeys", async () => {
      const { directory } = await tm.getTenant(tenantId);
      return directory.listDiscoverySigningKeys();
    }],
  ];
  for (const [name, run] of steps) {
    const started = Date.now();
    const r = await withTimeout(run(), STEP_TIMEOUT_MS);
    const ms = Date.now() - started;
    if (r.timeout) {
      out(`\nSTEP ${name}: NO ANSWER after ${ms} ms`);
      report(`hang in ${name}`);
      break;
    }
    out(`\nSTEP ${name}: ${r.ok ? "ok" : `threw ${r.e && r.e.message}`} in ${ms} ms`);
  }
  if (stacks.length > 0) {
    out("\n=== stacks of state lookups made while a state pass was running ===");
    for (const st of stacks) out(st);
  }
  out(`\n=== trace (last ${MAX_EVENTS} events) ===`);
  for (const line of events) out(line);
  fs.rmSync(WORK, { recursive: true, force: true });
  process.exit(0);
})().catch((e) => {
  out("diag failed:", e && e.stack);
  fs.rmSync(WORK, { recursive: true, force: true });
  process.exit(1);
});
