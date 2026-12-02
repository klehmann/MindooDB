import { DEFAULT_CORS_ORIGINS, resolveCorsOrigins } from "../server/corsOrigins";
import { corsPreflight, parseCorsOrigins } from "../cloudflare/http";

describe("CORS origins (MINDOODB_CORS_ORIGIN)", () => {
  test("the built-in defaults: Haven, its develop preview, the guest pages and Haven's dev servers", () => {
    expect(DEFAULT_CORS_ORIGINS).toEqual([
      "http://localhost:4173",
      "http://localhost:4174",
      "http://localhost:4175",
      "https://haven.mindoodb.com",
      "https://mindoodb-haven-develop.pages.dev",
      "https://haven-ext.mindoodb.com",
    ]);
  });

  test("not set or empty: the defaults", () => {
    expect(resolveCorsOrigins(undefined)).toEqual([...DEFAULT_CORS_ORIGINS]);
    expect(resolveCorsOrigins("")).toEqual([...DEFAULT_CORS_ORIGINS]);
    expect(resolveCorsOrigins("  ")).toEqual([...DEFAULT_CORS_ORIGINS]);
  });

  test("a list replaces the defaults; none turns CORS off", () => {
    expect(resolveCorsOrigins(" https://a.example.com , ,https://b.example.com ")).toEqual(["https://a.example.com", "https://b.example.com"]);
    expect(resolveCorsOrigins("none")).toEqual([]);
    expect(resolveCorsOrigins("NONE")).toEqual([]);
  });

  test("the Worker answers a preflight from a default origin, not from another one", () => {
    const origins = parseCorsOrigins("");
    const preflight = (origin: string) =>
      corsPreflight(new Request("https://sync.example.com/t1/auth/challenge", { method: "OPTIONS", headers: { Origin: origin } }), origins);
    expect(preflight("https://haven-ext.mindoodb.com")?.headers.get("access-control-allow-origin")).toBe("https://haven-ext.mindoodb.com");
    expect(preflight("https://evil.example.com")?.headers.get("access-control-allow-origin") ?? null).toBeNull();
    expect(corsPreflight(new Request("https://sync.example.com/x", { method: "OPTIONS", headers: { Origin: "https://haven.mindoodb.com" } }), parseCorsOrigins("none"))).toBeNull();
  });
});
