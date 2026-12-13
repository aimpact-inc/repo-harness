#!/usr/bin/env bun
// Thin CLI adapter over src/cli/installer/skill-sync.ts and
// src/effects/managed-tree.ts for scripts/sync-codex-installed-copies.sh.
// Lazy-loads ./skill-sync only for sync-installed-copies so managed-tree-hash
// runs against sparse fixture SOURCE_ROOT trees without package.json.
import { readFileSync } from "fs";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";
import {
  hashManagedTree,
  installedCopyTreeOptions,
  managedTreeEntries,
} from "../../effects/managed-tree";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = resolve(SCRIPT_DIR, "../../..");

function fail(message: string): never {
  console.error(`installed-copy-cli: ${message}`);
  process.exit(1);
}

async function main(argv: readonly string[]): Promise<void> {
  const [subcommand, ...rest] = argv;
  if (subcommand === "sync-installed-copies") {
    if (rest.length) {
      console.error("installed-copy-cli: retired sync arguments");
      process.exit(2);
    }
    const { syncInstalledSkillCopies } = await import("./skill-sync");
    try {
      const result = syncInstalledSkillCopies(
        process.env.REPO_HARNESS_SOURCE_ROOT ?? PACKAGE_ROOT,
        process.env,
        process.env.REPO_HARNESS_RUNTIME_TRANSACTION,
        join(PACKAGE_ROOT, "scripts", "sync-codex-installed-copies.sh"),
      );
      if (result.stdout) process.stdout.write(result.stdout);
      if (result.stderr) process.stderr.write(result.stderr);
    } catch (error) {
      fail((error as Error).message);
    }
    return;
  }
  if (subcommand === "managed-tree-hash") {
    // Single authority for installed-copy ownership hashes: the shell sync
    // script's owner markers and the TS installer must hash identically.
    const [root] = rest;
    if (!root || rest.length !== 1) fail("managed-tree-hash requires exactly one <root> argument");
    console.log(hashManagedTree(root));
    return;
  }
  if (subcommand === "installed-copy-files") {
    const [root, surface, contractPath] = rest;
    if (!root || !contractPath || rest.length !== 3 || (surface !== "canonical-skill" && surface !== "command-facade")) {
      fail("installed-copy-files requires <root> <canonical-skill|command-facade> <contract>");
    }
    const contract = JSON.parse(readFileSync(contractPath, "utf8"));
    for (const entry of managedTreeEntries(root, installedCopyTreeOptions(surface, contract))) {
      process.stdout.write(`${entry.path}\0`);
    }
    return;
  }
  fail(`unknown or missing subcommand "${subcommand ?? ""}"; expected sync-installed-copies|managed-tree-hash|installed-copy-files`);
}

await main(process.argv.slice(2));
