/**
 * Server-wide index "device signing key → tenants", so that device discovery
 * (`POST /device/discover`) no longer loads every tenant on every call.
 *
 * The index holds only what the server can already read: the signing keys
 * on grant documents and device certificates of each tenant's directory,
 * which it needs in cleartext to authenticate devices anyway. Keys are stored
 * as SHA-256 of the whitespace-free PEM. An entry is only a hint: discovery
 * still asks the tenant's directory, so a stale hit costs one lookup and
 * never hands anything out.
 *
 * Kept up to date on write: a change to a tenant's `directory` or
 * `userdirectory` database marks the tenant as changed and its key list is
 * read again in the background. Until a tenant has been read (new tenants,
 * an older index format, a change not yet processed), it is "pending" and
 * discovery checks it the old way. Pending tenants are the only part of the
 * work that still grows with the number of tenants, and only until the
 * background refresh caught up. A tenant whose directory did not answer
 * within the refresh time budget is "unavailable": discovery skips it, since
 * asking it directly would only run into its time budget again, until the
 * next write to its directory or a successful retry.
 *
 * Persisted per tenant as `<tenantId>/device-key-index.json` next to the
 * tenant config, so it goes away with the tenant.
 */

import { DIRECTORY_DB_ID, USER_DIRECTORY_DB_ID } from "../core/types";
import type { ServerDataStore } from "./ServerDataStore";

const INDEX_FILE = "device-key-index.json";
/** Bump when the stored key set changes meaning: every tenant is read again. */
export const DEVICE_KEY_INDEX_VERSION = 1;

const DEFAULT_REFRESH_CONCURRENCY = 2;
const DEFAULT_RETRY_MS = 5 * 60 * 1000;
/**
 * A tenant whose directory does not answer within this time counts as failed,
 * so one hanging tenant cannot hold a background slot forever.
 */
const DEFAULT_REFRESH_TIMEOUT_MS = 60_000;

interface StoredTenantIndex {
  version: number;
  /** SHA-256 (hex) of each whitespace-free signing key PEM. */
  keys: string[];
  updatedAt: number;
}

export interface DeviceKeyIndexOptions {
  dataStore: ServerDataStore;
  /** Tenant ids on this server. Cheap: no tenant is loaded. */
  listTenants(): string[];
  /** Signing keys (PEM) the tenant's directory answers for in discovery. */
  listTenantKeys(tenantId: string): Promise<string[]>;
  /** Hex SHA-256 of a UTF-8 string. */
  sha256Hex(text: string): Promise<string>;
  /** Run a background task (Cloudflare: `ctx.waitUntil`). Default: fire and forget. */
  runInBackground?(task: Promise<unknown>): void;
  /** Tenants read at the same time in the background. Default 2. */
  refreshConcurrency?: number;
  /** Wait before reading a tenant again whose refresh failed. Default 5 min. */
  retryMs?: number;
  /** Give up on one tenant's key list after this long. Default 60 s. */
  refreshTimeoutMs?: number;
}

export interface DeviceKeyCandidates {
  /** Tenants whose index lists the key. */
  indexed: string[];
  /** Tenants not (yet) indexed or changed since: check these the old way. */
  pending: string[];
  /** Tenants whose keys could not be read: skipped, they would not answer either. */
  unavailable: string[];
}

/** Hash the index is keyed by, for a signing key PEM. */
export async function deviceKeyIndexHash(
  sha256Hex: (text: string) => Promise<string>,
  signingPublicKey: string,
): Promise<string> {
  return sha256Hex(signingPublicKey.replace(/\s+/g, ""));
}

export class DeviceKeyIndex {
  private readonly tenantsByKey = new Map<string, Set<string>>();
  private readonly keysByTenant = new Map<string, string[]>();
  /** Tenants whose key list is unknown or outdated. */
  private readonly pending = new Set<string>();
  /** Tenants changed while their refresh was running: read once more. */
  private readonly changedDuringRefresh = new Set<string>();
  private readonly refreshing = new Map<string, Promise<void>>();
  /** When a tenant's last refresh failed: not retried before `retryMs`, unless it changes. */
  private readonly failedAt = new Map<string, number>();
  /** Tenants whose last refresh failed and that have not changed since. */
  private readonly unavailable = new Set<string>();
  private readonly queue: string[] = [];
  private activeWorkers = 0;
  private loaded = false;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;

  private readonly refreshConcurrency: number;
  private readonly retryMs: number;
  private readonly refreshTimeoutMs: number;
  private readonly runInBackground: (task: Promise<unknown>) => void;

  constructor(private readonly options: DeviceKeyIndexOptions) {
    this.refreshConcurrency = Math.max(1, options.refreshConcurrency ?? DEFAULT_REFRESH_CONCURRENCY);
    this.retryMs = options.retryMs ?? DEFAULT_RETRY_MS;
    this.refreshTimeoutMs = options.refreshTimeoutMs ?? DEFAULT_REFRESH_TIMEOUT_MS;
    this.runInBackground =
      options.runInBackground ??
      ((task) => {
        void task.catch(() => undefined);
      });
  }

  /**
   * Tenants that may know `signingPublicKey`. Also notices tenants that were
   * added or removed since the last call and starts reading pending ones.
   */
  async candidates(signingPublicKey: string): Promise<DeviceKeyCandidates> {
    this.reconcile();
    const hash = await deviceKeyIndexHash(this.options.sha256Hex, signingPublicKey);
    const allPending = [...this.pending];
    const pendingSet = new Set(allPending);
    const indexed = [...(this.tenantsByKey.get(hash) ?? [])].filter((id) => !pendingSet.has(id));
    this.schedule(allPending);
    const unavailable = allPending.filter((id) => this.unavailable.has(id));
    const pending = allPending.filter((id) => !this.unavailable.has(id));
    return { indexed, pending, unavailable };
  }

  /** A write reached the tenant's directory or user directory: read its keys again. */
  markChanged(tenantId: string): void {
    const id = tenantId.toLowerCase();
    this.ensureLoaded();
    this.pending.add(id);
    this.failedAt.delete(id);
    this.unavailable.delete(id);
    if (this.refreshing.has(id)) this.changedDuringRefresh.add(id);
    this.schedule([id]);
  }

  /** Read every tenant that is not indexed yet, in the background (call at startup). */
  startBackfill(): void {
    this.reconcile();
    if (this.pending.size > 0) {
      console.log(`[DeviceKeyIndex] ${this.pending.size} tenant(s) to index in the background`);
    }
    this.schedule([...this.pending]);
  }

  /** Read one tenant now and wait until its entry is current (tests, admin tools). */
  async refreshNow(tenantId: string): Promise<void> {
    this.ensureLoaded();
    const id = tenantId.toLowerCase();
    this.failedAt.delete(id);
    let ranOnce = false;
    for (let attempt = 0; attempt < 5; attempt++) {
      const running = this.refreshing.get(id);
      if (running) {
        await running;
        continue;
      }
      if (ranOnce && !this.pending.has(id)) return;
      await this.refresh(id);
      ranOnce = true;
      if (!this.pending.has(id)) return;
    }
  }

  /** Tenants whose keys could not be read and that discovery skips (tests, diagnostics). */
  unavailableTenants(): string[] {
    this.reconcile();
    return [...this.unavailable].filter((id) => this.pending.has(id)).sort();
  }

  /** Tenants still pending (tests, diagnostics). */
  pendingTenants(): string[] {
    this.reconcile();
    return [...this.pending].sort();
  }

  stop(): void {
    if (this.retryTimer !== undefined) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.queue.length = 0;
  }

  // ---------------------------------------------------------------------

  /** Read the stored per-tenant entries once. */
  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    for (const tenantId of this.options.listTenants()) {
      const id = tenantId.toLowerCase();
      const stored = this.readStored(id);
      if (stored) {
        this.setTenantKeys(id, stored.keys);
      } else {
        this.pending.add(id);
      }
    }
  }

  /** Match the in-memory state with the tenants that exist now. */
  private reconcile(): void {
    this.ensureLoaded();
    const current = new Set(this.options.listTenants().map((id) => id.toLowerCase()));
    for (const id of current) {
      if (!this.keysByTenant.has(id) && !this.pending.has(id)) {
        // New tenant, or one re-created after removal: read what is stored.
        const stored = this.readStored(id);
        if (stored) this.setTenantKeys(id, stored.keys);
        else this.pending.add(id);
      }
    }
    for (const id of [...this.keysByTenant.keys()]) {
      if (!current.has(id)) {
        this.setTenantKeys(id, []);
        this.keysByTenant.delete(id);
      }
    }
    for (const id of [...this.pending]) {
      if (!current.has(id)) this.pending.delete(id);
    }
    for (const id of [...this.unavailable]) {
      if (!current.has(id)) this.unavailable.delete(id);
    }
  }

  private readStored(tenantId: string): StoredTenantIndex | null {
    try {
      const text = this.options.dataStore.readText(`${tenantId}/${INDEX_FILE}`);
      if (!text) return null;
      const parsed = JSON.parse(text) as StoredTenantIndex;
      if (parsed?.version !== DEVICE_KEY_INDEX_VERSION || !Array.isArray(parsed.keys)) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  private setTenantKeys(tenantId: string, keys: string[]): void {
    for (const key of this.keysByTenant.get(tenantId) ?? []) {
      const tenants = this.tenantsByKey.get(key);
      if (!tenants) continue;
      tenants.delete(tenantId);
      if (tenants.size === 0) this.tenantsByKey.delete(key);
    }
    const unique = [...new Set(keys)];
    for (const key of unique) {
      let tenants = this.tenantsByKey.get(key);
      if (!tenants) this.tenantsByKey.set(key, (tenants = new Set()));
      tenants.add(tenantId);
    }
    this.keysByTenant.set(tenantId, unique);
  }

  private schedule(tenantIds: string[]): void {
    const now = Date.now();
    for (const id of tenantIds) {
      const failed = this.failedAt.get(id);
      if (failed !== undefined && now - failed < this.retryMs) continue;
      if (!this.refreshing.has(id) && !this.queue.includes(id)) this.queue.push(id);
    }
    while (this.activeWorkers < this.refreshConcurrency && this.queue.length > 0) {
      this.activeWorkers++;
      this.runInBackground(this.work());
    }
  }

  private async work(): Promise<void> {
    try {
      while (this.queue.length > 0) {
        const id = this.queue.shift()!;
        if (this.refreshing.has(id)) continue;
        await this.refresh(id);
      }
    } finally {
      this.activeWorkers--;
    }
  }

  private refresh(tenantId: string): Promise<void> {
    const running = this.refreshing.get(tenantId);
    if (running) return running;
    const task = this.readTenant(tenantId);
    this.refreshing.set(tenantId, task);
    return task;
  }

  private async readTenant(tenantId: string): Promise<void> {
    this.changedDuringRefresh.delete(tenantId);
    const started = Date.now();
    try {
      const pems = await withTimeout(this.options.listTenantKeys(tenantId), this.refreshTimeoutMs);
      const keys = await Promise.all(
        pems.map((pem) => deviceKeyIndexHash(this.options.sha256Hex, pem)),
      );
      if (!this.options.listTenants().some((id) => id.toLowerCase() === tenantId)) {
        return; // removed meanwhile
      }
      const stored: StoredTenantIndex = {
        version: DEVICE_KEY_INDEX_VERSION,
        keys: [...new Set(keys)].sort(),
        updatedAt: Date.now(),
      };
      this.options.dataStore.writeText(`${tenantId}/${INDEX_FILE}`, JSON.stringify(stored));
      this.setTenantKeys(tenantId, stored.keys);
      this.failedAt.delete(tenantId);
      this.unavailable.delete(tenantId);
      if (!this.changedDuringRefresh.has(tenantId)) this.pending.delete(tenantId);
      const elapsed = Date.now() - started;
      if (elapsed >= 2_000) {
        console.warn(`[DeviceKeyIndex] tenant ${tenantId}: indexed ${stored.keys.length} key(s) in ${elapsed} ms`);
      }
    } catch (error) {
      console.warn(
        error instanceof RefreshTimeout
          ? `[DeviceKeyIndex] tenant ${tenantId}: no answer, discovery skips it until its directory changes or a retry succeeds:`
          : `[DeviceKeyIndex] tenant ${tenantId}: indexing failed, discovery keeps checking it directly:`,
        error instanceof Error ? error.message : error,
      );
      this.failedAt.set(tenantId, Date.now());
      // Only a tenant that did not answer at all is skipped by discovery: one
      // that failed fast costs discovery nothing and may still answer there.
      if (error instanceof RefreshTimeout) this.unavailable.add(tenantId);
      this.scheduleRetry();
    } finally {
      this.refreshing.delete(tenantId);
      if (this.changedDuringRefresh.has(tenantId)) {
        this.changedDuringRefresh.delete(tenantId);
        this.schedule([tenantId]);
      }
    }
  }

  private scheduleRetry(): void {
    if (!(this.retryMs > 0) || this.retryTimer !== undefined) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.failedAt.clear();
      this.schedule([...this.pending]);
    }, this.retryMs);
    (this.retryTimer as { unref?: () => void }).unref?.();
  }
}

class RefreshTimeout extends Error {}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new RefreshTimeout(`no answer within ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Databases whose writes can change which signing keys a tenant answers for. */
export function deviceKeyIndexWatchesDb(dbId: string): boolean {
  return dbId === DIRECTORY_DB_ID || dbId === USER_DIRECTORY_DB_ID;
}
