// Type-only declarations for dead branches in root `src/core` files and
// `archctx-contracts@0.25.0` (whose `src/browser.ts` re-exports types from
// `native-context.ts` -> `failure.ts` and `schema.ts`) so TypeScript checks
// them under NSH's `"types": []` without Node/Bun runtime polyfills.

declare namespace NodeJS {
  interface ProcessEnv {
    [key: string]: string | undefined;
  }
}

declare const Bun: {
  TOML: { parse(text: string): unknown };
};

declare module "node:crypto" {
  export function createHash(algorithm: string): {
    update(data: string, encoding?: "utf8"): { digest(encoding: "hex"): string };
  };
}

declare module "node:path" {
  export function isAbsolute(path: string): boolean;
}

declare module "node:util/types" {
  export function isNativeError(value: unknown): value is Error;
}
