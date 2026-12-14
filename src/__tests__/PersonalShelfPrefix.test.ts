/**
 * `mshelf_<grantDocId>` (Haven's shelf) is a built-in personal database: only
 * the owner's devices sync it, and the owner can ask for a purge of what they
 * took off the shelf.
 */
import { BUILTIN_PERSONAL_DATABASE_PREFIXES, personalDatabaseOwner } from "../core/builtinDbInvariants";

describe("Haven's shelf database", () => {
  it("is a built-in personal database prefix", () => {
    expect(BUILTIN_PERSONAL_DATABASE_PREFIXES).toContain("mshelf_");
    expect(personalDatabaseOwner("mshelf_abc12345")).toEqual({ prefix: "mshelf_", grantDocId: "abc12345" });
  });

  it("does not swallow other ids", () => {
    expect(personalDatabaseOwner("mshelf_")).toBeNull();
    expect(personalDatabaseOwner("mshelfx_abc")).toBeNull();
    expect(personalDatabaseOwner("shelf_abc")).toBeNull();
  });
});
