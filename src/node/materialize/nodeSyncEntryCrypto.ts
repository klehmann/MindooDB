/**
 * Synchronous entry crypto on `node:crypto` for materialization workers (see
 * MaterializeDeps.sync): content hash, Ed25519 signature and AES-GCM, the
 * same checks as the WebCrypto path of materializeCore.
 */
import { createDecipheriv, createHash, createPublicKey, verify, type KeyObject } from "crypto";

import { buildEntrySigningBytes, entrySignatureFieldsFromEntry } from "../../core/crypto/EntrySignature";
import type { MaterializeDeps, MaterializeEntry } from "../../core/materialize/materializeCore";

export function nodeSyncEntryCrypto(): NonNullable<MaterializeDeps["sync"]> {
  const publicKeys = new Map<string, KeyObject>();
  const publicKey = (pem: string): KeyObject => {
    let key = publicKeys.get(pem);
    if (!key) {
      key = createPublicKey(pem);
      publicKeys.set(pem, key);
    }
    return key;
  };
  return {
    verify(entry: MaterializeEntry): boolean | undefined {
      try {
        if (createHash("sha256").update(entry.data).digest("hex") !== entry.meta.contentHash) return false;
        const key = publicKey(entry.meta.createdByPublicKey);
        if (entry.meta.metadataSignature) {
          const bytes = buildEntrySigningBytes(entrySignatureFieldsFromEntry(entry.meta));
          return verify(null, bytes, key, entry.meta.metadataSignature);
        }
        if (entry.requireMetadataSignature) return false;
        return verify(null, entry.data, key, entry.meta.signature);
      } catch {
        // An unusual key or signature encoding: let WebCrypto decide.
        return undefined;
      }
    },
    decrypt(entry: MaterializeEntry, keys: Record<string, Uint8Array[]>): Uint8Array | null | undefined {
      const payload = entry.data;
      if (payload.length < 12 + 16) return undefined;
      const iv = payload.subarray(0, 12);
      const body = payload.subarray(12, payload.length - 16);
      const tag = payload.subarray(payload.length - 16);
      for (const raw of keys[entry.meta.decryptionKeyId] ?? []) {
        if (raw.length !== 16 && raw.length !== 24 && raw.length !== 32) return undefined;
        try {
          const decipher = createDecipheriv(`aes-${raw.length * 8}-gcm` as "aes-256-gcm", raw, iv);
          decipher.setAuthTag(tag);
          const head = decipher.update(body);
          const tail = decipher.final();
          const out = new Uint8Array(head.length + tail.length);
          out.set(head, 0);
          out.set(tail, head.length);
          return out;
        } catch {
          // another version of the key
        }
      }
      return null;
    },
  };
}
