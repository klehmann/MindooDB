// The types of `import ... from "mindoodb"` where the platform is not known to TypeScript, as with
// `moduleResolution: "bundler"`: what the entry points of Node.js, browsers and React Native all export.
// This file is for types only. At run time the package picks the entry point of the platform.
import type { CryptoAdapter } from "./core";

export * from "./core";

/** The crypto adapter of the platform that the program runs on. */
export declare function createCryptoAdapter(): CryptoAdapter;
