/**
 * The sync server's side of guest tickets (docs/accesscontrol.md §6.14).
 *
 * The ticket itself lives in the tenant's `userdirectory` (`ptkt_…`, written by
 * its owner); the directory decides whether it is valid (owner, expiry,
 * revocation, tenant policy). What only the server can know is kept here, per
 * tenant, in `<tenant>/guest-tickets.json` of the server data store:
 *
 * - wrong PINs per PIN hash, and the lock after
 *   {@link GUEST_TICKET_MAX_FAILED_PINS} of them (a new PIN from the owner is
 *   a new hash and starts over);
 * - sign-ins (a read ticket's `maxUses`);
 * - a deposit ticket's accepted documents and bytes (`maxDocs`, `maxBytes`),
 *   over both stores of the database.
 *
 * Wrong PINs count in total, not in a row: a correct PIN in between does not
 * give an attacker new attempts.
 */

import type { GuestTicketAuthority } from "../core/appendonlystores/network/AuthenticationService";
import type { ServerGuestTicketUsage } from "../appendonlystores/network/ServerNetworkContentAddressedStore";
import {
  GUEST_TICKET_MAX_FAILED_PINS,
  GUEST_TICKET_MAX_REMEMBERED_DEVICES,
  guestTicketPinFingerprint,
  verifyGuestTicketPin,
  type GuestTicketInfo,
  type GuestTicketPinHash,
  type GuestTicketStatus,
} from "../core/guestTickets";
import type { ServerDataStore } from "./ServerDataStore";

/** What the service needs from the tenant directory. */
export interface GuestTicketDirectory {
  evaluateGuestTicket?(
    signingKey: string,
    now?: number,
  ): Promise<
    | { ok: true; ticket: GuestTicketInfo; limits: { maxDocs: number; maxUses: number; maxBytes: number } }
    | { ok: false; reason: string; ticket?: GuestTicketInfo }
  >;
  getGuestTicket?(ticketId: string): Promise<GuestTicketInfo | null>;
  /** Whether `signingKey` may see the server state of the ticket (its owner). */
  isGuestTicketOwner?(ticketId: string, signingKey: string): Promise<boolean>;
}

interface TicketState {
  pinFingerprint: string;
  failedPinAttempts: number;
  lockedAt?: number;
  uses: number;
  docs: number;
  bytes: number;
  lastUsedAt?: number;
  /**
   * Browsers that may renew their session without the PIN ("remember this device",
   * `rememberDays` on the ticket): their ECDSA P-256 public key (SPKI PEM) and until
   * when. A new PIN clears them.
   */
  devices?: Array<{ key: string; until: number }>;
}

interface RegistryData {
  version: 1;
  tickets: Record<string, TicketState>;
}

export class GuestTicketService implements GuestTicketAuthority, ServerGuestTicketUsage {
  private tickets = new Map<string, TicketState>();
  private loaded = false;

  /** Per ticket, the sign-in in progress: sign-ins of one ticket run one after the other. */
  private signInQueue = new Map<string, Promise<unknown>>();
  private readonly verifyPin: (pin: string, hash: GuestTicketPinHash) => Promise<boolean>;

  /**
   * @param options.verifyPin Where the Argon2id check runs. Default: inline,
   *   on the calling thread (Cloudflare Workers, tests). The Node server passes
   *   a worker-thread pool so a PIN check does not block other requests.
   */
  constructor(
    private readonly directory: GuestTicketDirectory,
    private readonly dataStore: ServerDataStore,
    private readonly key: string,
    options?: { verifyPin?: (pin: string, hash: GuestTicketPinHash) => Promise<boolean> },
  ) {
    this.verifyPin = options?.verifyPin ?? (async (pin, hash) => verifyGuestTicketPin(pin, hash));
  }

  /** Run `fn` after every earlier sign-in of `ticketId` has finished. */
  private async serialized<T>(ticketId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.signInQueue.get(ticketId) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(fn);
    this.signInQueue.set(ticketId, run);
    try {
      return await run;
    } finally {
      if (this.signInQueue.get(ticketId) === run) this.signInQueue.delete(ticketId);
    }
  }

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const raw = this.dataStore.readText(this.key);
      if (raw === null) return;
      const data = JSON.parse(raw) as Partial<RegistryData>;
      for (const [ticketId, state] of Object.entries(data.tickets ?? {})) {
        if (state && typeof state === "object") this.tickets.set(ticketId, { ...emptyState(""), ...state });
      }
    } catch {
      // Unreadable registry: start empty rather than refuse every guest.
      this.tickets = new Map();
    }
  }

  private save(): void {
    const data: RegistryData = { version: 1, tickets: Object.fromEntries(this.tickets) };
    this.dataStore.writeText(this.key, JSON.stringify(data, null, 2));
  }

  /** The state of a ticket for its current PIN hash (a new hash resets the PIN counters). */
  private stateFor(ticketId: string, pinFingerprint: string): TicketState {
    this.ensureLoaded();
    let state = this.tickets.get(ticketId);
    if (!state) {
      state = emptyState(pinFingerprint);
      this.tickets.set(ticketId, state);
    } else if (state.pinFingerprint !== pinFingerprint) {
      state.pinFingerprint = pinFingerprint;
      state.failedPinAttempts = 0;
      delete state.lockedAt;
      // A new PIN: browsers remembered with the old one must enter the new one.
      delete state.devices;
    }
    return state;
  }

  private isLocked(state: TicketState): boolean {
    return state.failedPinAttempts >= GUEST_TICKET_MAX_FAILED_PINS;
  }

  async check(signingPublicKey: string): Promise<{ known: boolean; ok: boolean; ticketId?: string; reason?: string }> {
    if (typeof this.directory.evaluateGuestTicket !== "function") return { known: false, ok: false };
    const evaluation = await this.directory.evaluateGuestTicket(signingPublicKey);
    if (!evaluation.ok) {
      return evaluation.ticket
        ? { known: true, ok: false, ticketId: evaluation.ticket.ticketId, reason: evaluation.reason }
        : { known: false, ok: false };
    }
    const { ticket, limits } = evaluation;
    const state = this.stateFor(ticket.ticketId, guestTicketPinFingerprint(ticket.record.pin));
    if (this.isLocked(state)) {
      return { known: true, ok: false, ticketId: ticket.ticketId, reason: "locked after too many wrong PINs" };
    }
    // A spent ticket may still let a remembered browser renew; the PIN sign-in refuses it.
    const remembered = (state.devices ?? []).some((device) => device.until > Date.now());
    if (ticket.record.mode !== "deposit" && state.uses >= limits.maxUses && !remembered) {
      return { known: true, ok: false, ticketId: ticket.ticketId, reason: "all uses of the guest ticket are spent" };
    }
    return { known: true, ok: true, ticketId: ticket.ticketId };
  }

  async signIn(
    signingPublicKey: string,
    pin: string,
    options?: { rememberDevice?: string },
  ): Promise<
    | { ok: true; ticketId: string; rememberedUntil?: number }
    | { ok: false; reason: string; locked?: boolean; remainingPinAttempts?: number }
  > {
    if (typeof this.directory.evaluateGuestTicket !== "function") return { ok: false, reason: "not supported" };
    const first = await this.directory.evaluateGuestTicket(signingPublicKey);
    if (!first.ok) return { ok: false, reason: first.reason };
    // One at a time per ticket: parallel sign-ins must not all pass the lock
    // check before the first wrong PIN is counted.
    return this.serialized(first.ticket.ticketId, async () => {
      const evaluation = await this.directory.evaluateGuestTicket!(signingPublicKey);
      if (!evaluation.ok) return { ok: false as const, reason: evaluation.reason };
      const { ticket, limits } = evaluation;
      const state = this.stateFor(ticket.ticketId, guestTicketPinFingerprint(ticket.record.pin));
      if (this.isLocked(state)) return { ok: false, reason: "locked after too many wrong PINs", locked: true };
      if (ticket.record.mode !== "deposit" && state.uses >= limits.maxUses) {
        return { ok: false, reason: "all uses of the guest ticket are spent" };
      }
      // Knock tickets may have no PIN: a member letting the guest in is the second factor.
      const pinHash = ticket.record.pin;
      if (pinHash && pin.length === 0) return { ok: false as const, reason: "the PIN is required" };
      let matches = !pinHash;
      if (pinHash) {
        try {
          matches = await this.verifyPin(pin, pinHash);
        } catch {
          return { ok: false as const, reason: "the ticket's PIN could not be checked" };
        }
      }
      if (!matches) {
        state.failedPinAttempts += 1;
        if (this.isLocked(state)) state.lockedAt = Date.now();
        this.save();
        const remaining = Math.max(0, GUEST_TICKET_MAX_FAILED_PINS - state.failedPinAttempts);
        return remaining === 0
          ? { ok: false, reason: "wrong PIN; the ticket is now locked", locked: true, remainingPinAttempts: 0 }
          : { ok: false, reason: `wrong PIN (${remaining} attempts left)`, remainingPinAttempts: remaining };
      }
      if (ticket.record.mode !== "deposit" && state.uses >= limits.maxUses) {
        return { ok: false, reason: "all uses of the guest ticket are spent" };
      }
      state.uses += 1;
      state.lastUsedAt = Date.now();
      const rememberedUntil = this.remember(state, ticket.record, options?.rememberDevice);
      this.save();
      return { ok: true as const, ticketId: ticket.ticketId, ...(rememberedUntil ? { rememberedUntil } : {}) };
    });
  }

  /** Registers a browser's device key when the ticket allows it; answers until when. */
  private remember(state: TicketState, record: { rememberDays?: number; expiresAt: number }, deviceKey: string | undefined): number | undefined {
    if (!deviceKey || !record.rememberDays) return undefined;
    const now = Date.now();
    const until = Math.min(now + record.rememberDays * 86_400_000, record.expiresAt);
    const key = normalizeKey(deviceKey);
    const devices = (state.devices ?? []).filter((device) => device.until > now && device.key !== key);
    devices.push({ key, until });
    state.devices = devices.slice(-GUEST_TICKET_MAX_REMEMBERED_DEVICES);
    return until;
  }

  /**
   * A remembered browser renews its session without the PIN (the caller checked its
   * signature with `deviceKey`). Refused when the ticket is no longer usable, locked,
   * or the device is not (or no longer) remembered. Counts no use.
   */
  async renew(
    signingPublicKey: string,
    deviceKey: string,
  ): Promise<{ ok: true; ticketId: string; rememberedUntil: number } | { ok: false; reason: string }> {
    if (typeof this.directory.evaluateGuestTicket !== "function") return { ok: false, reason: "not supported" };
    const evaluation = await this.directory.evaluateGuestTicket(signingPublicKey);
    if (!evaluation.ok) return { ok: false, reason: evaluation.reason };
    const { ticket, limits } = evaluation;
    const state = this.stateFor(ticket.ticketId, guestTicketPinFingerprint(ticket.record.pin));
    if (this.isLocked(state)) return { ok: false, reason: "locked after too many wrong PINs" };
    if (!ticket.record.rememberDays) return { ok: false, reason: "this ticket does not remember devices" };
    const key = normalizeKey(deviceKey);
    const device = (state.devices ?? []).find((entry) => entry.key === key && entry.until > Date.now());
    if (!device) return { ok: false, reason: "this device is not remembered (enter the PIN)" };
    state.lastUsedAt = Date.now();
    this.save();
    return { ok: true, ticketId: ticket.ticketId, rememberedUntil: Math.min(device.until, ticket.record.expiresAt) };
  }

  async isActive(ticketId: string, signingPublicKey: string): Promise<boolean> {
    if (typeof this.directory.evaluateGuestTicket !== "function") return false;
    const evaluation = await this.directory.evaluateGuestTicket(signingPublicKey);
    if (!evaluation.ok || evaluation.ticket.ticketId !== ticketId) return false;
    const state = this.stateFor(ticketId, guestTicketPinFingerprint(evaluation.ticket.record.pin));
    return !this.isLocked(state);
  }

  recordDeposit(
    ticketId: string,
    entry: { isCreate: boolean; bytes: number },
    limits: { maxDocs: number; maxBytes: number },
  ): string | null {
    this.ensureLoaded();
    const state = this.tickets.get(ticketId) ?? emptyState("");
    if (entry.isCreate && state.docs + 1 > limits.maxDocs) {
      return `the guest ticket allows ${limits.maxDocs} document(s)`;
    }
    if (state.bytes + entry.bytes > limits.maxBytes) {
      return `the guest ticket allows ${limits.maxBytes} bytes in all`;
    }
    if (entry.isCreate) state.docs += 1;
    state.bytes += entry.bytes;
    state.lastUsedAt = Date.now();
    this.tickets.set(ticketId, state);
    this.save();
    return null;
  }

  /** The state of the tickets `signingKey` owns, for the owner's client. */
  async statusFor(signingKey: string, ticketIds: string[]): Promise<GuestTicketStatus[]> {
    this.ensureLoaded();
    const result: GuestTicketStatus[] = [];
    for (const ticketId of ticketIds) {
      if (typeof this.directory.isGuestTicketOwner !== "function") break;
      if (!(await this.directory.isGuestTicketOwner(ticketId, signingKey))) continue;
      const info = await this.directory.getGuestTicket?.(ticketId);
      if (!info) continue;
      const state = this.stateFor(ticketId, guestTicketPinFingerprint(info.record.pin));
      result.push({
        ticketId,
        failedPinAttempts: state.failedPinAttempts,
        locked: this.isLocked(state),
        ...(state.lockedAt !== undefined ? { lockedAt: state.lockedAt } : {}),
        uses: state.uses,
        docs: state.docs,
        bytes: state.bytes,
        ...(state.lastUsedAt !== undefined ? { lastUsedAt: state.lastUsedAt } : {}),
      });
    }
    return result;
  }
}

function normalizeKey(pem: string): string {
  return pem.replace(/-----[A-Z ]+-----/g, "").replace(/\s+/g, "");
}

function emptyState(pinFingerprint: string): TicketState {
  return { pinFingerprint, failedPinAttempts: 0, uses: 0, docs: 0, bytes: 0 };
}
