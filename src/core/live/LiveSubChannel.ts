/**
 * Sub-channels of a database's live channel (docs/accesscontrol.md §6.15):
 * `lobby` for guests knocking and the answers to them, `call:<id>` for one
 * call with members and admitted guests.
 *
 * Unlike the main channel ({@link openLiveChannel}) the payload is the app's
 * own bytes: guests hold no key of the database, so the app encrypts with what
 * both sides have (a key sealed to the guest, the call's key). This layer only
 * signs and checks who sent what:
 *
 * - every message is signed with the sender's key over the database, the
 *   channel, the send time and the payload, so it cannot be moved to another
 *   channel or replayed later ({@link LIVE_SUB_MAX_AGE_MS});
 * - a member's key must be one the directory grants to the user the server
 *   named as sender (as on the main channel);
 * - an admitted guest's key must be the one its admission names (`pgst_`);
 * - a knocking guest is not known yet: its signature only proves it holds the
 *   key it presents (the key it asks to be admitted with).
 */
import { base64ToBytes, bytesToBase64 } from "../utils/base64";
import type { MindooTenant } from "../types";
import { GUEST_CALL_CHANNEL_REGEX, LOBBY_CHANNEL } from "../guestAdmissions";

/** Sub-channel messages older than this (by the sender's clock) are dropped. */
export const LIVE_SUB_MAX_AGE_MS = 60_000;
/** Longest payload of a sub-channel message, in bytes. */
export const LIVE_SUB_MAX_PAYLOAD_BYTES = 12_000;

/** On the wire (base64 of its JSON is the live payload). */
export interface LiveSubEnvelope {
  v: 1;
  /** Signing public key of the sender (SPKI PEM). */
  k: string;
  /** base64 Ed25519 signature over {@link liveSubSigningBytes}. */
  s: string;
  /** Send time, the sender's clock (ms epoch). */
  at: number;
  /** base64 of the app's payload. */
  p: string;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** What a sub-channel message's signature covers. */
export function liveSubSigningBytes(dbId: string, channel: string, at: number, payload: Uint8Array): Uint8Array {
  const head = encoder.encode(`mindoodb-live-sub/v1\n${dbId}\n${channel}\n${at}\n`);
  const out = new Uint8Array(head.length + payload.length);
  out.set(head, 0);
  out.set(payload, head.length);
  return out;
}

/** Encode an envelope as the bytes `publishLive` sends. */
export function encodeLiveSubEnvelope(envelope: LiveSubEnvelope): Uint8Array {
  return encoder.encode(JSON.stringify(envelope));
}

/** Decode the base64 live payload into an envelope, or null. */
export function decodeLiveSubEnvelope(payloadBase64: string): LiveSubEnvelope | null {
  try {
    const parsed = JSON.parse(decoder.decode(base64ToBytes(payloadBase64))) as Partial<LiveSubEnvelope>;
    if (
      parsed.v !== 1 ||
      typeof parsed.k !== "string" ||
      typeof parsed.s !== "string" ||
      typeof parsed.p !== "string" ||
      typeof parsed.at !== "number"
    ) {
      return null;
    }
    return parsed as LiveSubEnvelope;
  } catch {
    return null;
  }
}

/** Who sent a sub-channel message, as checked. */
export type LiveSubSender =
  | { kind: "member"; username: string }
  | { kind: "knock"; ticketId: string }
  | { kind: "guest"; admissionId: string };

export interface LiveSubMessage {
  sender: LiveSubSender;
  /** The sender's signing key (for a knock: the key the guest asks to be admitted with). */
  signingKey: string;
  /** The sender's stream id: answer it with `send(..., { to })`. */
  stream?: string;
  payload: Uint8Array;
  /** Addressed to this stream only. */
  addressed: boolean;
  sentAt: number;
}

export type LiveSubChannelState = "connecting" | "connected" | "unavailable";

export interface LiveSubChannel {
  readonly channel: string;
  /** This stream's id; others answer it with `to`. */
  readonly streamId: string | undefined;
  /** Send bytes to everyone on the channel, or to one stream (`to`). */
  send(payload: Uint8Array, options?: { to?: string }): Promise<void>;
  onMessage(handler: (message: LiveSubMessage) => void): () => void;
  onState(handler: (state: LiveSubChannelState) => void): () => void;
  readonly state: LiveSubChannelState;
  close(): void;
}

/** What a sub-channel needs from the remote store (`ClientNetworkContentAddressedStore`). */
export interface LiveSubTransport {
  subscribeToLive(
    onMessage: (event: { dbId: string; sender: string; payload: string; channel?: string; addressed?: boolean; from?: string }) => void,
    options?: { onState?: (state: LiveSubChannelState) => void; channels?: string[] },
  ): () => void;
  publishLive(payload: Uint8Array, options?: { channel?: string; to?: string }): Promise<void>;
  readonly liveClientId?: string;
}

async function verifyEd25519(tenant: MindooTenant, pem: string, bytes: Uint8Array, signature: Uint8Array): Promise<boolean> {
  try {
    const subtle = tenant.getCryptoAdapter().getSubtle();
    const der = base64ToBytes(pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, ""));
    const key = await subtle.importKey("spki", der.slice().buffer as ArrayBuffer, { name: "Ed25519" }, false, ["verify"]);
    return await subtle.verify({ name: "Ed25519" }, key, signature.slice().buffer as ArrayBuffer, bytes.slice().buffer as ArrayBuffer);
  } catch {
    return false;
  }
}

function normalizeKey(pem: string): string {
  return pem.replace(/\s+/g, "");
}

/** Valid names: `lobby` and `call:<id>`. */
export function isLiveSubChannelName(channel: string): boolean {
  return channel === LOBBY_CHANNEL || GUEST_CALL_CHANNEL_REGEX.test(channel);
}

/**
 * Open a sub-channel of `dbId` as a member. Receives the channel's messages
 * and those addressed to this stream (answers on the lobby), checked as the
 * module describes; sends signed with the member's device key.
 */
export function openLiveSubChannel(
  tenant: MindooTenant,
  transport: LiveSubTransport,
  options: { dbId: string; channel: string; now?: () => number },
): LiveSubChannel {
  const { dbId, channel } = options;
  if (!isLiveSubChannelName(channel)) throw new Error(`Unknown live sub-channel "${channel}"`);
  const now = options.now ?? Date.now;
  const messageHandlers = new Set<(message: LiveSubMessage) => void>();
  const stateHandlers = new Set<(state: LiveSubChannelState) => void>();
  let state: LiveSubChannelState = "connecting";
  let closed = false;

  async function senderOf(serverSender: string, key: string): Promise<LiveSubSender | null> {
    const directory = await tenant.openDirectory();
    if (serverSender.startsWith("$guest:")) {
      // Knocking: only the lobby, and the key is the one the guest presents.
      return channel === LOBBY_CHANNEL ? { kind: "knock", ticketId: serverSender.slice("$guest:".length) } : null;
    }
    if (serverSender.startsWith("$guest-admitted:")) {
      const admissionId = serverSender.slice("$guest-admitted:".length);
      const admission = await (directory as unknown as {
        getGuestAdmission?(id: string): Promise<{ record: { guestSigningKey: string; dbId: string } } | null>;
      }).getGuestAdmission?.(admissionId);
      if (!admission || admission.record.dbId !== dbId) return null;
      return normalizeKey(admission.record.guestSigningKey) === normalizeKey(key) ? { kind: "guest", admissionId } : null;
    }
    if (!(await directory.validatePublicSigningKey(key))) return null;
    const universe = await directory.getUserSigningKeyUniverse?.(serverSender);
    const keys = universe ? universe.active : [(await directory.getUserPublicKeys(serverSender))?.signingPublicKey];
    return keys.some((candidate) => typeof candidate === "string" && normalizeKey(candidate) === normalizeKey(key))
      ? { kind: "member", username: serverSender }
      : null;
  }

  async function receive(event: { dbId: string; sender: string; payload: string; channel?: string; addressed?: boolean; from?: string }) {
    // One store's streams share a stream id, so answers addressed to it can
    // arrive on every sub-channel of the store: each takes only its own channel.
    if (closed || messageHandlers.size === 0 || event.dbId !== dbId || event.channel !== channel) return;
    try {
      const envelope = decodeLiveSubEnvelope(event.payload);
      if (!envelope) return;
      if (Math.abs(now() - envelope.at) > LIVE_SUB_MAX_AGE_MS) return;
      const payload = base64ToBytes(envelope.p);
      // Plain Ed25519 check: a guest's key is not in the directory; whose key it
      // may be is checked next (senderOf).
      if (!(await verifyEd25519(tenant, envelope.k, liveSubSigningBytes(dbId, channel, envelope.at, payload), base64ToBytes(envelope.s)))) {
        return;
      }
      const sender = await senderOf(event.sender, envelope.k);
      if (!sender) return;
      const message: LiveSubMessage = {
        sender,
        signingKey: envelope.k,
        ...(event.from ? { stream: event.from } : {}),
        payload,
        addressed: event.addressed === true,
        sentAt: envelope.at,
      };
      for (const handler of [...messageHandlers]) {
        try {
          handler(message);
        } catch {
          // one failing handler does not keep the others from the message
        }
      }
    } catch {
      // Damaged or forged: dropped.
    }
  }

  const unsubscribe = transport.subscribeToLive((event) => void receive(event), {
    channels: [channel],
    onState: (next) => {
      state = next;
      for (const handler of [...stateHandlers]) {
        try {
          handler(next);
        } catch {
          // ignore
        }
      }
    },
  });

  return {
    channel,
    get streamId() {
      return transport.liveClientId;
    },
    async send(payload, sendOptions) {
      if (closed) throw new Error("The live channel is closed.");
      if (payload.length > LIVE_SUB_MAX_PAYLOAD_BYTES) {
        throw new Error(`A live message can be at most ${LIVE_SUB_MAX_PAYLOAD_BYTES} bytes.`);
      }
      const at = now();
      const signature = await tenant.signPayload(liveSubSigningBytes(dbId, channel, at, payload));
      const envelope: LiveSubEnvelope = {
        v: 1,
        k: (await tenant.getCurrentUserId()).userSigningPublicKey,
        s: bytesToBase64(signature),
        at,
        p: bytesToBase64(payload),
      };
      await transport.publishLive(encodeLiveSubEnvelope(envelope), {
        channel,
        ...(sendOptions?.to ? { to: sendOptions.to } : {}),
      });
    },
    onMessage(handler) {
      messageHandlers.add(handler);
      return () => {
        messageHandlers.delete(handler);
      };
    },
    onState(handler) {
      stateHandlers.add(handler);
      handler(state);
      return () => {
        stateHandlers.delete(handler);
      };
    },
    get state() {
      return state;
    },
    close() {
      closed = true;
      messageHandlers.clear();
      stateHandlers.clear();
      unsubscribe();
    },
  };
}
