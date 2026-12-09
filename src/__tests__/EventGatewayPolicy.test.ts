import { BaseMindooTenantFactory } from "../core/BaseMindooTenantFactory";
import { InMemoryContentAddressedStore } from "../core/appendonlystores/InMemoryContentAddressedStore";
import {
  ContentAddressedStoreFactory,
  CreateStoreResult,
  OpenStoreOptions,
  StoreKind,
  DEFAULT_TENANT_KEY_ID,
  PUBLIC_INFOS_KEY_ID,
  PrivateUserId,
  MindooTenant,
} from "../core/types";
import { KeyBag } from "../core/keys/KeyBag";
import { NodeCryptoAdapter } from "../node/crypto/NodeCryptoAdapter";
import { parseEventGatewayPolicy } from "../core/accesscontrol/directoryProjection";
import {
  isValidEventGatewayUrl,
  isValidEventSiteUrl,
  isValidMediaGatewayUrl,
  validateAccessPolicy,
  validateEventGatewayPolicy,
} from "../core/accesscontrol/types";

/**
 * Event gateway policy: the `events` block of the tenant default policy
 * (`acl_defaultpolicy`). It names the gateway an events app publishes through.
 * Clients read it with `getEventGatewayPolicy()`.
 */
class SharedInMemoryStoreFactory implements ContentAddressedStoreFactory {
  private stores = new Map<string, CreateStoreResult>();
  createStore(dbId: string, options?: OpenStoreOptions): CreateStoreResult {
    if (!this.stores.has(dbId)) {
      this.stores.set(dbId, {
        docStore: new InMemoryContentAddressedStore(dbId, StoreKind.docs, undefined, options),
        attachmentStore: new InMemoryContentAddressedStore(dbId, StoreKind.attachments, undefined, options),
      });
    }
    return this.stores.get(dbId)!;
  }
}

describe("parseEventGatewayPolicy / validateEventGatewayPolicy", () => {
  it("accepts bare https origins (http on loopback) only", () => {
    expect(isValidEventGatewayUrl("https://events.example.com")).toBe(true);
    expect(isValidEventGatewayUrl("https://events.example.com:8443")).toBe(true);
    expect(isValidEventGatewayUrl("http://127.0.0.1:4500")).toBe(true);
    expect(isValidEventGatewayUrl("http://localhost:4500")).toBe(true);
    expect(isValidEventGatewayUrl("http://events.example.com")).toBe(false);
    expect(isValidEventGatewayUrl("https://events.example.com/")).toBe(false);
    expect(isValidEventGatewayUrl("https://events.example.com/web")).toBe(false);
    expect(isValidEventGatewayUrl("https://user:pw@events.example.com")).toBe(false);
    expect(isValidEventGatewayUrl("https://events.example.com?x=1")).toBe(false);
    expect(isValidEventGatewayUrl("https://*.example.com")).toBe(false);
    expect(isValidEventGatewayUrl("events.example.com")).toBe(false);
  });

  it("keeps strings and drops malformed members when reading", () => {
    expect(parseEventGatewayPolicy({ gatewayUrl: " https://events.example.com " })).toEqual({ gatewayUrl: "https://events.example.com" });
    expect(parseEventGatewayPolicy({ gatewayUrl: 5 })).toEqual({});
    expect(parseEventGatewayPolicy(undefined)).toBeUndefined();
    expect(parseEventGatewayPolicy(["https://events.example.com"])).toBeUndefined();
    expect(
      parseEventGatewayPolicy({
        gatewayUrl: "https://eventgw1.example.com",
        eventsUrl: " https://e-acme.eventgw1.example.com ",
        bookingUrl: 7,
        other: "https://x.example",
      }),
    ).toEqual({ gatewayUrl: "https://eventgw1.example.com", eventsUrl: "https://e-acme.eventgw1.example.com" });
  });

  it("validates a block before it is written", () => {
    expect(() => validateEventGatewayPolicy({})).not.toThrow();
    expect(() => validateAccessPolicy({ events: { gatewayUrl: "https://events.example.com" } })).not.toThrow();
    expect(() => validateEventGatewayPolicy("https://events.example.com")).toThrow(/must be an object/);
    expect(() => validateEventGatewayPolicy({ gatewayUrl: "http://events.example.com" })).toThrow(/gatewayUrl/);
    expect(() => validateEventGatewayPolicy({ gatewayUrl: "https://events.example.com/x" })).toThrow(/gatewayUrl/);
    expect(() => validateEventGatewayPolicy({ gatewayUrl: "https://events.example.com", secret: "x" })).toThrow(/not a known field/);
  });

  it("accepts http on *.localhost for the gateway and the site addresses", () => {
    expect(isValidEventSiteUrl("https://events.acme.org")).toBe(true);
    expect(isValidEventSiteUrl("http://e-acme.localhost:4780")).toBe(true);
    expect(isValidEventSiteUrl("http://localhost:4780")).toBe(true);
    expect(isValidEventSiteUrl("http://e-acme.localhost:4780/")).toBe(false);
    expect(isValidEventSiteUrl("http://acme.org")).toBe(false);
    expect(isValidEventGatewayUrl("http://e-acme.localhost:4780")).toBe(true);
    expect(isValidEventGatewayUrl("http://gw.localhost")).toBe(true);
    expect(isValidEventGatewayUrl("http://gw.localhost:4780/")).toBe(false);
    expect(isValidEventGatewayUrl("http://gw.localhost:4780/admin")).toBe(false);
    expect(isValidEventGatewayUrl("http://user:pw@gw.localhost:4780")).toBe(false);
    expect(isValidEventGatewayUrl("http://*.localhost:4780")).toBe(false);
    expect(isValidEventGatewayUrl("http://localhost.example.com")).toBe(false);
    expect(isValidEventGatewayUrl("http://evil-localhost:4780")).toBe(false);
    expect(isValidEventGatewayUrl("ws://gw.localhost:4780")).toBe(false);
    expect(() => validateEventGatewayPolicy({ gatewayUrl: "http://gw.localhost:4780" })).not.toThrow();
  });

  it("keeps the media gateway on exact loopback hosts for http", () => {
    expect(isValidMediaGatewayUrl("http://localhost:4310")).toBe(true);
    expect(isValidMediaGatewayUrl("http://calls.localhost:4310")).toBe(false);
  });

  it("validates the site addresses eventsUrl and bookingUrl like gatewayUrl", () => {
    const gatewayUrl = "https://eventgw1.example.com";
    expect(() =>
      validateEventGatewayPolicy({ gatewayUrl, eventsUrl: "https://events.acme.org", bookingUrl: "https://b-acme.eventgw1.example.com" }),
    ).not.toThrow();
    expect(() => validateEventGatewayPolicy({ gatewayUrl: "http://localhost:4780", eventsUrl: "http://e-acme.localhost:4780" })).not.toThrow();
    expect(() => validateEventGatewayPolicy({ gatewayUrl, eventsUrl: "http://events.acme.org" })).toThrow(/events\.eventsUrl/);
    expect(() => validateEventGatewayPolicy({ gatewayUrl, eventsUrl: "https://acme.org/events" })).toThrow(/events\.eventsUrl/);
    expect(() => validateEventGatewayPolicy({ gatewayUrl, bookingUrl: "https://acme.org?x=1" })).toThrow(/events\.bookingUrl/);
    expect(() => validateEventGatewayPolicy({ gatewayUrl, bookingUrl: 5 })).toThrow(/events\.bookingUrl/);
    expect(() => validateEventGatewayPolicy({ eventsUrl: "https://events.acme.org" })).toThrow(/need events\.gatewayUrl/);
  });
});

describe("tenant event gateway policy (directory round trip)", () => {
  let factory: BaseMindooTenantFactory;
  const tenantId = "tenant-events-policy";
  let admin: PrivateUserId;
  const adminPassword = "adminpass123";
  let adminKeyBag: KeyBag;
  let member: PrivateUserId;
  const memberPassword = "memberpass123";
  let memberTenant: MindooTenant;

  type EventsDirectory = Awaited<ReturnType<MindooTenant["openDirectory"]>> & {
    setDefaultAccessPolicy(policy: Record<string, unknown>, key: string, password: string): Promise<unknown>;
    setDatabaseAccessPolicy(dbid: string, policy: Record<string, unknown>, key: string, password: string): Promise<unknown>;
    getEventGatewayPolicy(): Promise<{ gatewayUrl?: string; eventsUrl?: string; bookingUrl?: string } | null>;
    getMediaGatewayPolicy(): Promise<{ gatewayUrl?: string; mediaUrls?: string[] } | null>;
  };

  beforeEach(async () => {
    factory = new BaseMindooTenantFactory(new SharedInMemoryStoreFactory(), new NodeCryptoAdapter());
    admin = await factory.createUserId("CN=admin/O=events", adminPassword);
    adminKeyBag = new KeyBag(admin.userEncryptionKeyPair.privateKey, adminPassword, new NodeCryptoAdapter());
    await adminKeyBag.createDocKey(tenantId, PUBLIC_INFOS_KEY_ID);
    await adminKeyBag.createTenantKey(tenantId);

    member = await factory.createUserId("CN=member/O=events", memberPassword);
    const memberKeyBag = new KeyBag(member.userEncryptionKeyPair.privateKey, memberPassword, new NodeCryptoAdapter());
    await memberKeyBag.set("doc", tenantId, PUBLIC_INFOS_KEY_ID, (await adminKeyBag.get("doc", tenantId, PUBLIC_INFOS_KEY_ID))!);
    await memberKeyBag.set("doc", tenantId, DEFAULT_TENANT_KEY_ID, (await adminKeyBag.get("doc", tenantId, DEFAULT_TENANT_KEY_ID))!);
    memberTenant = await factory.openTenant(
      tenantId,
      admin.userSigningKeyPair.publicKey,
      admin.userEncryptionKeyPair.publicKey,
      member,
      memberPassword,
      memberKeyBag,
    );
    const directory = await memberTenant.openDirectory();
    await directory.registerUser(factory.toPublicUserId(admin), admin.userSigningKeyPair.privateKey, adminPassword);
    await directory.registerUser(factory.toPublicUserId(member), admin.userSigningKeyPair.privateKey, adminPassword);
  }, 90000);

  async function dir(): Promise<EventsDirectory> {
    return (await memberTenant.openDirectory()) as unknown as EventsDirectory;
  }

  const key = () => admin.userSigningKeyPair.privateKey as unknown as string;

  it("is null without a policy and without an events block", async () => {
    const d = await dir();
    expect(await d.getEventGatewayPolicy()).toBeNull();
    await d.setDefaultAccessPolicy({}, key(), adminPassword);
    expect(await d.getEventGatewayPolicy()).toBeNull();
  }, 90000);

  it("round-trips the block next to media, keeps it across other writes and clears it with {}", async () => {
    const d = await dir();
    await d.setDefaultAccessPolicy({ events: { gatewayUrl: "https://events.example.com" } }, key(), adminPassword);
    expect(await d.getEventGatewayPolicy()).toEqual({ gatewayUrl: "https://events.example.com" });

    await d.setDefaultAccessPolicy({ denyDocDelete: true, media: { gatewayUrl: "https://calls.example.com" } }, key(), adminPassword);
    expect(await d.getEventGatewayPolicy()).toEqual({ gatewayUrl: "https://events.example.com" });
    expect(await d.getMediaGatewayPolicy()).toEqual({ gatewayUrl: "https://calls.example.com" });

    await d.setDefaultAccessPolicy({ events: { gatewayUrl: "http://127.0.0.1:4500" } }, key(), adminPassword);
    expect(await d.getEventGatewayPolicy()).toEqual({ gatewayUrl: "http://127.0.0.1:4500" });
    await d.setDefaultAccessPolicy({ events: {} }, key(), adminPassword);
    expect(await d.getEventGatewayPolicy()).toBeNull();
    expect(await d.getMediaGatewayPolicy()).toEqual({ gatewayUrl: "https://calls.example.com" });
  }, 90000);

  it("round-trips the site addresses and replaces the block as a whole", async () => {
    const d = await dir();
    const block = {
      gatewayUrl: "https://eventgw1.example.com",
      eventsUrl: "https://events.acme.org",
      bookingUrl: "https://b-acme.eventgw1.example.com",
    };
    await d.setDefaultAccessPolicy({ events: block }, key(), adminPassword);
    expect(await d.getEventGatewayPolicy()).toEqual(block);
    await d.setDefaultAccessPolicy({ events: { gatewayUrl: block.gatewayUrl, bookingUrl: block.bookingUrl } }, key(), adminPassword);
    expect(await d.getEventGatewayPolicy()).toEqual({ gatewayUrl: block.gatewayUrl, bookingUrl: block.bookingUrl });
    await expect(
      d.setDefaultAccessPolicy({ events: { gatewayUrl: block.gatewayUrl, eventsUrl: "https://events.acme.org/web" } }, key(), adminPassword),
    ).rejects.toThrow(/eventsUrl/);
  }, 90000);

  it("is tenant-level only, applies with the master switch on, and refuses invalid origins", async () => {
    const d = await dir();
    await expect(
      d.setDatabaseAccessPolicy("main", { events: { gatewayUrl: "https://db-level.example" } }, key(), adminPassword),
    ).rejects.toThrow(/tenant-level/);
    await expect(
      d.setDefaultAccessPolicy({ events: { gatewayUrl: "https://events.example.com/path" } }, key(), adminPassword),
    ).rejects.toThrow(/gatewayUrl/);
    await d.setDefaultAccessPolicy(
      { events: { gatewayUrl: "https://events.example.com" }, disableAllAccessChecksAndPolicies: true },
      key(),
      adminPassword,
    );
    expect(await d.getEventGatewayPolicy()).toEqual({ gatewayUrl: "https://events.example.com" });
  }, 90000);
});
