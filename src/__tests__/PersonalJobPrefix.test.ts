/**
 * `majob_<grantDocId>` (background jobs of Haven's built-in assistant) is a
 * built-in personal database: only the owner's devices sync it, and the owner
 * can ask for a purge of the jobs they delete.
 */
import { BUILTIN_PERSONAL_DATABASE_PREFIXES, personalDatabaseOwner } from "../core/builtinDbInvariants";

describe("Haven's assistant job database", () => {
  it("is a built-in personal database prefix", () => {
    expect(BUILTIN_PERSONAL_DATABASE_PREFIXES).toContain("majob_");
    expect(personalDatabaseOwner("majob_abc12345")).toEqual({ prefix: "majob_", grantDocId: "abc12345" });
  });

  it("does not swallow other ids", () => {
    expect(personalDatabaseOwner("majob_")).toBeNull();
    expect(personalDatabaseOwner("majobs_abc")).toBeNull();
    expect(personalDatabaseOwner("job_abc")).toBeNull();
  });
});
