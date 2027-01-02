import type { CryptoAdapter } from "../../core/crypto/CryptoAdapter";
import { importRsaOaepPrivateKey } from "../../core/crypto/rsaOaep3072";
import { importFetchSigningKey, type FetchKey } from "../../core/fetchkeys";
import { MindooLogger, getDefaultLogLevel, type Logger } from "../../core/logging";
import type { NetworkTransport } from "../../core/appendonlystores/network/NetworkTransport";
import { NetworkError, NetworkErrorType } from "../../core/appendonlystores/network/types";
import { syncEntriesBetweenStores, type SyncScanCursorStore } from "../../core/appendonlystores/syncStores";
import { StoreKind, type ContentAddressedStore } from "../../core/appendonlystores/types";
import { base64ToBytes } from "../../core/userkeys/fingerprint";
import { ClientNetworkContentAddressedStore } from "./ClientNetworkContentAddressedStore";
import { HttpTransport } from "./HttpTransport";

/**
 * A server's store as a fetch key sees it: it can be read and not written.
 * `transport` takes the place of HTTP, for example for Iroh.
 */
export async function openStoreWithFetchKey(
  crypto: CryptoAdapter,
  serverUrl: string,
  dbId: string,
  storeKind: StoreKind,
  key: FetchKey,
  options: { transport?: NetworkTransport; logger?: Logger } = {},
): Promise<ClientNetworkContentAddressedStore> {
  const { certificate } = key;
  const baseUrl = `${serverUrl.replace(/\/$/, "")}/${certificate.tenantId}`;
  const transport =
    options.transport ?? new HttpTransport({ baseUrl, tenantId: certificate.tenantId, dbId, storeKind }, options.logger);
  const store = new ClientNetworkContentAddressedStore(
    dbId,
    storeKind,
    transport,
    crypto,
    "",
    await importFetchSigningKey(crypto, key),
    await importRsaOaepPrivateKey(crypto, base64ToBytes(key.encryptionPrivateKey)),
    options.logger,
    certificate.signingPublicKey,
  );
  store.setFetchKeyCertificate(certificate);
  return store;
}

export interface BackgroundFetchTarget {
  dbId: string;
  storeKind?: StoreKind;
  /** The store the app reads later. Give `directory` first. */
  target: ContentAddressedStore;
  /** Where the last run stopped. Without it, each run looks at all entries again. */
  cursors?: SyncScanCursorStore;
}

export interface BackgroundFetchResult {
  /** New entries by database; those that were not reached are missing. */
  received: Record<string, number>;
  /** False if time ran out. The next run goes on from there. */
  complete: boolean;
  /** Databases the device may not read any more. */
  closed: string[];
}

/**
 * Brings new entries to this device while its keys are locked. Nothing is
 * decrypted or checked beyond the signature of each entry: as after any pull,
 * rights are judged when a database is opened.
 *
 * Fails with a {@link NetworkError} of type `USER_REVOKED` when the device was
 * removed or the key has expired. Then only opening the app helps.
 */
export async function fetchInBackground(
  crypto: CryptoAdapter,
  serverUrl: string,
  key: FetchKey,
  targets: BackgroundFetchTarget[],
  options: { signal?: AbortSignal; logger?: Logger } = {},
): Promise<BackgroundFetchResult> {
  const logger = options.logger ?? new MindooLogger(getDefaultLogLevel(), "BackgroundFetch", true);
  const result: BackgroundFetchResult = { received: {}, complete: true, closed: [] };
  for (const { dbId, storeKind = StoreKind.docs, target, cursors } of targets) {
    if (options.signal?.aborted) return { ...result, complete: false };
    const source = await openStoreWithFetchKey(crypto, serverUrl, dbId, storeKind, key, { logger });
    try {
      const done = await syncEntriesBetweenStores(source, target, { signal: options.signal }, {
        logger,
        cursors: cursors ?? { get: () => null, save: () => {}, delete: () => {} },
      });
      result.received[dbId] = (result.received[dbId] ?? 0) + done.transferred;
      if (done.cancelled) return { ...result, complete: false };
    } catch (error) {
      if (!(error instanceof NetworkError) || error.type !== NetworkErrorType.ACCESS_DENIED) throw error;
      if (!result.closed.includes(dbId)) result.closed.push(dbId);
    }
  }
  return result;
}
