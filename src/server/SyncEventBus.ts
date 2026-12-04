/**
 * In-process pub/sub for sync change events (sync-v5, phase 5).
 *
 * The `putEntries` paths publish a small descriptor after each accepted
 * write; SSE subscribers on `GET /sync/:storeKind/events` forward it to
 * connected clients so they can trigger a pull instead of polling.
 *
 * Deliberately minimal: no history, no replay — a client that reconnects
 * simply runs one normal (cheap, cursor-skipped) sync to catch up.
 */

/** Payload published for every accepted `putEntries` write. */
export interface SyncChangeEvent {
  tenantId: string;
  dbId: string;
  /** "docs" | "attachments" */
  storeKind: string;
  /** Store head after the write, when the store supports getStoreHead. */
  epoch?: string;
  maxReceiptOrder?: number;
  /**
   * Name of the trusted peer whose push produced this write, when it came from
   * server-to-server replication rather than a client.
   *
   * The peer replicator uses it to suppress the obvious loop: entries that
   * arrived from peer X must not immediately be pushed back to peer X. They
   * still fan out to every *other* peer, which is how a spoke's write reaches
   * the rest of the mesh through its hub.
   */
  originPeer?: string;
}

export type SyncChangeListener = (event: SyncChangeEvent) => void;

/**
 * One message on a database's live channel (capability `supportsLiveChannel`):
 * ephemeral, never stored, relayed to the subscribers of that database only.
 * The server cannot read `payload`; clients encrypt it with a key of the
 * database's readers.
 */
export interface SyncLiveEvent {
  tenantId: string;
  dbId: string;
  /** Base64 of the client-encrypted message. */
  payload: string;
  /** Username from the publisher's token (the server's word, not the message's). */
  sender: string;
  /** The publisher's stream id, so its own stream does not echo the message. */
  clientId?: string;
  /**
   * A sub-channel of the database's live channel (§6.15): `lobby` for knocks
   * of guests and the answers to them, `call:<id>` for one call. Absent: the
   * database's main channel (members only).
   */
  channel?: string;
  /** Deliver only to the stream with this id (an answer to one guest). */
  to?: string;
}

export type SyncLiveListener = (event: SyncLiveEvent) => void;

export class SyncEventBus {
  private listeners = new Set<SyncChangeListener>();

  /** Register a listener; returns an unsubscribe function. */
  subscribe(listener: SyncChangeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  publish(event: SyncChangeEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // A broken subscriber (e.g. a socket torn down mid-write) must never
        // affect the publisher or other subscribers.
      }
    }
  }

  get listenerCount(): number {
    return this.listeners.size;
  }

  private liveListeners = new Set<SyncLiveListener>();

  /** Register a live-channel listener; returns an unsubscribe function. */
  subscribeLive(listener: SyncLiveListener): () => void {
    this.liveListeners.add(listener);
    return () => {
      this.liveListeners.delete(listener);
    };
  }

  publishLive(event: SyncLiveEvent): void {
    for (const listener of this.liveListeners) {
      try {
        listener(event);
      } catch {
        // as in publish(): one broken subscriber affects nobody else
      }
    }
  }

  get liveListenerCount(): number {
    return this.liveListeners.size;
  }
}
