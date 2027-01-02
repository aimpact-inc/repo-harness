import { describe, test, expect } from "bun:test";
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { run, withTempRepo } from "./helpers/repo-fixture";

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
  test("plan-map should define canonical stack-family plans", () => {
    const planMap = loadPlanMap();
    const planCodes = Object.keys(planMap.plans).sort();
    expect(planCodes).toEqual(["A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L", "M"]);
  });

  test("AI-native profiles stay as overlays, not plan codes", () => {
    const planMap = loadPlanMap();
    const planCodes = Object.keys(planMap.plans).sort();
    const overlayDefaults = Object.fromEntries(
      planCodes.map((code) => [code, planMap.plans[code].aiNativeOverlayDefaults])
    );

    expect(planMap.plans.L.stack).toContain("Rust UI");
    expect(planCodes).not.toContain("N");
    expect(overlayDefaults.C?.defaultProfile).toBe("none");
    expect(overlayDefaults.C?.recommendedProfiles).toContain("runtime-console");
    expect(overlayDefaults.C?.recommendedProfiles).toContain("collaborative-editor");
    expect(overlayDefaults.D?.recommendedProfiles).toContain("sidecar-kernel");
    expect(overlayDefaults.E?.recommendedProfiles).toContain("product-copilot");
  });

  test("webapp rendering models stay as overlays, not plan codes", () => {
    const planMap = loadPlanMap();
    const planCodes = Object.keys(planMap.plans).sort();

    expect(planMap.plans.L.stack).toContain("Rust UI");
    expect(planCodes).not.toContain("N");
    expect(planMap.plans.B.webappRenderingDefaults?.defaultModel).toBe("client-only");
    expect(planMap.plans.C.webappRenderingDefaults?.defaultModel).toBe("start-workers");
    expect(planMap.plans.C.webappRenderingDefaults?.recommendedModels).toContain("start-workers");
    expect(planMap.plans.D.webappRenderingDefaults?.recommendedModels).toContain("start-workers");
    expect(planMap.plans.E.defaultTemplateVariables?.TECH_STACK_TABLE).toContain("Workers for SSR React webapps");
  });

  test("plan tiers should enforce core A-F/L/M and preset/custom G-K model", () => {
    const planMap = loadPlanMap();

    expect(planMap.planTiers?.core).toEqual(["A", "B", "C", "D", "E", "M", "F", "L"]);
    expect(planMap.planTiers?.presets).toEqual(["G", "H", "I", "J"]);
    expect(planMap.planTiers?.custom).toEqual(["K"]);
  });

  test("plan-map excludes retired stack names", () => {
    const planMap = read("assets/plan-map.json");

    expect(planMap).not.toContain("Remix + React");
    expect(planMap).not.toContain("UmiJS");
    expect(planMap).not.toContain("Web3 DApp");
    expect(planMap).not.toContain("Financial Trading");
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
    expect(planMap.plans.F.name).toBe("NSH + TSX native app");
    expect(planMap.plans.F.stack).toContain("TSX");
    expect(planMap.plans.L.name).toBe("NSH pure Rust native app");
    expect(planMap.plans.L.defaultLsp).toBe("rust-analyzer-lsp");
    expect(planMap.plans.M.defaultLsp).toBe("gopls-lsp");
    expect(planMap.plans.H.name).toBe("Go container/long-running service");
    expect(planMap.plans.J.stack).toContain("workers-rs");
    expect(planMap.plans.H.defaultLsp).toBe("gopls-lsp");
    expect(planMap.plans.J.defaultLsp).toBe("rust-analyzer-lsp");
  });

  test("plan-map tracks supported stacks, version pins and structure files", () => {
    const planMap = loadPlanMap();
    const planMapText = read("assets/plan-map.json");

    expect(planMapText).not.toContain("\"aliases\"");
    expect(planMapText).not.toContain("wrangler deploy");
    for (const retired of ["Expo Router", "NativeWind", "Go/Gin", "Vike", "Cloudflare Pages"]) {
      expect(planMapText).not.toContain(retired);
    }
    const versions = JSON.parse(read("assets/versions.json")) as Record<string, Record<string, string>>;
    expect(versions.backend.hono).toBe("5.x");
    expect(versions.core.vite).toBe("8.x");
    expect(versions.core.typescript).toBe("7.x");
    expect(versions.web["react-router"]).toBe("8.x");
    expect(versions.native.nsh).toBe("0.12.x");

    for (const code of Object.keys(planMap.plans)) {
      const structure = planMap.plans[code].defaultTemplateVariables?.PROJECT_STRUCTURE_FILE;
      if (structure) expect(existsSync(join(ROOT, structure))).toBe(true);
    }
  });

  test("scaffold mode is the one source for init-project create commands", () => {
    const planMap = loadPlanMap();
    const stackPlans = Object.entries(planMap.plans)
      .filter(([, plan]) => plan.scaffold === "stack")
      .map(([code]) => code)
      .sort();

    for (const plan of Object.values(planMap.plans)) {
      expect(["stack", "structure"]).toContain(plan.scaffold);
    }
    expect(stackPlans).toEqual(["B", "C", "D", "E", "F", "L", "M"]);
    withTempRepo("plan-map-create-", (cwd) => {
      const init = join(ROOT, "scripts/init-project.sh");
      // Stop at the stack creator before it installs dependencies.
      const result = run("bash", ["-c", `
        source "$1" demo B bun >/dev/null
        shift
        create_vite_app() { echo B; exit; }
        create_start_app() { echo C; exit; }
        create_workspace() { echo D; exit; }
        create_hono_worker() { echo E; exit; }
        create_nsgo_app() { echo M; exit; }
        create_nsh_app() { case "$1" in mixed) echo F ;; rust) echo L ;; *) exit 1 ;; esac; exit; }
        for STACK in "$@"; do (create_project); done
      `, "bash", init, ...stackPlans], cwd, { REPO_HARNESS_SOURCE_ONLY: "1" });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trim().split("\n")).toEqual(stackPlans);
    });
  });
  test("NSH stack plans invoke distinct official templates without installing Cargo", () => {
    withTempRepo("plan-map-nsh-", (cwd) => {
      const init = join(ROOT, "scripts/init-project.sh");
      const result = run("bash", ["-c", `
        source "$1" demo F bun >/dev/null
        nsh() { printf 'nsh %s %s %s %s\\n' "$1" "$2" "$3" "$4"; mkdir "$2"; }
        for STACK in F L; do
          PROJECT_NAME="app-$STACK"
          (create_project)
        done
      `, "bash", init], cwd, { REPO_HARNESS_SOURCE_ONLY: "1" });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("nsh init app-F --template mixed");
      expect(result.stdout).toContain("nsh init app-L --template rust");
      expect(existsSync(join(cwd, "app-F"))).toBe(true);
      expect(existsSync(join(cwd, "app-L"))).toBe(true);
    });
  });

  test("NSGo uses the official starter and Plan F permits the TSX-only template", () => {
    withTempRepo("plan-map-native-", (cwd) => {
      const init = join(ROOT, "scripts/init-project.sh");
      const result = run("bash", ["-c", `
        source "$1" demo F bun ts >/dev/null
        nsh() { printf 'nsh %s %s %s %s\\n' "$1" "$2" "$3" "$4"; mkdir "$2"; }
        nsgo() { printf 'nsgo %s %s %s %s\\n' "$1" "$2" "$3" "$4"; mkdir "$4"; }
        PROJECT_NAME=tsx-app
        (create_project)
        STACK=M
        PROJECT_NAME=go-app
        (create_project)
      `, "bash", init], cwd, { REPO_HARNESS_SOURCE_ONLY: "1" });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("nsh init tsx-app --template ts");
      expect(result.stdout).toContain("nsgo init -module example.com/go-app go-app");
      expect(existsSync(join(cwd, "go-app"))).toBe(true);
    });
  });

});
