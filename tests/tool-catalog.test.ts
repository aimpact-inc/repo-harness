import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";

import catalogJson from "../assets/tool-catalog.v1.json";
import { parseSkillSurfaceCatalog } from "../src/core/skill-surface/catalog";
import { PLUGIN_TIERS, type SurfaceOwner } from "../src/core/skill-surface/plugin-manifest";
import { decodeToolCatalog, TOOL_CATALOG, toolStatus, type ToolCatalogEntry } from "../src/core/tools/catalog";
import { renderToolCatalogRegion } from "../scripts/sync-reference-configs";

const ROOT = join(import.meta.dir, "..");
const DOC = readFileSync(join(ROOT, "assets/reference-configs/external-tooling.md"), "utf8");

/** A deep copy of the packaged catalog with one tool changed. */
function withTool(index: number, change: (tool: Record<string, unknown>) => void): unknown {
  const copy = structuredClone(catalogJson) as { tools: Record<string, unknown>[] };
  change(copy.tools[index]!);
  return copy;
}

const RESOURCE = catalogJson.tools.findIndex((tool) => tool.kind === "resource");
const CLI_TOOL = catalogJson.tools.findIndex((tool) => tool.kind === "cli");

describe("tool catalog decode", () => {
  // TOOL_CATALOG is decoded at module load; a decode failure fails this file.
  test("the packaged catalog holds the P0 entries", () => {
    const entries = TOOL_CATALOG.tools.map((tool) => [tool.id, tool.kind, tool.detector]);
    expect(entries).toEqual([
      ["waza", "skill", null],
      ["herdr-skill", "skill", "herdr_skill"],
      ["colab", "skill", null],
      ["gemini-notebook-mcp-cli", "cli", null],
      ["cua-driver", "cli", null],
      ["lemo-opuscar", "skill", null],
      ["shaders", "resource", null],
      ["awesome-design-md", "resource", null],
      ["claude-quickstarts", "resource", null],
    ]);
  });

  test("an extra or missing key fails", () => {
    expect(() => decodeToolCatalog(withTool(0, (tool) => { tool.install_command = "bun add x"; }))).toThrow("tool fields");
    expect(() => decodeToolCatalog(withTool(0, (tool) => { delete tool.license; }))).toThrow("tool fields");
    expect(() => decodeToolCatalog({ ...catalogJson, extra: true })).toThrow("catalog fields");
  });

  test("an unknown kind or category fails", () => {
    expect(() => decodeToolCatalog(withTool(0, (tool) => { tool.kind = "plugin"; }))).toThrow("kind");
    expect(() => decodeToolCatalog(withTool(0, (tool) => { tool.category = "testing"; }))).toThrow("category");
  });

  test("a url that is not plain https fails", () => {
    for (const url of ["http://github.com/tw93/Waza", "https://user:secret@github.com/tw93/Waza", "github.com/tw93/Waza", "https://github.com/a b"]) {
      expect(() => decodeToolCatalog(withTool(0, (tool) => { tool.url = url; }))).toThrow("url");
    }
  });

  test("a resource with a detector fails; a local tool may have none", () => {
    expect(() => decodeToolCatalog(withTool(RESOURCE, (tool) => { tool.detector = "waza"; }))).toThrow("detector");
    expect(() => decodeToolCatalog(withTool(CLI_TOOL, (tool) => { tool.kind = "local_tool"; tool.detector = null; }))).not.toThrow();
  });

  test("a wrong version, an empty list or a malformed scalar fails", () => {
    expect(() => decodeToolCatalog({ ...catalogJson, catalog_version: "repo-harness.tool-catalog.v2" })).toThrow("catalog_version");
    expect(() => decodeToolCatalog({ ...catalogJson, tools: [] })).toThrow("tools");
    expect(() => decodeToolCatalog(withTool(0, (tool) => { tool.license = "MIT License"; }))).toThrow("license");
    for (const license of ["MIT AND", "MIT and CC-BY-4.0", "(MIT OR Apache-2.0)", "MIT  AND CC-BY-4.0", "GPL-2.0 WITH Classpath-exception-2.0", "A AND B AND C AND D AND E"]) {
      expect(() => decodeToolCatalog(withTool(0, (tool) => { tool.license = license; }))).toThrow("license");
    }
    expect(() => decodeToolCatalog(withTool(0, (tool) => { tool.docs_anchor = "waza"; }))).toThrow("docs_anchor");
    expect(() => decodeToolCatalog(withTool(CLI_TOOL, (tool) => { tool.kind = "local_tool"; tool.detector = "tools.waza"; }))).toThrow("detector");
    expect(() => decodeToolCatalog(withTool(0, (tool) => { tool.id = "Waza"; }))).toThrow("tool id");
  });

  test("a license may be an SPDX expression of ids joined by AND or OR", () => {
    for (const license of ["MIT AND CC-BY-NC-4.0", "MIT OR Apache-2.0", "MIT AND CC-BY-4.0 AND CC0-1.0"]) {
      expect(decodeToolCatalog(withTool(0, (tool) => { tool.license = license; })).tools[0]!.license).toBe(license);
    }
    expect(TOOL_CATALOG.tools.find((tool) => tool.id === "lemo-opuscar")?.license).toBe("MIT AND CC-BY-NC-4.0");
  });

  test("a duplicate id fails", () => {
    expect(() => decodeToolCatalog(withTool(1, (tool) => { tool.id = catalogJson.tools[0]!.id; }))).toThrow("duplicate tool id");
  });

  test("malformed tags or install owners fail", () => {
    expect(() => decodeToolCatalog(withTool(0, (tool) => { tool.tags = ["Review"]; }))).toThrow("tags");
    expect(() => decodeToolCatalog(withTool(0, (tool) => { tool.tags = ["review", "review"]; }))).toThrow("tags");
    expect(() => decodeToolCatalog(withTool(0, (tool) => { tool.tags = "review"; }))).toThrow("tags");
    expect(() => decodeToolCatalog(withTool(0, (tool) => { tool.tags = ["a", "b", "c", "d", "e", "f", "g"]; }))).toThrow("tags");
    expect(() => decodeToolCatalog(withTool(0, (tool) => { tool.owner = "full"; }))).toThrow("owner");
    expect(() => decodeToolCatalog(withTool(0, (tool) => { tool.owner = ["core"]; }))).toThrow("owner");
    expect(() => decodeToolCatalog(withTool(RESOURCE, (tool) => { tool.owner = "core"; }))).toThrow("owner");
    expect(() => decodeToolCatalog(withTool(0, (tool) => { tool.author = "tw93 | x"; }))).toThrow("author");
  });

  test("text that would break the markdown table fails", () => {
    expect(() => decodeToolCatalog(withTool(0, (tool) => { tool.summary = { en: "a | b", zh: "x" }; }))).toThrow("summary.en");
    expect(() => decodeToolCatalog(withTool(0, (tool) => { tool.name = "`Waza`"; }))).toThrow("name");
  });
});

describe("tool install owners", () => {
  const skills = parseSkillSurfaceCatalog(readFileSync(join(ROOT, "assets/skill-commands/manifest.json"), "utf8"), { declared: true });
  if (skills.status !== "valid" || skills.catalog === null) throw new Error("skill-surface manifest invalid");
  const packages = skills.catalog.packages;

  /** The owner whose selection installs this entry; null when no selection does. */
  function expectedOwner(tool: ToolCatalogEntry): SurfaceOwner | null {
    // The runtime writes the hc manual directly as a core skill.
    if (tool.id === "herdr-skill") return packages.find(pkg => pkg.name === "herdr")!.owner;
    if (tool.id === "colab") return packages.find(pkg => pkg.name === "colab-gpu-runner")!.owner;
    const repo = new URL(tool.url).pathname.slice(1);
    const owners = new Set(packages
      .filter((pkg) => pkg.provider !== null && pkg.provider.split("@")[0] === repo && !pkg.explicitOnly)
      .map((pkg) => pkg.owner));
    if (owners.size > 1) throw new Error(`${tool.id} maps to more than one owner`);
    return [...owners][0] ?? null;
  }

  test("every entry matches the skill-surface manifest and the plugin surface owners", () => {
    for (const tool of TOOL_CATALOG.tools) expect([tool.id, tool.owner]).toEqual([tool.id, expectedOwner(tool)]);
    expect(TOOL_CATALOG.tools.find((tool) => tool.id === "waza")?.owner).toBeNull();
    expect(TOOL_CATALOG.tools.find((tool) => tool.id === "codegraph")).toBeUndefined();
  });

  test("skill tiers follow the skill-surface install owners", () => {
    expect(TOOL_CATALOG.tools.find(tool => tool.id === "waza")?.tier).toBe("optional");
    expect(TOOL_CATALOG.tools.find(tool => tool.id === "colab")?.tier).toBe("optional");
    for (const tool of TOOL_CATALOG.tools) {
      const owner = expectedOwner(tool);
      const tier = owner === null ? "optional" : owner === "core" ? "hard-dependency" : PLUGIN_TIERS[owner];
      expect([tool.id, tool.tier]).toEqual([tool.id, tool.kind === "skill" ? tier : null]);
    }
  });
});

describe("tool status", () => {
  test("a tool with a detector key is unknown; resources and tools without a detector are n/a", () => {
    const status = Object.fromEntries(TOOL_CATALOG.tools.map((tool) => [tool.id, toolStatus(tool)]));
    expect(status).toEqual({
      waza: "na", "herdr-skill": "unknown", colab: "na", "gemini-notebook-mcp-cli": "na", "cua-driver": "na", "lemo-opuscar": "na", shaders: "na", "awesome-design-md": "na", "claude-quickstarts": "na",
    });
  });
});

describe("external-tooling.md resource table", () => {
  test("the canonical doc matches the catalog", () => {
    expect(renderToolCatalogRegion(DOC, TOOL_CATALOG)).toBe(DOC);
  });

  test("a catalog change without --write is drift", () => {
    const changed = decodeToolCatalog(withTool(RESOURCE, (tool) => { tool.license = "Apache-2.0"; }));
    expect(renderToolCatalogRegion(DOC, changed)).not.toBe(DOC);
  });

  test("a hand edit inside the region is drift", () => {
    const edited = DOC.replace("| MIT |\n<!-- tool-catalog:resources:end -->", "| BSD |\n<!-- tool-catalog:resources:end -->");
    expect(edited).not.toBe(DOC);
    expect(renderToolCatalogRegion(edited, TOOL_CATALOG)).not.toBe(edited);
  });

  test("a missing or duplicated marker fails instead of skipping the table", () => {
    expect(() => renderToolCatalogRegion(DOC.replace("<!-- tool-catalog:resources:end -->", ""), TOOL_CATALOG)).toThrow("exactly one");
    expect(() => renderToolCatalogRegion(DOC.replace("<!-- tool-catalog:resources:begin -->", ""), TOOL_CATALOG)).toThrow("exactly one");
    expect(() => renderToolCatalogRegion(`${DOC}\n<!-- tool-catalog:resources:begin -->\n`, TOOL_CATALOG)).toThrow("exactly one");
  });
});
