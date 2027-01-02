import { InMemoryContentAddressedStoreFactory } from "../appendonlystores/InMemoryContentAddressedStoreFactory";
import { NodeCryptoAdapter } from "../node/crypto/NodeCryptoAdapter";
import { RSAEncryption } from "../core/crypto/RSAEncryption";
import { AuthenticationService } from "../core/appendonlystores/network/AuthenticationService";
import { ClientNetworkContentAddressedStore } from "../appendonlystores/network/ClientNetworkContentAddressedStore";
import { ServerNetworkContentAddressedStore } from "../appendonlystores/network/ServerNetworkContentAddressedStore";
import type { NetworkTransport } from "../core/appendonlystores/network/NetworkTransport";
import {
  NetworkError,
  NetworkErrorType,
  type NetworkEncryptedEntry,
  type AuthResult,
  type NetworkSyncCapabilities,
  type SessionEncryptedEntriesBatch,
  type StoreChangeEvent,
} from "../core/appendonlystores/network/types";
import { StoreKind } from "../core/types";
import type {
  StoreEntry,
  StoreEntryMetadata,
  MindooTenantDirectory,
  EncryptedPrivateKey,
  MindooDoc,
  StoreEntryType,
  StoreScanCursor,
  StoreScanFilters,
  StoreScanResult,
  StoreIdBloomSummary,
  StoreCompactionStatus,
} from "../core/types";
import { bloomMightContainId } from "../core/appendonlystores/bloom";
import { syncEntriesBetweenStores, type SyncScanCursorRecord } from "../core/appendonlystores/syncStores";
import { LogLevel, MindooLogger } from "../core/logging";
import type { PublicUserId } from "../core/userid";
import type { ContentAddressedStore, PutEntriesAck, StoreHead } from "../core/appendonlystores/types";

/**
 * Mock NetworkTransport that connects directly to a ServerNetworkContentAddressedStore
 * without actual network calls. Used for testing the client-server interaction.
 */
class MockNetworkTransport implements NetworkTransport {
  private static nextIdentity = 1;
  private server: ServerNetworkContentAddressedStore;
  private identity: string;

  constructor(server: ServerNetworkContentAddressedStore, identity = `mock-transport-${MockNetworkTransport.nextIdentity++}`) {
    this.server = server;
    this.identity = identity;
  }

  getIdentity(): string {
    return this.identity;
  }

  async requestChallenge(username: string): Promise<string> {
    return this.server.handleChallengeRequest(username);
  }

  async authenticate(challenge: string, signature: Uint8Array): Promise<AuthResult> {
    return this.server.handleAuthenticate(challenge, signature);
  }

  async findNewEntries(token: string, haveIds: string[]): Promise<StoreEntryMetadata[]> {
    return this.server.handleFindNewEntries(token, haveIds);
  }

  async findNewEntriesForDoc(token: string, haveIds: string[], docId: string): Promise<StoreEntryMetadata[]> {
    return this.server.handleFindNewEntriesForDoc(token, haveIds, docId);
  }

  async findEntries(
    token: string,
    type: StoreEntryType,
    creationDateFrom: number | null,
    creationDateUntil: number | null
  ): Promise<StoreEntryMetadata[]> {
    return this.server.handleFindEntries(token, type, creationDateFrom, creationDateUntil);
  }

  async getEntries(token: string, ids: string[]): Promise<NetworkEncryptedEntry[]> {
    return this.server.handleGetEntries(token, ids);
  }

  async getEntriesSessionWrapped(token: string, ids: string[]): Promise<SessionEncryptedEntriesBatch> {
    return this.server.handleGetEntriesSessionWrapped(token, ids);
  }

  async getStoreHead(token: string): Promise<StoreHead> {
    return this.server.handleGetStoreHead(token);
  }

  async getEntryMetadata(token: string, id: string): Promise<StoreEntryMetadata | null> {
    return this.server.handleGetEntryMetadata(token, id);
  }

  async putEntries(token: string, entries: StoreEntry[]): Promise<PutEntriesAck> {
    return this.server.handlePutEntries(token, entries);
  }

  async hasEntries(token: string, ids: string[]): Promise<string[]> {
    return this.server.handleHasEntries(token, ids);
  }

  async getAllIds(token: string): Promise<string[]> {
    return this.server.handleGetAllIds(token);
  }

  async resolveDependencies(token: string, startId: string, options?: Record<string, unknown>): Promise<string[]> {
    return this.server.handleResolveDependencies(token, startId, options);
  }

  async scanEntriesSince(
    token: string,
    cursor: StoreScanCursor | null,
    limit?: number,
    filters?: StoreScanFilters
  ): Promise<StoreScanResult> {
    return this.server.handleScanEntriesSince(token, cursor, limit, filters);
  }

  async getIdBloomSummary(token: string): Promise<StoreIdBloomSummary> {
    return this.server.handleGetIdBloomSummary(token);
  }

  async getCapabilities(token: string): Promise<NetworkSyncCapabilities> {
    return this.server.handleGetCapabilities(token);
  }

  async getCompactionStatus(token: string): Promise<StoreCompactionStatus> {
    return this.server.handleGetCompactionStatus(token);
  }

  async planDocumentMaterialization(
    token: string,
    docId: string,
    options?: { includeDiagnostics?: boolean }
  ) {
    return this.server.handlePlanDocumentMaterialization(token, docId, options);
  }

  async planDocumentMaterializationBatch(
    token: string,
    docIds: string[],
    options?: { includeDiagnostics?: boolean }
  ) {
    return this.server.handlePlanDocumentMaterializationBatch(token, docIds, options);
  }
}

describe("Network Sync", () => {
  let cryptoAdapter: NodeCryptoAdapter;

  beforeAll(() => {
    cryptoAdapter = new NodeCryptoAdapter();
  });

  describe("RSAEncryption", () => {
    let rsaEncryption: RSAEncryption;
    let publicKey: string;
    let privateKey: string;

    beforeAll(async () => {
      rsaEncryption = new RSAEncryption(cryptoAdapter);
      
      // Generate RSA key pair for testing
      const subtle = cryptoAdapter.getSubtle();
      const keyPair = await subtle.generateKey(
        {
          name: "RSA-OAEP",
          modulusLength: 3072,
          publicExponent: new Uint8Array([1, 0, 1]),
          hash: "SHA-256",
        },
        true,
        ["encrypt", "decrypt"]
      );

      // Export keys to PEM format
      const publicKeyBuffer = await subtle.exportKey("spki", keyPair.publicKey);
      const privateKeyBuffer = await subtle.exportKey("pkcs8", keyPair.privateKey);
      
      publicKey = arrayBufferToPEM(publicKeyBuffer, "PUBLIC KEY");
      privateKey = arrayBufferToPEM(privateKeyBuffer, "PRIVATE KEY");
    });

    test("should encrypt and decrypt small data", async () => {
      const originalData = new TextEncoder().encode("Hello, World!");
      
      const encrypted = await rsaEncryption.encrypt(originalData, publicKey);
      expect(encrypted.length).toBeGreaterThan(originalData.length);
      
      const decrypted = await rsaEncryption.decrypt(encrypted, privateKey);
      expect(new TextDecoder().decode(decrypted)).toBe("Hello, World!");
    });

    test("should encrypt and decrypt large data (hybrid encryption)", async () => {
      // Create data larger than RSA can handle directly (> 318 bytes for 3072-bit key)
      const originalData = new Uint8Array(10000);
      cryptoAdapter.getRandomValues(originalData);
      
      const encrypted = await rsaEncryption.encrypt(originalData, publicKey);
      expect(encrypted.length).toBeGreaterThan(originalData.length);
      
      const decrypted = await rsaEncryption.decrypt(encrypted, privateKey);
      expect(decrypted).toEqual(originalData);
    });

    test("should produce different ciphertext for same plaintext (random IV)", async () => {
      const originalData = new TextEncoder().encode("Same data");
      
      const encrypted1 = await rsaEncryption.encrypt(originalData, publicKey);
      const encrypted2 = await rsaEncryption.encrypt(originalData, publicKey);
      
      // Ciphertexts should be different due to random AES key and IV
      expect(encrypted1).not.toEqual(encrypted2);
      
      // But both should decrypt to the same value
      const decrypted1 = await rsaEncryption.decrypt(encrypted1, privateKey);
      const decrypted2 = await rsaEncryption.decrypt(encrypted2, privateKey);
      expect(decrypted1).toEqual(decrypted2);
    });
  });

  describe("AuthenticationService", () => {
    let authService: AuthenticationService;
    let mockDirectory: MockTenantDirectory;
    let userSigningKey: CryptoKeyPair;
    let userPublicKeyPem: string;

    beforeAll(async () => {
      // Create user signing key pair
      const subtle = cryptoAdapter.getSubtle();
      userSigningKey = await subtle.generateKey(
        { name: "Ed25519" },
        true,
        ["sign", "verify"]
      ) as CryptoKeyPair;

      // Export public key to PEM
      const publicKeyBuffer = await subtle.exportKey("spki", userSigningKey.publicKey);
      userPublicKeyPem = arrayBufferToPEM(publicKeyBuffer, "PUBLIC KEY");
    });

    beforeEach(() => {
      // Create mock directory with the test user
      mockDirectory = new MockTenantDirectory();
      mockDirectory.addUser("testuser", userPublicKeyPem, "dummy-encryption-key");
      
      authService = new AuthenticationService(
        cryptoAdapter,
        mockDirectory,
        "test-tenant",
        { challengeExpirationMs: 60000, tokenExpirationMs: 3600000 }
      );
    });

    test("should generate unique challenges", async () => {
      const challenge1 = await authService.generateChallenge("testuser");
      const challenge2 = await authService.generateChallenge("testuser");
      
      expect(challenge1).toBeDefined();
      expect(challenge2).toBeDefined();
      expect(challenge1).not.toBe(challenge2);
      
      // A v2 challenge: fixed prefix + random UUID v4 (122 bits of entropy, no timestamp)
      expect(challenge1).toMatch(/^mindoodb-auth-challenge\/v2:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    });

    test("should authenticate with valid signature", async () => {
      const challenge = await authService.generateChallenge("testuser");
      
      // Sign the challenge
      const subtle = cryptoAdapter.getSubtle();
      const signatureBuffer = await subtle.sign(
        { name: "Ed25519" },
        userSigningKey.privateKey,
        new TextEncoder().encode(challenge)
      );
      const signature = new Uint8Array(signatureBuffer);
      
      const result = await authService.authenticate(challenge, signature);
      
      expect(result.success).toBe(true);
      expect(result.token).toBeDefined();
      expect(result.error).toBeUndefined();
    });

    test("should reject invalid signature", async () => {
      const challenge = await authService.generateChallenge("testuser");
      
      // Use random bytes as signature
      const invalidSignature = cryptoAdapter.getRandomValues(new Uint8Array(64));
      
      const result = await authService.authenticate(challenge, invalidSignature);
      
      expect(result.success).toBe(false);
      expect(result.token).toBeUndefined();
      expect(result.error).toBeDefined();
    });

    test("should reject expired challenge", async () => {
      // Create auth service with very short expiration
      const shortExpiryAuthService = new AuthenticationService(
        cryptoAdapter,
        mockDirectory,
        "test-tenant",
        { challengeExpirationMs: 1, tokenExpirationMs: 3600000 }
      );
      
      const challenge = await shortExpiryAuthService.generateChallenge("testuser");
      
      // Wait for challenge to expire
      await sleep(10);
      
      const subtle = cryptoAdapter.getSubtle();
      const signatureBuffer = await subtle.sign(
        { name: "Ed25519" },
        userSigningKey.privateKey,
        new TextEncoder().encode(challenge)
      );
      
      const result = await shortExpiryAuthService.authenticate(challenge, new Uint8Array(signatureBuffer));
      
      expect(result.success).toBe(false);
      expect(result.error).toContain("expired");
    });

    test("should reject challenge reuse (single-use)", async () => {
      const challenge = await authService.generateChallenge("testuser");
      
      const subtle = cryptoAdapter.getSubtle();
      const signatureBuffer = await subtle.sign(
        { name: "Ed25519" },
        userSigningKey.privateKey,
        new TextEncoder().encode(challenge)
      );
      const signature = new Uint8Array(signatureBuffer);
      
      // First authentication should succeed
      const result1 = await authService.authenticate(challenge, signature);
      expect(result1.success).toBe(true);
      
      // Second authentication with same challenge should fail
      const result2 = await authService.authenticate(challenge, signature);
      expect(result2.success).toBe(false);
      expect(result2.error).toContain("used");
    });

    test("should validate issued tokens", async () => {
      const challenge = await authService.generateChallenge("testuser");
      
      const subtle = cryptoAdapter.getSubtle();
      const signatureBuffer = await subtle.sign(
        { name: "Ed25519" },
        userSigningKey.privateKey,
        new TextEncoder().encode(challenge)
      );
      
      const result = await authService.authenticate(challenge, new Uint8Array(signatureBuffer));
      expect(result.token).toBeDefined();
      
      const payload = await authService.validateToken(result.token!);
      expect(payload).not.toBeNull();
      expect(payload!.sub).toBe("testuser");
      expect(payload!.tenantId).toBe("test-tenant");
    });

    test("should reject tokens for revoked users", async () => {
      const challenge = await authService.generateChallenge("testuser");
      
      const subtle = cryptoAdapter.getSubtle();
      const signatureBuffer = await subtle.sign(
        { name: "Ed25519" },
        userSigningKey.privateKey,
        new TextEncoder().encode(challenge)
      );
      
      const result = await authService.authenticate(challenge, new Uint8Array(signatureBuffer));
      expect(result.token).toBeDefined();
      
      // Revoke the user
      mockDirectory.revokeUserForTest("testuser");
      
      // Token validation should fail now
      const payload = await authService.validateToken(result.token!);
      expect(payload).toBeNull();
    });
  });

  describe("ClientNetworkContentAddressedStore as Pure Remote Proxy", () => {
    let serverStore: ContentAddressedStore;
    let serverHandler: ServerNetworkContentAddressedStore;
    let clientStore: ClientNetworkContentAddressedStore;
    let mockTransport: MockNetworkTransport;
    let mockDirectory: MockTenantDirectory;
    let userSigningKeyPair: CryptoKeyPair;
    let userEncryptionKeyPair: CryptoKeyPair;
    let userSigningPublicKeyPem: string;
    let userEncryptionPublicKeyPem: string;
    let userEncryptionPrivateKeyPem: string;

    beforeAll(async () => {
      const subtle = cryptoAdapter.getSubtle();
      
      // Generate user signing key pair
      userSigningKeyPair = await subtle.generateKey(
        { name: "Ed25519" },
        true,
        ["sign", "verify"]
      ) as CryptoKeyPair;
      
      const signingPublicKeyBuffer = await subtle.exportKey("spki", userSigningKeyPair.publicKey);
      userSigningPublicKeyPem = arrayBufferToPEM(signingPublicKeyBuffer, "PUBLIC KEY");
      
      // Generate user encryption key pair
      userEncryptionKeyPair = await subtle.generateKey(
        {
          name: "RSA-OAEP",
          modulusLength: 3072,
          publicExponent: new Uint8Array([1, 0, 1]),
          hash: "SHA-256",
        },
        true,
        ["encrypt", "decrypt"]
      ) as CryptoKeyPair;
      
      const encryptionPublicKeyBuffer = await subtle.exportKey("spki", userEncryptionKeyPair.publicKey);
      userEncryptionPublicKeyPem = arrayBufferToPEM(encryptionPublicKeyBuffer, "PUBLIC KEY");
      
      const encryptionPrivateKeyBuffer = await subtle.exportKey("pkcs8", userEncryptionKeyPair.privateKey);
      userEncryptionPrivateKeyPem = arrayBufferToPEM(encryptionPrivateKeyBuffer, "PRIVATE KEY");
    });

    beforeEach(async () => {
      // Create server store
      const storeFactory = new InMemoryContentAddressedStoreFactory();
      const { docStore } = storeFactory.createStore("test-db");
      serverStore = docStore;
      
      // Create mock directory
      mockDirectory = new MockTenantDirectory();
      mockDirectory.addUser("testuser", userSigningPublicKeyPem, userEncryptionPublicKeyPem);
      
      // Create authentication service
      const authService = new AuthenticationService(
        cryptoAdapter,
        mockDirectory,
        "test-tenant"
      );
      
      // Create server handler
      serverHandler = new ServerNetworkContentAddressedStore(
        serverStore,
        mockDirectory,
        authService,
        cryptoAdapter
      );
      
      // Create mock transport
      mockTransport = new MockNetworkTransport(serverHandler);
      
      // Create client store (no local store - pure remote proxy)
      clientStore = new ClientNetworkContentAddressedStore(
        "test-db",
        StoreKind.docs,
        mockTransport,
        cryptoAdapter,
        "testuser",
        userSigningKeyPair.privateKey,
        userEncryptionPrivateKeyPem
      );
    });

    test("should find new entries from remote", async () => {
      // Add entries to server store
      const entry1 = createMockEntry("doc1", "hash1", 1000);
      const entry2 = createMockEntry("doc1", "hash2", 2000, ["hash1"]);
      await serverStore.putEntries([entry1]);
      await serverStore.putEntries([entry2]);
      
      // Query via client store
      const newEntries = await clientStore.findNewEntries([]);
      
      expect(newEntries.length).toBe(2);
      expect(newEntries.map((e: StoreEntryMetadata) => e.id)).toContain("hash1");
      expect(newEntries.map((e: StoreEntryMetadata) => e.id)).toContain("hash2");
    });

    test("should find new entries excluding already known hashes", async () => {
      // Add entries to server store
      const entry1 = createMockEntry("doc1", "hash1", 1000);
      const entry2 = createMockEntry("doc1", "hash2", 2000, ["hash1"]);
      await serverStore.putEntries([entry1]);
      await serverStore.putEntries([entry2]);
      
      // Query with hash1 already known
      const newEntries = await clientStore.findNewEntries(["hash1"]);
      
      expect(newEntries.length).toBe(1);
      expect(newEntries[0].id).toBe("hash2");
    });

    test("should get entries and decrypt them", async () => {
      // Add entry to server store
      const entry = createMockEntry("doc1", "hash1", 1000);
      await serverStore.putEntries([entry]);
      
      // Find and get entries
      const newEntries = await clientStore.findNewEntries([]);
      const retrievedEntries = await clientStore.getEntries(newEntries.map((e: StoreEntryMetadata) => e.id));
      
      expect(retrievedEntries.length).toBe(1);
      expect(retrievedEntries[0].id).toBe("hash1");
      expect(retrievedEntries[0].docId).toBe("doc1");
      // Payload should be decrypted
      expect(retrievedEntries[0].encryptedData).toEqual(entry.encryptedData);
    });

    test("should push entries to remote", async () => {
      // Server should be empty initially
      const initialHashes = await serverStore.getAllIds();
      expect(initialHashes.length).toBe(0);
      
      // Push an entry via client store (must use trusted user's public key)
      const entry = createMockEntry(
        "doc1", "hash1", 1000, [], userSigningPublicKeyPem,
        await signMockCiphertext(userSigningKeyPair.privateKey),
      );
      await clientStore.putEntries([entry]);
      
      // Server should now have the entry
      const finalHashes = await serverStore.getAllIds();
      expect(finalHashes.length).toBe(1);
      expect(finalHashes).toContain("hash1");
    });

    test("should get all entry hashes from remote", async () => {
      // Add entries to server store
      await serverStore.putEntries([createMockEntry("doc1", "hash1", 1000)]);
      await serverStore.putEntries([createMockEntry("doc1", "hash2", 2000)]);
      await serverStore.putEntries([createMockEntry("doc2", "hash3", 3000)]);
      
      // Query via client store
      const allHashes = await clientStore.getAllIds();
      
      expect(allHashes.length).toBe(3);
      expect(allHashes).toContain("hash1");
      expect(allHashes).toContain("hash2");
      expect(allHashes).toContain("hash3");
    });

    test("should scan entries via cursor from remote", async () => {
      await serverStore.putEntries([createMockEntry("doc1", "hash1", 1000)]);
      await serverStore.putEntries([createMockEntry("doc1", "hash2", 2000)]);
      await serverStore.putEntries([createMockEntry("doc2", "hash3", 3000)]);

      const page1 = await clientStore.scanEntriesSince!(null, 2);
      expect(page1.entries.length).toBe(2);
      expect(page1.hasMore).toBe(true);

      const page2 = await clientStore.scanEntriesSince!(page1.nextCursor, 2);
      expect(page2.entries.length).toBe(1);
      expect(page2.hasMore).toBe(false);

      // Every page reports the server store's epoch, matching its head.
      const head = await clientStore.getStoreHead!();
      expect(page1.epoch).toBe(head.epoch);
      expect(page2.epoch).toBe(head.epoch);
    });

    test("should get bloom summary from remote", async () => {
      await serverStore.putEntries([createMockEntry("doc1", "hash1", 1000)]);
      await serverStore.putEntries([createMockEntry("doc1", "hash2", 2000)]);

      const summary = await clientStore.getIdBloomSummary!();
      expect(summary.version).toBe("bloom-v1");
      expect(summary.totalIds).toBe(2);
      expect(bloomMightContainId(summary, "hash1")).toBe(true);
      expect(bloomMightContainId(summary, "hash2")).toBe(true);
    });

    test("should negotiate capabilities from remote", async () => {
      const caps = await clientStore.getCapabilities();
      expect(caps.protocolVersion).toBe("sync-v5");
      expect(caps.supportsCursorScan).toBe(true);
      expect(caps.supportsIdBloomSummary).toBe(true);
      expect(caps.supportsCompactionStatus).toBe(false);
      expect(caps.supportsMaterializationPlanning).toBe(true);
      expect(caps.supportsBatchMaterializationPlanning).toBe(true);
      expect(caps.supportsStoreHead).toBe(true);
      expect(caps.supportsSessionKeyWrap).toBe(true);
    });

    // --- sync-v5 phase 1: store head over the network ---

    test("should fetch the remote store head (epoch + maxReceiptOrder)", async () => {
      const headEmpty = await clientStore.getStoreHead();
      expect(typeof headEmpty.epoch).toBe("string");
      expect(headEmpty.epoch.length).toBeGreaterThan(0);
      expect(headEmpty.maxReceiptOrder).toBe(0);

      await serverStore.putEntries([createMockEntry("doc1", "hash1", 1000)]);
      await serverStore.putEntries([createMockEntry("doc1", "hash2", 2000, ["hash1"])]);

      const head = await clientStore.getStoreHead();
      expect(head.epoch).toBe(headEmpty.epoch);
      expect(head.maxReceiptOrder).toBe(2);
    });

    // --- sync-v5 phase 2: session-key transport encryption ---

    test("should get entries via the session-key format when the transport supports it", async () => {
      const entry1 = createMockEntry("doc1", "hash1", 1000);
      const entry2 = createMockEntry("doc1", "hash2", 2000, ["hash1"]);
      await serverStore.putEntries([entry1]);
      await serverStore.putEntries([entry2]);

      const sessionSpy = jest.spyOn(serverHandler, "handleGetEntriesSessionWrapped");
      const legacySpy = jest.spyOn(serverHandler, "handleGetEntries");

      const retrieved = await clientStore.getEntries(["hash1", "hash2"]);

      expect(sessionSpy).toHaveBeenCalledTimes(1);
      expect(legacySpy).not.toHaveBeenCalled();
      expect(retrieved.length).toBe(2);
      const byId = new Map(retrieved.map((e: StoreEntry) => [e.id, e]));
      expect(byId.get("hash1")!.encryptedData).toEqual(entry1.encryptedData);
      expect(byId.get("hash2")!.encryptedData).toEqual(entry2.encryptedData);
    });

    test("session-key batch wraps the key once and uses a distinct IV per entry", async () => {
      await serverStore.putEntries([createMockEntry("doc1", "hash1", 1000)]);
      await serverStore.putEntries([createMockEntry("doc1", "hash2", 2000, ["hash1"])]);

      // Capture the wire-format batch the server hands to the client while
      // the client performs a normal (authenticated) getEntries call.
      let batch: SessionEncryptedEntriesBatch | null = null;
      const original = serverHandler.handleGetEntriesSessionWrapped.bind(serverHandler);
      jest.spyOn(serverHandler, "handleGetEntriesSessionWrapped").mockImplementation(
        async (tok: string, ids: string[]) => {
          batch = await original(tok, ids);
          return batch;
        }
      );
      const retrieved = await clientStore.getEntries(["hash1", "hash2"]);
      expect(retrieved.length).toBe(2);
      expect(batch).not.toBeNull();
      const capturedBatch = batch as unknown as SessionEncryptedEntriesBatch;

      expect(capturedBatch.wrappedSessionKey.length).toBeGreaterThan(0);
      expect(capturedBatch.entries.length).toBe(2);
      const iv1 = Buffer.from(capturedBatch.entries[0].iv).toString("hex");
      const iv2 = Buffer.from(capturedBatch.entries[1].iv).toString("hex");
      expect(iv1).not.toBe(iv2);
      // Payloads are AES-GCM ciphertexts, never the raw stored bytes.
      for (const e of capturedBatch.entries) {
        expect(Buffer.from(e.sessionEncryptedPayload)).not.toEqual(Buffer.from(MOCK_ENCRYPTED_DATA));
      }
    });

    test("should fall back to the per-entry RSA format when the transport lacks session wrap", async () => {
      const entry = createMockEntry("doc1", "hash1", 1000);
      await serverStore.putEntries([entry]);

      // Simulate an older transport: capability is advertised but the
      // transport cannot issue the session-wrapped request.
      (mockTransport as unknown as { getEntriesSessionWrapped?: unknown }).getEntriesSessionWrapped = undefined;

      const legacySpy = jest.spyOn(serverHandler, "handleGetEntries");
      const retrieved = await clientStore.getEntries(["hash1"]);

      expect(legacySpy).toHaveBeenCalledTimes(1);
      expect(retrieved.length).toBe(1);
      expect(retrieved[0].encryptedData).toEqual(entry.encryptedData);
    });

    test("should fetch only payloads for entries the client just scanned", async () => {
      const entries = [
        createMockEntry("doc1", "hash1", 1000),
        createMockEntry("doc2", "hash2", 1001),
        createMockEntry("doc3", "hash3", 1002),
      ];
      await serverStore.putEntries(entries);

      // Binary transport with payload-only support (HTTP-layer capabilities
      // in production), backed by the session-wrapped server handler.
      const baseGetCapabilities = mockTransport.getCapabilities.bind(mockTransport);
      jest.spyOn(mockTransport, "getCapabilities").mockImplementation(async (token: string) => ({
        ...(await baseGetCapabilities(token)),
        supportsBinaryEntries: true,
        supportsPayloadOnlyEntries: true,
      }));
      const fullRequests: string[][] = [];
      const payloadRequests: string[][] = [];
      const transport = mockTransport as unknown as {
        getEntriesBinary: NetworkTransport["getEntriesBinary"];
        getEntryPayloadsBinary: NetworkTransport["getEntryPayloadsBinary"];
      };
      transport.getEntriesBinary = async (token, ids) => {
        fullRequests.push(ids);
        return serverHandler.handleGetEntriesSessionWrapped(token, ids);
      };
      transport.getEntryPayloadsBinary = async (token, ids) => {
        payloadRequests.push(ids);
        const batch = await serverHandler.handleGetEntriesSessionWrapped(token, ids);
        return {
          wrappedSessionKey: batch.wrappedSessionKey,
          entries: batch.entries.map((e) => ({
            id: e.id,
            iv: e.iv,
            sessionEncryptedPayload: e.sessionEncryptedPayload,
          })),
        };
      };

      const page = await clientStore.scanEntriesSince!(null, 2);
      expect(page.entries.map((e) => e.id)).toEqual(["hash1", "hash2"]);

      const retrieved = await clientStore.getEntries(["hash1", "hash2", "hash3"]);

      // Scanned ids travel payload-only; the unscanned one with full frames.
      expect(payloadRequests).toEqual([["hash1", "hash2"]]);
      expect(fullRequests).toEqual([["hash3"]]);
      const byId = new Map(retrieved.map((e) => [e.id, e]));
      for (const entry of entries) {
        const got = byId.get(entry.id)!;
        expect(got.encryptedData).toEqual(entry.encryptedData);
        expect(got.docId).toBe(entry.docId);
        expect(got.createdAt).toBe(entry.createdAt);
      }

      // Remembered metadata is used once: a repeat fetch takes full frames.
      await clientStore.getEntries(["hash1"]);
      expect(payloadRequests).toHaveLength(1);
      expect(fullRequests).toEqual([["hash3"], ["hash1"]]);
    });

    test("two concurrent fetches of the same scanned entries both succeed", async () => {
      const entries = [createMockEntry("doc1", "hash1", 1000), createMockEntry("doc2", "hash2", 1001)];
      await serverStore.putEntries(entries);
      const baseGetCapabilities = mockTransport.getCapabilities.bind(mockTransport);
      jest.spyOn(mockTransport, "getCapabilities").mockImplementation(async (token: string) => ({
        ...(await baseGetCapabilities(token)),
        supportsBinaryEntries: true,
        supportsPayloadOnlyEntries: true,
      }));
      const transport = mockTransport as unknown as {
        getEntriesBinary: NetworkTransport["getEntriesBinary"];
        getEntryPayloadsBinary: NetworkTransport["getEntryPayloadsBinary"];
      };
      transport.getEntriesBinary = async (token, ids) => serverHandler.handleGetEntriesSessionWrapped(token, ids);
      // Answers arrive in reverse order: the second request finishes first.
      let delay = 30;
      transport.getEntryPayloadsBinary = async (token, ids) => {
        const wait = delay;
        delay = 0;
        const batch = await serverHandler.handleGetEntriesSessionWrapped(token, ids);
        await new Promise((resolve) => setTimeout(resolve, wait));
        return {
          wrappedSessionKey: batch.wrappedSessionKey,
          entries: batch.entries.map((e) => ({ id: e.id, iv: e.iv, sessionEncryptedPayload: e.sessionEncryptedPayload })),
        };
      };

      await clientStore.scanEntriesSince!(null, 2);
      const [first, second] = await Promise.all([clientStore.getEntries(["hash1", "hash2"]), clientStore.getEntries(["hash1", "hash2"])]);
      expect(first.map((e) => e.id).sort()).toEqual(["hash1", "hash2"]);
      expect(second.map((e) => e.id).sort()).toEqual(["hash1", "hash2"]);
    });

    describe("answers that lack entries", () => {
      const ids = Array.from({ length: 5 }, (_, i) => `hash${i}`);
      /** The transport's answers, each changed by `change`; the requested ids. */
      const answers = (change: (batch: SessionEncryptedEntriesBatch, call: number) => void) => {
        const asked: string[][] = [];
        const original = mockTransport.getEntriesSessionWrapped.bind(mockTransport);
        jest.spyOn(mockTransport, "getEntriesSessionWrapped").mockImplementation(async (token, some) => {
          asked.push(some);
          const batch = await original(token, some);
          change(batch, asked.length);
          return batch;
        });
        return asked;
      };
      beforeEach(() => serverStore.putEntries(ids.map((id, i) => createMockEntry(`doc${i}`, id, 1000 + i))));

      test("fetches what a cut answer lacks", async () => {
        const asked = answers((batch, call) => void (call === 1 && batch.entries.splice(2)));
        expect((await clientStore.getEntries(ids)).map((entry) => entry.id)).toEqual(ids);
        expect(asked).toEqual([ids, ids.slice(2)]);
      });

      test("fails when the rest never arrives, and the cursor stays", async () => {
        const local = new InMemoryContentAddressedStoreFactory().createStore("local").docStore;
        const cursors = new Map<string, SyncScanCursorRecord>();
        const pull = () =>
          syncEntriesBetweenStores(clientStore, local, undefined, {
            logger: new MindooLogger(LogLevel.ERROR, "test", false),
            cursors: {
              get: (key) => cursors.get(key) ?? null,
              save: (key, record) => void cursors.set(key, record),
              delete: (key) => void cursors.delete(key),
            },
          });
        let broken = true;
        answers((batch) => {
          if (broken) batch.entries = batch.entries.filter((entry) => ids.indexOf(entry.id) < 2);
        });
        await expect(pull()).rejects.toThrow("left out 3 of 5 entries");
        broken = false;
        await pull();
        expect((await local.getAllIds()).sort()).toEqual(ids);
      });

      test("takes what the server does not have for left out", async () => {
        const asked = answers(() => {});
        expect((await clientStore.getEntries([...ids, "gone"])).map((entry) => entry.id)).toEqual(ids);
        expect(asked).toEqual([[...ids, "gone"], ["gone"]]);
      });
    });

    // --- sync-v5 phase 5: live change subscription via the client store ---

    test("should forward change events from the transport and stop on unsubscribe", async () => {
      const emitted: StoreChangeEvent[] = [];
      let activeSignal: AbortSignal | null = null;
      let openStreams = 0;

      // Advertise the capability (added at the HTTP layer in production) and
      // hand the client a controllable stream.
      const baseGetCapabilities = mockTransport.getCapabilities.bind(mockTransport);
      jest.spyOn(mockTransport, "getCapabilities").mockImplementation(async (token: string) => ({
        ...(await baseGetCapabilities(token)),
        supportsChangeEvents: true,
      }));
      (mockTransport as unknown as { subscribeToChanges: NetworkTransport["subscribeToChanges"] }).subscribeToChanges =
        async (_token, onEvent, options) => {
          openStreams++;
          activeSignal = options?.signal ?? null;
          onEvent({ dbId: "test-db", storeKind: "docs", maxReceiptOrder: 7 });
          // Keep the stream open until the subscriber aborts.
          await new Promise<void>((resolve) => {
            if (options?.signal?.aborted) return resolve();
            options?.signal?.addEventListener("abort", () => resolve());
          });
        };

      const unsubscribe = clientStore.subscribeToChanges((event) => emitted.push(event));

      // Wait for the first event to arrive through the async loop.
      await new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 2000;
        const poll = () => {
          if (emitted.length > 0) return resolve();
          if (Date.now() > deadline) return reject(new Error("No change event received"));
          setTimeout(poll, 10);
        };
        poll();
      });

      expect(openStreams).toBe(1);
      expect(emitted[0]).toMatchObject({ dbId: "test-db", storeKind: "docs", maxReceiptOrder: 7 });

      unsubscribe();
      expect(activeSignal).not.toBeNull();
      expect(activeSignal!.aborted).toBe(true);
    });

    test("should report every (re)connect so callers can catch up on missed changes", async () => {
      const baseGetCapabilities = mockTransport.getCapabilities.bind(mockTransport);
      jest.spyOn(mockTransport, "getCapabilities").mockImplementation(async (token: string) => ({
        ...(await baseGetCapabilities(token)),
        supportsChangeEvents: true,
      }));
      let opened = 0;
      // The first stream opens and then ends (server restart); the second one
      // stays open until the subscriber aborts.
      (mockTransport as unknown as { subscribeToChanges: NetworkTransport["subscribeToChanges"] }).subscribeToChanges =
        async (_token, _onEvent, options) => {
          opened++;
          options?.onOpen?.();
          if (opened === 1) return;
          await new Promise<void>((resolve) => {
            if (options?.signal?.aborted) return resolve();
            options?.signal?.addEventListener("abort", () => resolve());
          });
        };

      let connected = 0;
      const unsubscribe = clientStore.subscribeToChanges(() => undefined, {
        onConnected: () => {
          connected++;
        },
      });
      const deadline = Date.now() + 3000;
      while (connected < 2 && Date.now() < deadline) await sleep(20);

      expect(opened).toBe(2);
      expect(connected).toBe(2);
      unsubscribe();
    });

    test("should silently disable the subscription when change events are unsupported", async () => {
      // Default MockNetworkTransport: no supportsChangeEvents capability, no
      // subscribeToChanges method — the loop must exit without retry noise.
      const events: StoreChangeEvent[] = [];
      const unsubscribe = clientStore.subscribeToChanges((event) => events.push(event));
      await sleep(50);
      expect(events.length).toBe(0);
      unsubscribe();
    });

    test("should scan entries via cursor in remote receipt order", async () => {
      await serverStore.putEntries([createMockEntry("doc1", "hash-newer", 3000)]);
      await serverStore.putEntries([createMockEntry("doc1", "hash-older", 1000)]);

      const scanned = await clientStore.scanEntriesSince!(null, 10);
      expect(scanned.entries.map((entry) => entry.id)).toEqual(["hash-newer", "hash-older"]);
      expect(scanned.entries[0].createdAt).toBeGreaterThan(scanned.entries[1].createdAt);
      expect(scanned.entries[0].receiptOrder).toBe(1);
      expect(scanned.entries[1].receiptOrder).toBe(2);
    });

    test("should return fallback compaction status when remote does not expose it", async () => {
      const status = await clientStore.getCompactionStatus!();
      expect(status.enabled).toBe(false);
      expect(status.totalCompactions).toBe(0);
      expect(status.lastCompactionAt).toBeNull();
    });

    test("should fetch materialization plans from remote", async () => {
      const create = createMockEntry("doc-plan", "plan-a", 1000, [], "doc_create");
      const change = createMockEntry("doc-plan", "plan-b", 2000, ["plan-a"], "doc_change");
      await serverStore.putEntries([create, change]);

      const single = await clientStore.planDocumentMaterialization("doc-plan");
      expect(single.docId).toBe("doc-plan");
      expect(single.entryIdsToApply).toEqual(["plan-a", "plan-b"]);

      const batch = await clientStore.planDocumentMaterializationBatch(["doc-plan"]);
      expect(batch.plans.length).toBe(1);
      expect(batch.plans[0].entryIdsToApply).toEqual(["plan-a", "plan-b"]);
    });

    test("should fetch compaction status from remote when supported", async () => {
      const expected: StoreCompactionStatus = {
        enabled: true,
        compactionMinFiles: 32,
        compactionMaxBytes: 2048,
        totalCompactions: 3,
        totalCompactedFiles: 77,
        totalCompactedBytes: 100_000,
        totalCompactionDurationMs: 55,
        lastCompactionAt: Date.now(),
        lastCompactedFiles: 10,
        lastCompactedBytes: 12_000,
        lastCompactionDurationMs: 8,
      };
      (serverStore as ContentAddressedStore).getCompactionStatus = async () => expected;
      clientStore.clearAuthCache();

      const caps = await clientStore.getCapabilities();
      expect(caps.supportsCompactionStatus).toBe(true);
      const status = await clientStore.getCompactionStatus!();
      expect(status).toEqual(expected);
    });

    test("should find new entries for specific document", async () => {
      // Add entries for multiple documents
      await serverStore.putEntries([createMockEntry("doc1", "hash1", 1000)]);
      await serverStore.putEntries([createMockEntry("doc2", "hash2", 2000)]);
      await serverStore.putEntries([createMockEntry("doc1", "hash3", 3000)]);
      
      // Query for doc1 only
      const doc1Entries = await clientStore.findNewEntriesForDoc([], "doc1");
      
      expect(doc1Entries.length).toBe(2);
      expect(doc1Entries.map((e: StoreEntryMetadata) => e.id)).toContain("hash1");
      expect(doc1Entries.map((e: StoreEntryMetadata) => e.id)).toContain("hash3");
    });

    test("should cache authentication token", async () => {
      // Add an entry to server
      await serverStore.putEntries([createMockEntry("doc1", "hash1", 1000)]);
      
      // Multiple calls should reuse token
      await clientStore.findNewEntries([]);
      await clientStore.getAllIds();
      await clientStore.findNewEntries([]);
      
      // If token caching works, we shouldn't get authentication errors
    });

    test("should re-authenticate after token clear", async () => {
      // Add entries
      await serverStore.putEntries([createMockEntry("doc1", "hash1", 1000)]);
      
      // Query first time
      await clientStore.findNewEntries([]);
      
      // Clear auth cache
      clientStore.clearAuthCache();
      
      // Add more entries
      await serverStore.putEntries([createMockEntry("doc1", "hash2", 2000, ["hash1"])]);
      
      // Query again - should re-authenticate
      const entries = await clientStore.findNewEntries(["hash1"]);
      expect(entries.length).toBe(1);
    });

    test("should transparently re-authenticate once after invalid token", async () => {
      await serverStore.putEntries([createMockEntry("doc1", "hash1", 1000)]);

      await clientStore.findNewEntries([]);

      const requestChallengeSpy = jest.spyOn(mockTransport, "requestChallenge");
      const authenticateSpy = jest.spyOn(mockTransport, "authenticate");
      const originalFindNewEntries = mockTransport.findNewEntries.bind(mockTransport);
      let failOnce = true;
      jest.spyOn(mockTransport, "findNewEntries").mockImplementation(async (token, haveIds) => {
        if (failOnce) {
          failOnce = false;
          throw new NetworkError(NetworkErrorType.INVALID_TOKEN, "Invalid or expired token");
        }
        return originalFindNewEntries(token, haveIds);
      });

      const entries = await clientStore.findNewEntries([]);

      expect(entries.length).toBe(1);
      expect(requestChallengeSpy).toHaveBeenCalledTimes(1);
      expect(authenticateSpy).toHaveBeenCalledTimes(1);
    });

    test("should fail after a single retry when invalid token persists", async () => {
      await serverStore.putEntries([createMockEntry("doc1", "hash1", 1000)]);

      await clientStore.findNewEntries([]);

      const requestChallengeSpy = jest.spyOn(mockTransport, "requestChallenge");
      const authenticateSpy = jest.spyOn(mockTransport, "authenticate");
      const findNewEntriesSpy = jest.spyOn(mockTransport, "findNewEntries").mockRejectedValue(
        new NetworkError(NetworkErrorType.INVALID_TOKEN, "Invalid or expired token")
      );

      await expect(clientStore.findNewEntries([])).rejects.toMatchObject({
        name: "NetworkError",
        type: NetworkErrorType.INVALID_TOKEN,
        message: "Invalid or expired token",
      });
      expect(findNewEntriesSpy).toHaveBeenCalledTimes(2);
      expect(requestChallengeSpy).toHaveBeenCalledTimes(1);
      expect(authenticateSpy).toHaveBeenCalledTimes(1);
    });

    test("should share a single re-authentication across parallel invalid-token retries", async () => {
      await serverStore.putEntries([createMockEntry("doc1", "hash1", 1000)]);

      await clientStore.findNewEntries([]);

      const requestChallengeSpy = jest.spyOn(mockTransport, "requestChallenge");
      const authenticateSpy = jest.spyOn(mockTransport, "authenticate");
      const originalFindNewEntries = mockTransport.findNewEntries.bind(mockTransport);
      let invalidTokenResponses = 0;
      jest.spyOn(mockTransport, "findNewEntries").mockImplementation(async (token, haveIds) => {
        if (invalidTokenResponses < 2) {
          invalidTokenResponses += 1;
          await sleep(10);
          throw new NetworkError(NetworkErrorType.INVALID_TOKEN, "Invalid or expired token");
        }
        return originalFindNewEntries(token, haveIds);
      });

      const [first, second] = await Promise.all([
        clientStore.findNewEntries([]),
        clientStore.findNewEntries([]),
      ]);

      expect(first.length).toBe(1);
      expect(second.length).toBe(1);
      expect(requestChallengeSpy).toHaveBeenCalledTimes(1);
      expect(authenticateSpy).toHaveBeenCalledTimes(1);
    });

    test("should reuse one authentication across store instances for the same tenant identity", async () => {
      await serverStore.putEntries([createMockEntry("doc1", "hash1", 1000)]);

      const sharedTransportIdentity = "shared-auth-scope";
      const transportA = new MockNetworkTransport(serverHandler, sharedTransportIdentity);
      const transportB = new MockNetworkTransport(serverHandler, sharedTransportIdentity);
      const firstStore = new ClientNetworkContentAddressedStore(
        "test-db",
        StoreKind.docs,
        transportA,
        cryptoAdapter,
        "testuser",
        userSigningKeyPair.privateKey,
        userEncryptionPrivateKeyPem
      );
      const secondStore = new ClientNetworkContentAddressedStore(
        "test-db",
        StoreKind.docs,
        transportB,
        cryptoAdapter,
        "testuser",
        userSigningKeyPair.privateKey,
        userEncryptionPrivateKeyPem
      );

      const challengeSpyA = jest.spyOn(transportA, "requestChallenge");
      const challengeSpyB = jest.spyOn(transportB, "requestChallenge");
      const authenticateSpyA = jest.spyOn(transportA, "authenticate");
      const authenticateSpyB = jest.spyOn(transportB, "authenticate");

      const [first, second] = await Promise.all([
        firstStore.findNewEntries([]),
        secondStore.findNewEntries([]),
      ]);

      expect(first.length).toBe(1);
      expect(second.length).toBe(1);
      expect(challengeSpyA.mock.calls.length + challengeSpyB.mock.calls.length).toBe(1);
      expect(authenticateSpyA.mock.calls.length + authenticateSpyB.mock.calls.length).toBe(1);
    });

    test("a store that joined another store's authentication authenticates again once that token expires", async () => {
      await serverStore.putEntries([createMockEntry("doc1", "hash1", 1000)]);

      const sharedTransportIdentity = "shared-auth-expiry-scope";
      const transportA = new MockNetworkTransport(serverHandler, sharedTransportIdentity);
      const transportB = new MockNetworkTransport(serverHandler, sharedTransportIdentity);
      const makeStore = (transport: MockNetworkTransport) =>
        new ClientNetworkContentAddressedStore(
          "test-db",
          StoreKind.docs,
          transport,
          cryptoAdapter,
          "testuser",
          userSigningKeyPair.privateKey,
          userEncryptionPrivateKeyPem,
        );
      const owner = makeStore(transportA);
      const joiner = makeStore(transportB);

      // The joiner waits on the owner's in-flight authentication.
      await Promise.all([owner.findNewEntries([]), joiner.findNewEntries([])]);

      // Two hours later the first token has expired on both sides.
      const realNow = Date.now;
      const later = realNow() + 2 * 60 * 60 * 1000;
      const nowSpy = jest.spyOn(Date, "now").mockImplementation(() => later);
      try {
        const authenticateSpyA = jest.spyOn(transportA, "authenticate");
        const authenticateSpyB = jest.spyOn(transportB, "authenticate");
        const entries = await joiner.findNewEntries([]);
        expect(entries.length).toBe(1);
        expect(authenticateSpyA.mock.calls.length + authenticateSpyB.mock.calls.length).toBe(1);
      } finally {
        nowSpy.mockRestore();
      }
    });

    test("should coalesce concurrent capability fetches", async () => {
      const getCapabilitiesSpy = jest.spyOn(mockTransport, "getCapabilities");

      const [first, second] = await Promise.all([
        clientStore.getCapabilities(),
        clientStore.getCapabilities(),
      ]);

      expect(first).toEqual(second);
      expect(getCapabilitiesSpy).toHaveBeenCalledTimes(1);
    });

    test("shares capabilities across store instances only when the transport identity is known", async () => {
      const sharedIdentity = "shared-caps-scope";
      const transportA = new MockNetworkTransport(serverHandler, sharedIdentity);
      const transportB = new MockNetworkTransport(serverHandler, sharedIdentity);
      const firstStore = new ClientNetworkContentAddressedStore(
        "test-db",
        StoreKind.docs,
        transportA,
        cryptoAdapter,
        "testuser",
        userSigningKeyPair.privateKey,
        userEncryptionPrivateKeyPem,
      );
      const secondStore = new ClientNetworkContentAddressedStore(
        "test-db",
        StoreKind.docs,
        transportB,
        cryptoAdapter,
        "testuser",
        userSigningKeyPair.privateKey,
        userEncryptionPrivateKeyPem,
      );
      const spyA = jest.spyOn(transportA, "getCapabilities");
      const spyB = jest.spyOn(transportB, "getCapabilities");

      await firstStore.getCapabilities();
      await secondStore.getCapabilities();

      expect(spyA.mock.calls.length + spyB.mock.calls.length).toBe(1);
    });

    // --- Per-user revoked-key blacklist (docs/accesscontrol.md §13.3) ---

    /**
     * Build an independent server+client pair whose server enforces a fixed
     * revoked-key set, reusing the describe's user key material. The resolver
     * ignores the principal (returns the same set for any signing key) so the
     * test focuses on the per-entry filtering/rejection behaviour.
     */
    async function buildBlacklistPair(storeId: string, revoked: string[]) {
      const factory = new InMemoryContentAddressedStoreFactory();
      const { docStore } = factory.createStore(storeId);
      const dir = new MockTenantDirectory();
      dir.addUser("testuser", userSigningPublicKeyPem, userEncryptionPublicKeyPem);
      const auth = new AuthenticationService(cryptoAdapter, dir, "test-tenant");
      const handler = new ServerNetworkContentAddressedStore(
        docStore,
        dir,
        auth,
        cryptoAdapter,
        undefined,
        { revokedKeyResolver: async () => new Set(revoked) },
      );
      const transport = new MockNetworkTransport(handler);
      const client = new ClientNetworkContentAddressedStore(
        storeId,
        StoreKind.docs,
        transport,
        cryptoAdapter,
        "testuser",
        userSigningKeyPair.privateKey,
        userEncryptionPrivateKeyPem,
      );
      return { docStore, client };
    }

    const NO_SIG = new Uint8Array([1, 2, 3, 4]);

    test("silently omits entries whose decryptionKeyId is revoked on pull", async () => {
      const { docStore, client } = await buildBlacklistPair("test-db", ["revoked-key"]);
      await docStore.putEntries([
        createMockEntry("doc1", "keep", 1000, [], "mock-public-key", NO_SIG, "default"),
      ]);
      await docStore.putEntries([
        createMockEntry("doc2", "drop", 2000, [], "mock-public-key", NO_SIG, "revoked-key"),
      ]);

      const newEntries = await client.findNewEntries([]);
      expect(newEntries.map((e: StoreEntryMetadata) => e.id)).toEqual(["keep"]);

      expect(await client.getAllIds()).toEqual(["keep"]);

      // Even when the client already knows the revoked id, the server never
      // hands back its bytes (fail-closed on the data-serving path).
      const fetched = await client.getEntries(["keep", "drop"]);
      expect(fetched.map((e: StoreEntry) => e.id)).toEqual(["keep"]);

      // Metadata for a revoked id is withheld too.
      expect(await client.getEntryMetadata!("drop")).toBeNull();
      expect((await client.getEntryMetadata!("keep"))?.id).toBe("keep");
    });

    test("rejects a push carrying a revoked decryptionKeyId", async () => {
      const { docStore, client } = await buildBlacklistPair("test-db", ["revoked-key"]);
      const signature = await signMockCiphertext(userSigningKeyPair.privateKey);

      const revokedEntry = createMockEntry(
        "doc1", "h1", 1000, [], userSigningPublicKeyPem, signature, "revoked-key",
      );
      // Reported per entry, not as a failed batch: the revoked key is a
      // property of this entry, so refusing it must not stop everything behind
      // it from syncing.
      const ack = await client.putEntries([revokedEntry]);
      expect(ack.receipts).toEqual([]);
      expect(ack.rejected).toEqual([
        {
          id: "h1",
          reason: expect.stringContaining("revoked decryptionKeyId"),
          rejectionClass: "revoked-key",
        },
      ]);
      expect(await docStore.getAllIds()).toEqual([]);

      // A push under a non-revoked key still succeeds.
      const okEntry = createMockEntry(
        "doc1", "h2", 1000, [], userSigningPublicKeyPem, signature, "default",
      );
      await client.putEntries([okEntry]);
      expect(await docStore.getAllIds()).toEqual(["h2"]);
    });

    // --- Per-entry rejection of signature-class failures (sync-v5) ---

    test("skips an entry with an invalid author signature and stores the rest of the batch", async () => {
      const { docStore, client } = await buildBlacklistPair("test-db", []);
      const signature = await signMockCiphertext(userSigningKeyPair.privateKey);

      const good = createMockEntry("doc1", "good", 1000, [], userSigningPublicKeyPem, signature);
      // Trusted author key, but a garbage signature: previously this failed
      // the whole batch with INVALID_SIGNATURE and permanently blocked the
      // push; now the server skips the entry and reports it in the ack.
      const bad = createMockEntry("doc1", "bad", 2000, [], userSigningPublicKeyPem, NO_SIG);

      const ack = await client.putEntries([good, bad]);
      expect(ack.receipts.map((r) => r.id)).toEqual(["good"]);
      expect(ack.rejected).toEqual([
        {
          id: "bad",
          reason: expect.stringContaining("invalid author signature"),
          rejectionClass: "signature",
        },
      ]);
      expect(await docStore.getAllIds()).toEqual(["good"]);
    });

    test("never blacklists the directory store (its policy must always sync)", async () => {
      const { docStore, client } = await buildBlacklistPair("directory", ["revoked-key"]);
      await docStore.putEntries([
        createMockEntry("doc1", "dir-entry", 1000, [], "mock-public-key", NO_SIG, "revoked-key"),
      ]);
      // "revoked-key" is in the set, but the directory store is exempt.
      const newEntries = await client.findNewEntries([]);
      expect(newEntries.map((e: StoreEntryMetadata) => e.id)).toEqual(["dir-entry"]);
    });
  });

  describe("Sync-Based Usage (Local + Remote Stores)", () => {
    let serverStore: ContentAddressedStore;
    let localStore: ContentAddressedStore;
    let serverHandler: ServerNetworkContentAddressedStore;
    let remoteStore: ClientNetworkContentAddressedStore;
    let mockDirectory: MockTenantDirectory;
    let userSigningKeyPair: CryptoKeyPair;
    let userEncryptionKeyPair: CryptoKeyPair;
    let userSigningPublicKeyPem: string;
    let userEncryptionPublicKeyPem: string;
    let userEncryptionPrivateKeyPem: string;

    beforeAll(async () => {
      const subtle = cryptoAdapter.getSubtle();
      
      // Generate user signing key pair
      userSigningKeyPair = await subtle.generateKey(
        { name: "Ed25519" },
        true,
        ["sign", "verify"]
      ) as CryptoKeyPair;
      
      const signingPublicKeyBuffer = await subtle.exportKey("spki", userSigningKeyPair.publicKey);
      userSigningPublicKeyPem = arrayBufferToPEM(signingPublicKeyBuffer, "PUBLIC KEY");
      
      // Generate user encryption key pair
      userEncryptionKeyPair = await subtle.generateKey(
        {
          name: "RSA-OAEP",
          modulusLength: 3072,
          publicExponent: new Uint8Array([1, 0, 1]),
          hash: "SHA-256",
        },
        true,
        ["encrypt", "decrypt"]
      ) as CryptoKeyPair;
      
      const encryptionPublicKeyBuffer = await subtle.exportKey("spki", userEncryptionKeyPair.publicKey);
      userEncryptionPublicKeyPem = arrayBufferToPEM(encryptionPublicKeyBuffer, "PUBLIC KEY");
      
      const encryptionPrivateKeyBuffer = await subtle.exportKey("pkcs8", userEncryptionKeyPair.privateKey);
      userEncryptionPrivateKeyPem = arrayBufferToPEM(encryptionPrivateKeyBuffer, "PRIVATE KEY");
    });

    beforeEach(async () => {
      // Create stores
      const storeFactory = new InMemoryContentAddressedStoreFactory();
      const serverStoreResult = storeFactory.createStore("test-db");
      const localStoreResult = storeFactory.createStore("test-db");
      serverStore = serverStoreResult.docStore;
      localStore = localStoreResult.docStore;
      
      // Create mock directory
      mockDirectory = new MockTenantDirectory();
      mockDirectory.addUser("testuser", userSigningPublicKeyPem, userEncryptionPublicKeyPem);
      
      // Create authentication service
      const authService = new AuthenticationService(
        cryptoAdapter,
        mockDirectory,
        "test-tenant"
      );
      
      // Create server handler
      serverHandler = new ServerNetworkContentAddressedStore(
        serverStore,
        mockDirectory,
        authService,
        cryptoAdapter
      );
      
      // Create mock transport
      const mockTransport = new MockNetworkTransport(serverHandler);
      
      // Create remote store (ClientNetworkContentAddressedStore as pure remote proxy)
      remoteStore = new ClientNetworkContentAddressedStore(
        "test-db",
        StoreKind.docs,
        mockTransport,
        cryptoAdapter,
        "testuser",
        userSigningKeyPair.privateKey,
        userEncryptionPrivateKeyPem
      );
    });

    test("should pull entries from remote to local (simulates MindooDB.pullChangesFrom)", async () => {
      // Add entries to server
      await serverStore.putEntries([createMockEntry("doc1", "hash1", 1000)]);
      await serverStore.putEntries([createMockEntry("doc1", "hash2", 2000, ["hash1"])]);
      await serverStore.putEntries([createMockEntry("doc2", "hash3", 3000)]);
      
      // Local should be empty
      expect((await localStore.getAllIds()).length).toBe(0);
      
      // Simulate MindooDB.pullChangesFrom logic:
      // 1. Get local hashes
      const localHashes = await localStore.getAllIds();
      
      // 2. Find new entries from remote
      const newEntryMetadata = await remoteStore.findNewEntries(localHashes);
      
      // 3. Get the entries from remote
      const newEntries = await remoteStore.getEntries(newEntryMetadata.map((em: StoreEntryMetadata) => em.id));
      
      // 4. Put to local
      await localStore.putEntries(newEntries);
      
      // Local should now have all entries
      const finalLocalHashes = await localStore.getAllIds();
      expect(finalLocalHashes.length).toBe(3);
      expect(finalLocalHashes).toContain("hash1");
      expect(finalLocalHashes).toContain("hash2");
      expect(finalLocalHashes).toContain("hash3");
    });

    test("should push entries from local to remote (simulates MindooDB.pushChangesTo)", async () => {
      // Add entries to local (must use trusted user's public key)
      const pushSig = await signMockCiphertext(userSigningKeyPair.privateKey);
      await localStore.putEntries([createMockEntry("doc1", "hash1", 1000, [], userSigningPublicKeyPem, pushSig)]);
      await localStore.putEntries([createMockEntry("doc1", "hash2", 2000, ["hash1"], userSigningPublicKeyPem, pushSig)]);
      
      // Server should be empty
      expect((await serverStore.getAllIds()).length).toBe(0);
      
      // Simulate MindooDB.pushChangesTo logic:
      // 1. Get remote hashes
      const remoteHashes = await remoteStore.getAllIds();
      
      // 2. Find new entries in local that remote doesn't have
      const newEntryMetadata = await localStore.findNewEntries(remoteHashes);
      
      // 3. Get the entries from local
      const newEntries = await localStore.getEntries(newEntryMetadata.map(em => em.id));
      
      // 4. Push to remote
      await remoteStore.putEntries(newEntries);
      
      // Server should now have all entries
      const finalServerHashes = await serverStore.getAllIds();
      expect(finalServerHashes.length).toBe(2);
      expect(finalServerHashes).toContain("hash1");
      expect(finalServerHashes).toContain("hash2");
    });

    test("should handle bidirectional sync", async () => {
      // Add some entries to server (must use trusted user's public key)
      const bidiSig = await signMockCiphertext(userSigningKeyPair.privateKey);
      await serverStore.putEntries([createMockEntry("doc1", "server-hash1", 1000, [], userSigningPublicKeyPem, bidiSig)]);
      
      // Add some entries to local (must use trusted user's public key)
      await localStore.putEntries([createMockEntry("doc2", "local-hash1", 2000, [], userSigningPublicKeyPem, bidiSig)]);
      
      // Pull from server to local
      const localHashes = await localStore.getAllIds();
      const serverNewMeta = await remoteStore.findNewEntries(localHashes);
      const serverNewEntries = await remoteStore.getEntries(serverNewMeta.map((em: StoreEntryMetadata) => em.id));
      await localStore.putEntries(serverNewEntries);
      
      // Push from local to server
      const remoteHashes = await remoteStore.getAllIds();
      const localNewMeta = await localStore.findNewEntries(remoteHashes);
      const localNewEntries = await localStore.getEntries(localNewMeta.map(em => em.id));
      await remoteStore.putEntries(localNewEntries);
      
      // Both should now have both entries
      const finalLocalHashes = await localStore.getAllIds();
      const finalServerHashes = await serverStore.getAllIds();
      
      expect(finalLocalHashes.length).toBe(2);
      expect(finalServerHashes.length).toBe(2);
      
      expect(finalLocalHashes).toContain("server-hash1");
      expect(finalLocalHashes).toContain("local-hash1");
      expect(finalServerHashes).toContain("server-hash1");
      expect(finalServerHashes).toContain("local-hash1");
    });

    test("should only sync new entries (incremental sync)", async () => {
      // Initial sync: add entry to both
      const entry1 = createMockEntry("doc1", "hash1", 1000);
      await serverStore.putEntries([entry1]);
      await localStore.putEntries([entry1]);
      
      // Add new entry to server only
      const entry2 = createMockEntry("doc1", "hash2", 2000, ["hash1"]);
      await serverStore.putEntries([entry2]);
      
      // Pull should only get the new entry
      const localHashes = await localStore.getAllIds();
      const newEntryMeta = await remoteStore.findNewEntries(localHashes);
      
      expect(newEntryMeta.length).toBe(1);
      expect(newEntryMeta[0].id).toBe("hash2");
    });
  });
});

// Helper functions

function arrayBufferToPEM(buffer: ArrayBuffer, type: string): string {
  const base64 = Buffer.from(buffer).toString("base64");
  const lines = base64.match(/.{1,64}/g) || [];
  return `-----BEGIN ${type}-----\n${lines.join("\n")}\n-----END ${type}-----`;
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Shared crypto + fixed payload so the server-side contentHash/signature checks
// (audit findings #1/#5) can be satisfied deterministically in tests.
const mockSubtle = new NodeCryptoAdapter().getSubtle();
const MOCK_ENCRYPTED_DATA = new Uint8Array([10, 20, 30, 40]);
// SHA-256(MOCK_ENCRYPTED_DATA), hex — the value the server recomputes on push.
const MOCK_CONTENT_HASH = "5f53c0ff07ba5d9a330e68c95dabb1a9bc49e29f9ed53f6fa7c6d99abb000050";

/** Produce a valid legacy author signature over the fixed mock ciphertext. */
async function signMockCiphertext(key: CryptoKey): Promise<Uint8Array> {
  return new Uint8Array(
    await mockSubtle.sign({ name: "Ed25519" }, key, MOCK_ENCRYPTED_DATA.buffer as ArrayBuffer),
  );
}

function createMockEntry(
  docId: string,
  id: string,
  createdAt: number,
  deps: string[] = [],
  createdByPublicKey: string = "mock-public-key",
  signature: Uint8Array = new Uint8Array([1, 2, 3, 4]),
  decryptionKeyId: string = "default"
): StoreEntry {
  const encryptedData = MOCK_ENCRYPTED_DATA;
  // Real content hash so the server's integrity check accepts the entry.
  const contentHash = MOCK_CONTENT_HASH;
  return {
    entryType: "doc_change",
    id,
    contentHash,
    docId,
    dependencyIds: deps,
    createdAt,
    createdByPublicKey,
    decryptionKeyId,
    signature,
    originalSize: 3, // Simulated original size
    encryptedSize: encryptedData.length,
    encryptedData,
  };
}

/**
 * Mock MindooTenantDirectory for testing
 */
class MockTenantDirectory implements MindooTenantDirectory {
  private users: Map<string, { signingKey: string; encryptionKey: string; revoked: boolean }> = new Map();

  addUser(username: string, signingPublicKey: string, encryptionPublicKey: string): void {
    this.users.set(username, {
      signingKey: signingPublicKey,
      encryptionKey: encryptionPublicKey,
      revoked: false,
    });
  }

  // Test helper to revoke a user (not the interface method)
  revokeUserForTest(username: string): void {
    const user = this.users.get(username);
    if (user) {
      user.revoked = true;
    }
  }

  // Interface method - not used in tests
  async registerUser(
    _userId: PublicUserId,
    _administrationPrivateKey: EncryptedPrivateKey,
    _administrationPrivateKeyPassword: string
  ): Promise<void> {
    // Not needed for tests
  }

  // Interface method - not used in tests  
  async revokeUser(
    _username: string,
    _options: { signingKeys?: string[]; encryptionKeys?: string[]; requestDataWipe?: boolean },
    _administrationPrivateKey: EncryptedPrivateKey,
    _administrationPrivateKeyPassword: string
  ): Promise<void> {
    // Not needed for tests
  }

  async validatePublicSigningKey(publicKey: string): Promise<boolean> {
    for (const user of this.users.values()) {
      if (user.signingKey === publicKey && !user.revoked) {
        return true;
      }
    }
    return false;
  }

  async getUserPublicKeys(username: string): Promise<{ signingPublicKey: string; encryptionPublicKey: string } | null> {
    const user = this.users.get(username);
    if (!user || user.revoked) {
      return null;
    }
    return {
      signingPublicKey: user.signingKey,
      encryptionPublicKey: user.encryptionKey,
    };
  }

  async getUserBySigningPublicKey(publicKey: string) {
    for (const [username, user] of this.users.entries()) {
      if (user.signingKey === publicKey) {
        return {
          username,
          signingPublicKey: user.signingKey,
          encryptionPublicKey: user.encryptionKey,
          details: { username },
        };
      }
    }
    return null;
  }

  async isUserRevoked(username: string): Promise<boolean> {
    const user = this.users.get(username);
    if (!user) {
      return true; // User doesn't exist = effectively revoked
    }
    return user.revoked;
  }

  async listKnownDBIds(): Promise<string[]> {
    return ["directory", "main"];
  }

  // GDPR methods - not used in tests
  async getRequestedDocHistoryPurges(): Promise<Array<{
    requestId: string;
    dbId: string;
    docIds: string[];
    reason?: string;
    requestedAt: number;
    purgeRequestDocId: string;
  }>> {
    return [];
  }

  // Tenant and DB settings methods - not used in tests
  async getTenantSettings(): Promise<MindooDoc | null> {
    return null;
  }

  async changeTenantSettings(
    _changeFunc: (doc: MindooDoc) => void | Promise<void>,
    _administrationPrivateKey: EncryptedPrivateKey,
    _administrationPrivateKeyPassword: string
  ): Promise<void> {
    // Not needed for tests
  }

  async getDBSettings(_dbId: string): Promise<MindooDoc | null> {
    return null;
  }

  async changeDBSettings(
    _dbId: string,
    _changeFunc: (doc: MindooDoc) => void | Promise<void>,
    _administrationPrivateKey: EncryptedPrivateKey,
    _administrationPrivateKeyPassword: string
  ): Promise<void> {
    // Not needed for tests
  }

  // Group management methods - not used in tests
  async getGroups(): Promise<string[]> {
    return [];
  }

  async getGroupMembers(_groupName: string): Promise<string[]> {
    return [];
  }

  async deleteGroup(
    _groupName: string,
    _administrationPrivateKey: EncryptedPrivateKey,
    _administrationPrivateKeyPassword: string
  ): Promise<void> {
    // Not needed for tests
  }

  async getUserNamesList(_username: string): Promise<string[]> {
    return [];
  }

  async addUsersToGroup(
    _groupName: string,
    _username: string[],
    _administrationPrivateKey: EncryptedPrivateKey,
    _administrationPrivateKeyPassword: string
  ): Promise<void> {
    // Not needed for tests
  }

  async removeUsersFromGroup(
    _groupName: string,
    _username: string[],
    _administrationPrivateKey: EncryptedPrivateKey,
    _administrationPrivateKeyPassword: string
  ): Promise<void> {
    // Not needed for tests
  }
}
