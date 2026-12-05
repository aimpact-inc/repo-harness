// Type-only declarations for dead branches in synced upstream files
// (such as `evidence/file-syntax.ts`, `capabilities/registry.ts`, and
// `archctx-contracts/src/native-context.ts`) so TypeScript checks them
// without Node/Bun runtime polyfills.

declare namespace NodeJS {
  interface ProcessEnv {
    [key: string]: string | undefined;
  }
  type Signals = string;
}

declare const Bun: {
  TOML: { parse(text: string): unknown };
  YAML: { parse(text: string): unknown };
};
