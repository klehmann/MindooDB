/**
 * Which fields of the `directory` database are stored as atomic strings.
 *
 * Hashes and encrypted values are never edited, only replaced. As collaborative
 * text they cost one Automerge operation per character, and two encrypted texts
 * written at the same time could be merged letter by letter, which nobody can
 * decrypt. The Rust implementation has the same list (`atomic_fields.rs`).
 */
import { MINDOO_VALUE_TAG, MindooValue } from "../values";

/** Whether the strings of a top-level field are hashes or encrypted. */
export function isAtomicDirectoryField(name: string): boolean {
  return (
    name.endsWith("_hash") ||
    name.endsWith("_hashes") ||
    name.endsWith("_encrypted") ||
    // Document keys, encrypted for their recipients.
    name === "pushto_users_keys"
  );
}

/** `value` with all strings in it as atomic ones, also inside of lists and objects. */
export function withAtomicStrings(value: unknown): unknown {
  if (typeof value === "string") return MindooValue.atomic(value);
  if (Array.isArray(value)) return Array.from(value, withAtomicStrings);
  if (value === null || typeof value !== "object") return value;
  const prototype = Object.getPrototypeOf(value);
  const isPlain = prototype === null || Object.getPrototypeOf(prototype) === null;
  if (!isPlain || MINDOO_VALUE_TAG in value) return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, withAtomicStrings(entry)]));
}
