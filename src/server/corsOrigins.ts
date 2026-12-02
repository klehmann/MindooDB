/**
 * Browser origins a MindooDB server lets call its API (CORS), shared by the
 * Node server and the Cloudflare Worker.
 *
 * `MINDOODB_CORS_ORIGIN`:
 * - not set or empty: {@link DEFAULT_CORS_ORIGINS} (Haven, its develop
 *   preview, the guest pages of secured links and Haven's local dev servers);
 * - a comma-separated list: exactly these origins, the defaults are not added
 *   (list them again to keep them);
 * - `none`: CORS off, no browser origin may call the API.
 */
export const DEFAULT_CORS_ORIGINS: readonly string[] = Object.freeze([
  "http://localhost:4173",
  "http://localhost:4174",
  "http://localhost:4175",
  "https://haven.mindoodb.com",
  "https://mindoodb-haven-develop.pages.dev",
  "https://haven-ext.mindoodb.com",
]);

/** The allowed origins for a `MINDOODB_CORS_ORIGIN` value (see the module comment). */
export function resolveCorsOrigins(raw: string | undefined): string[] {
  const value = (raw ?? "").trim();
  if (!value) return [...DEFAULT_CORS_ORIGINS];
  if (value.toLowerCase() === "none") return [];
  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}
