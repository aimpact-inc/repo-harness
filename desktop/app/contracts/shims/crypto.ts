import { OperatorHost } from "repo-harness-native";

export interface Hasher {
  update(input: string | Uint8Array, inputEncoding?: string): Hasher;
  digest(encoding: "hex"): string;
}

function encodeBytesToUtf8OrLatin1(input: string | Uint8Array): string {
  if (typeof input === "string") return input;
  return new TextDecoder().decode(input);
}

export function createHash(algorithm: string): Hasher {
  if (algorithm.toLowerCase() !== "sha256") {
    throw new Error(`Unsupported hash algorithm in NSH runtime: ${algorithm}`);
  }
  const chunks: string[] = [];
  return {
    update(input: string | Uint8Array, _inputEncoding?: string) {
      chunks.push(encodeBytesToUtf8OrLatin1(input));
      return this;
    },
    digest(encoding: "hex") {
      if (encoding !== "hex") {
        throw new Error(`Unsupported digest encoding: ${encoding}`);
      }
      return OperatorHost.sha256Hex(chunks.join(""));
    },
  };
}
