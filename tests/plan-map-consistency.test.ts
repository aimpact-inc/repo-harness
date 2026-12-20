import { describe, test, expect } from "bun:test";
import { existsSync, readFileSync } from "fs";
import { join } from "path";

const ROOT = join(import.meta.dir, "..");

function read(relPath: string): string {
  return readFileSync(join(ROOT, relPath), "utf-8");
}

interface PlanEntry {
  name: string;
  stack: string;
  scaffold: string;
  defaultLsp?: string;
  aiNativeOverlayDefaults?: { defaultProfile?: string; recommendedProfiles?: string[] };
  webappRenderingDefaults?: { defaultModel?: string; recommendedModels?: string[] };
  defaultTemplateVariables?: Record<string, string>;
}

interface PlanMap {
  plans: Record<string, PlanEntry>;
  planTiers?: { core?: string[]; presets?: string[]; custom?: string[] };
}

function loadPlanMap(): PlanMap {
  return JSON.parse(read("assets/plan-map.json")) as PlanMap;
}

describe("Plan map consistency", () => {
  test("plan-map should define canonical A..K plans", () => {
    const planMap = loadPlanMap();
    const planCodes = Object.keys(planMap.plans).sort();
    expect(planCodes).toEqual(["A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K"]);
  });

  test("AI-native profiles stay as overlays, not plan codes", () => {
    const planMap = loadPlanMap();
    const planCodes = Object.keys(planMap.plans).sort();
    const overlayDefaults = Object.fromEntries(
      planCodes.map((code) => [code, planMap.plans[code].aiNativeOverlayDefaults])
    );

    expect(planCodes).not.toContain("L");
    expect(overlayDefaults.C?.defaultProfile).toBe("none");
    expect(overlayDefaults.C?.recommendedProfiles).toContain("runtime-console");
    expect(overlayDefaults.C?.recommendedProfiles).toContain("collaborative-editor");
    expect(overlayDefaults.D?.recommendedProfiles).toContain("sidecar-kernel");
    expect(overlayDefaults.E?.recommendedProfiles).toContain("product-copilot");
  });

  test("webapp rendering models stay as overlays, not plan codes", () => {
    const planMap = loadPlanMap();
    const planCodes = Object.keys(planMap.plans).sort();

    expect(planCodes).not.toContain("L");
    expect(planMap.plans.B.webappRenderingDefaults?.defaultModel).toBe("client-only");
    expect(planMap.plans.C.webappRenderingDefaults?.defaultModel).toBe("start-workers");
    expect(planMap.plans.C.webappRenderingDefaults?.recommendedModels).toContain("start-workers");
    expect(planMap.plans.D.webappRenderingDefaults?.recommendedModels).toContain("start-workers");
    expect(planMap.plans.E.defaultTemplateVariables?.TECH_STACK_TABLE).toContain("Workers for SSR React webapps");
  });

  test("plan tiers should enforce core A-F and preset/custom G-K model", () => {
    const planMap = loadPlanMap();

    expect(planMap.planTiers?.core).toEqual(["A", "B", "C", "D", "E", "F"]);
    expect(planMap.planTiers?.presets).toEqual(["G", "H", "I", "J"]);
    expect(planMap.planTiers?.custom).toEqual(["K"]);
  });

  test("docs should not reference deprecated plan labels", () => {
    const skill = read("SKILL.md");
    const techStacks = read("references/tech-stacks.md");
    const planMap = read("assets/plan-map.json");

    expect(planMap).not.toContain("Remix + React");
    expect(planMap).not.toContain("UmiJS");
    expect(planMap).not.toContain("Web3 DApp");
    expect(planMap).not.toContain("Financial Trading");
    expect(skill).not.toContain("Plan C+");
    expect(skill).not.toContain("Plan L");
    expect(techStacks).not.toContain("Plan C+");
    expect(techStacks).not.toContain("Plan L");
  });

  test("plan-map routes codes as stack families", () => {
    const planMap = loadPlanMap();

    expect(planMap.plans.A.name).toBe("Astro-first SSR/content shell");
    expect(planMap.plans.B.name).toBe("Vite 8 client-only app shell");
    expect(planMap.plans.C.name).toBe("TanStack Start Workers webapp");
    expect(planMap.plans.C.stack).toContain("Cloudflare Workers");
    expect(planMap.plans.D.stack).toContain("Bun Workspaces");
    expect(planMap.plans.E.stack).toContain("Cloudflare");
    expect(planMap.plans.E.defaultTemplateVariables?.TECH_STACK_TABLE).toContain("D1 is opt-in only");
    expect(planMap.plans.F.name).toBe("NSH native app");
    expect(planMap.plans.F.stack).toContain("NSH");
    expect(planMap.plans.H.name).toBe("Go container/long-running service");
    expect(planMap.plans.J.stack).toContain("workers-rs");
    expect(planMap.plans.H.defaultLsp).toBe("gopls-lsp");
    expect(planMap.plans.J.defaultLsp).toBe("rust-analyzer-lsp");
  });

  test("stack docs recommend NSH for native apps and keep retired stacks out", () => {
    const planMap = loadPlanMap();
    const planMapText = read("assets/plan-map.json");
    const techStacks = read("references/tech-stacks.md");

    expect(planMapText).not.toContain("\"aliases\"");
    expect(planMapText).not.toContain("wrangler deploy");
    expect(techStacks).toContain("cf deploy");
    for (const retired of ["Expo Router", "NativeWind", "Go/Gin", "Vike", "Cloudflare Pages"]) {
      expect(planMapText).not.toContain(retired);
      expect(techStacks).not.toContain(retired);
    }
    expect(techStacks).toContain("Do not use WebView shells (Tauri,");
    expect(techStacks).toContain("NSGo only for WeChat/Douyin mini-program trials");
    expect(techStacks).toContain("The default backend is Hono 5 + TypeScript on Cloudflare Workers.");

    const versions = JSON.parse(read("assets/versions.json")) as Record<string, Record<string, string>>;
    expect(versions.backend.hono).toBe("5.x");
    expect(versions.core.vite).toBe("8.x");
    expect(versions.core.typescript).toBe("7.x");
    expect(versions.web["react-router"]).toBe("8.x");
    expect(versions.native.nsh).toBe("0.10.x");

    for (const code of Object.keys(planMap.plans)) {
      const structure = planMap.plans[code].defaultTemplateVariables?.PROJECT_STRUCTURE_FILE;
      if (structure) expect(existsSync(join(ROOT, structure))).toBe(true);
    }
  });

  test("canonical plan labels live in on-demand stack docs, not the root router", () => {
    const skill = read("SKILL.md");
    const techStacks = read("references/tech-stacks.md");

    for (const plan of ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K"]) {
      expect(skill).not.toContain(`Plan ${plan}`);
      expect(techStacks).toContain(`Plan ${plan}`);
    }

    expect(skill).not.toContain("Core Plans (A-F)");
    expect(skill).not.toContain("Custom Presets (G-K)");
    expect(techStacks).toContain("Core Plans (A-F)");
    expect(techStacks).toContain("Custom Presets (G-K)");
  });
  test("scaffold mode is the one source for init-project create commands", () => {
    const planMap = loadPlanMap();
    const script = read("scripts/init-project.sh");
    const block = script.slice(script.indexOf("create_project() {"), script.indexOf("# Plan B:"));
    const createBranches = [...block.matchAll(/^\s+([A-Z])\) create_/gmu)].map((match) => match[1]).sort();
    const stackPlans = Object.entries(planMap.plans)
      .filter(([, plan]) => plan.scaffold === "stack")
      .map(([code]) => code)
      .sort();

    for (const plan of Object.values(planMap.plans)) {
      expect(["stack", "structure"]).toContain(plan.scaffold);
    }
    expect(stackPlans).toEqual(["B", "C", "D", "E", "F"]);
    expect(createBranches).toEqual(stackPlans);
    expect(block).toContain('"plans.$STACK.scaffold"');
  });
});
