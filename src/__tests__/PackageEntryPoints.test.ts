import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

/**
 * What the package exports at run time must be there for TypeScript, too. The declarations come from the same source
 * files as the code, so it is enough that each entry in package.json names the declarations of the file it runs, and
 * that `src/common.ts` names what all platforms have.
 */
const root = path.resolve(__dirname, "../..");
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));

/** Generated bundles without a source file of the same name. */
const WITHOUT_TYPES = ["./dist/browser/materialize-worker.mjs"];

type Entry = string | { [condition: string]: Entry };

function sourceOf(file: string): string {
  return path.join(root, file.replace(/^\.\/dist\//, "src/").replace(/(\.d\.ts|\.mjs|\.js)$/, ".ts"));
}

/** Every file that runs, with the declarations TypeScript finds for it. */
function targets(entry: Entry, name: string, types?: string): { name: string; runs: string; types: string }[] {
  if (typeof entry === "string") return [{ name, runs: entry, types: types ?? entry }];
  const own = typeof entry.types === "string" ? entry.types : types;
  return Object.entries(entry)
    .filter(([condition]) => condition !== "types")
    .flatMap(([condition, next]) => targets(next, `${name} (${condition})`, own));
}

const COMMON = "./dist/common.d.ts";
const all = Object.entries(pkg.exports as Record<string, Entry>)
  .flatMap(([name, entry]) => targets(entry, name))
  .filter(({ runs }) => !WITHOUT_TYPES.includes(runs));

describe("package entry points", () => {
  it.each(all.filter(({ types }) => types !== COMMON))("$name has the types of what it runs", ({ runs, types }) => {
    expect(existsSync(sourceOf(runs))).toBe(true);
    expect(sourceOf(types)).toBe(sourceOf(runs));
  });

  it("has the types of what all platforms export where the platform is not known", () => {
    expect(all.filter(({ types }) => types === COMMON).map(({ name }) => name)).toEqual([". (default) (default)"]);
    expect(pkg.types).toBe(COMMON);

    const files = ["node", "browser", "reactnative"].map((platform) => path.join(root, "src", platform, "index.ts"));
    const common = path.join(root, "src/common.ts");
    const { options } = ts.parseJsonConfigFileContent(
      ts.readConfigFile(path.join(root, "tsconfig.json"), ts.sys.readFile).config, ts.sys, root);
    const program = ts.createProgram([...files, common], { ...options, noEmit: true });
    const checker = program.getTypeChecker();
    const values = (file: string) => {
      const module = checker.getSymbolAtLocation(program.getSourceFile(file)!)!;
      return checker.getExportsOfModule(module)
        .filter((symbol) => {
          const target = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
          return (target.flags & ts.SymbolFlags.Value) !== 0;
        })
        .map((symbol) => symbol.name).sort();
    };
    const [first, ...others] = files.map(values);
    const shared = first.filter((name) => others.every((names) => names.includes(name)));
    expect(shared).toContain("createCryptoAdapter");
    expect(values(common)).toEqual(shared);
  }, 60_000);
});
