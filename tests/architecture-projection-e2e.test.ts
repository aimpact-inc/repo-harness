import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");

function filesUnder(root: string): string[] {
  return readdirSync(root)
    .map((name) => join(root, name))
    .flatMap((path) => statSync(path).isDirectory() ? filesUnder(path) : [path])
    .sort();
}

function yamlFiles(directory: string): Record<string, unknown>[] {
  return filesUnder(directory)
    .filter((path) => path.endsWith(".yaml") || path.endsWith(".yml"))
    .map((path) => Bun.YAML.parse(readFileSync(path, "utf8")) as Record<string, unknown>);
}

describe("AXR7 repo-harness architecture consumer", () => {
  test("has one reviewed component and at least one reviewed relation/required flow for every capability", () => {
    const modelRoot = join(ROOT, ".archcontext", "model");
    const nodes = yamlFiles(join(modelRoot, "nodes"));
    const capabilities = nodes.filter((node) => node.kind === "capability");
    const components = nodes.filter((node) => node.kind === "component");
    const relations = yamlFiles(join(modelRoot, "relations"));
    const flows = yamlFiles(join(modelRoot, "flows"));

    expect(capabilities.length).toBeGreaterThan(0);
    expect(capabilities.map((node) => node.id)).not.toContain("capability.verification.codegraph-readiness");
    expect(nodes.map((node) => node.id)).not.toContain("external.codegraph");
    expect(new Set(capabilities.map(node => node.id)).size).toBe(capabilities.length);
    expect(new Set(components.map(node => node.parent))).toEqual(new Set(capabilities.map(node => node.id)));
    // Structure, not inventory: a model change needs no edit here.
    for (const entries of [nodes, relations, flows]) {
      expect(new Set(entries.map(entry => entry.id)).size).toBe(entries.length);
    }
    expect(relations.length).toBeGreaterThan(0);
    expect(flows.every((flow) => flow.schemaVersion === "archcontext.flow/v1")).toBe(true);
    expect(flows.every((flow) => flow.applicability === "required")).toBe(true);
    expect(new Set(flows.map((flow) => flow.capabilityId))).toEqual(new Set(capabilities.map((node) => node.id)));
  });

  test("authors no repository architecture policy or host projection preferences", () => {
    const policy = JSON.parse(readFileSync(join(ROOT, ".ai", "harness", "policy.json"), "utf8"));
    expect(policy.context.capability_source).toBe("archcontext");
    expect(policy.tooling).toBeUndefined();
    // Projection preferences live in ~/.repo-harness/config.json. The generated
    // repository architecture keys had no reader and adoption retires them.
    expect(policy.architecture).toBeUndefined();
  });
});
