// Type-only declarations for dead branches in synced upstream files
// (such as `evidence/file-syntax.ts`, `capabilities/registry.ts`, and
// `archctx-contracts/src/native-context.ts`) so TypeScript checks them
// without Node/Bun runtime polyfills.
export {};

declare module "@nsh/llrt-types/buffer" {
  interface BufferConstructor {
    compare(left: Uint8Array, right: Uint8Array): number;
  }
}

declare global {
  const Bun: {
    TOML: { parse(text: string): unknown };
    YAML: { parse(text: string): unknown };
  };
}
