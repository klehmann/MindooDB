// For run.sh: a system admin's key, and a login with it. Needs dist/ (npm run build).
//   node admin.mjs create <identity.json> <public.json>
//   node admin.mjs login <identity.json> <host> <port>
import dns from "node:dns";
import { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
const require = createRequire(import.meta.url);
const node = require("../../dist/node/index.js");
const core = require("../../dist/core/index.js");
console.log = () => {};
const cryptoAdapter = new node.NodeCryptoAdapter();
const [command, file, a, b] = process.argv.slice(2);
const password = "deploy-test";
if (command === "create") {
  const factory = new core.BaseMindooTenantFactory(new core.InMemoryContentAddressedStoreFactory(), cryptoAdapter);
  const identity = await factory.createUserId("cn=sysadmin/o=acme", password);
  writeFileSync(file, JSON.stringify(identity));
  writeFileSync(a, JSON.stringify(factory.toPublicUserId(identity), null, 2));
} else {
  // The host name is not in the DNS.
  const lookup = dns.lookup;
  dns.lookup = (name, options, done) => lookup(name === a ? "127.0.0.1" : name, options, done);
  const admin = new core.MindooDBServerAdmin({
    serverUrl: `https://${a}:${b}`,
    systemAdminUser: JSON.parse(readFileSync(file, "utf8")),
    systemAdminPassword: password,
    cryptoAdapter,
  });
  if (!Array.isArray(await admin.listTenants())) process.exit(1);
}
