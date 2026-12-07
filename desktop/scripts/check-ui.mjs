// Checks the app's one UI standard, the shadcn/ui kit in app/ui (app/ui/README.md):
// - the Lucide icons in assets/icons stay byte-equal to the pinned lucide-static devDependency;
// - screens (app/shell, app/features, app/desktop, app/components) compose the kit only: no `nsh/base` control
//   (window chrome `TitleBar` excepted), no import of app/legacy-ui, no arbitrary `-[…]` classes, no hex literals.
// LEGACY_SCREENS lists the screens still on app/legacy-ui; it may only shrink. A listed screen that passes fails the
// check until it leaves the list. `--sync-icons` refreshes the icon copies instead of checking them.
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ICONS_DIR = join(ROOT, "assets/icons");
const SCREEN_DIRS = ["app/shell", "app/features", "app/desktop", "app/components"];

export const LEGACY_SCREENS = [
  "app/desktop/StartupErrorView.tsx",
  "app/features/antigravity-acp/AntigravityAcpPage.tsx",
  "app/features/architecture/ArchitectureHistory.tsx",
  "app/features/architecture/ArchitectureLayers.tsx",
  "app/features/architecture/ArchitectureMap.tsx",
  "app/features/architecture/ArchitectureMapParts.tsx",
  "app/features/architecture/ArchitectureModules.tsx",
  "app/features/architecture/ArchitectureSceneCanvas.tsx",
  "app/features/architecture/ArchitectureSequence.tsx",
  "app/features/architecture/ArchitectureTopology.tsx",
  "app/features/architecture/ArchitectureWorkspace.tsx",
  "app/features/architecture/ModuleGraph.tsx",
  "app/features/board/BoardOffice.tsx",
  "app/features/board/BoardPage.tsx",
  "app/features/board/OfficeAdvisorDialog.tsx",
  "app/features/board/OfficeSetupChecklist.tsx",
  "app/features/board/SeatsPage.tsx",
  "app/features/board/TaskDrawer.tsx",
  "app/features/bots/BotsPage.tsx",
  "app/features/cli/CliPage.tsx",
  "app/features/docs/DocsMarkdown.tsx",
  "app/features/docs/DocsPage.tsx",
  "app/features/home/HomePage.tsx",
  "app/features/repositories/LanguageControls.tsx",
  "app/features/repositories/RepositoriesPage.tsx",
  "app/features/rules/RulesCandidateDrawer.tsx",
  "app/features/rules/RulesPage.tsx",
  "app/features/settings/SettingsPage.tsx",
  "app/features/setup/SetupPages.tsx",
  "app/features/system/NotifyStatusCard.tsx",
  "app/features/system/RuntimeBadges.tsx",
  "app/features/system/SystemPage.tsx",
  "app/features/tests/TestsPage.tsx",
  "app/features/tools/ToolsPage.tsx",
  "app/features/worktrees/CleanupPlanReview.tsx",
  "app/features/worktrees/WorktreesPage.tsx",
  "app/features/worktrees/worktrees-api.ts",
];

const RULES = [
  {
    name: "imports a control from nsh/base",
    test: (src) =>
      [...src.matchAll(/import\s*\{([^}]*)\}\s*from\s*"nsh\/base"/g)].some((m) =>
        m[1].split(",").some((name) => name.trim() !== "" && name.trim() !== "TitleBar"),
      ),
  },
  { name: "imports app/legacy-ui", test: (src) => /from\s*"[./]*legacy-ui"/.test(src) },
  { name: "writes an arbitrary [...] class", test: (src) => /\b[a-z]+(?:-[a-z]+)*-\[[^\]\s"]+\]/.test(src) },
  { name: "writes a hex color literal", test: (src) => /["'`]#[0-9a-fA-F]{3,8}["'`]/.test(src) },
];

function screens(dir) {
  return readdirSync(join(ROOT, dir)).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(join(ROOT, path)).isDirectory()) return screens(path);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });
}

export function layeringFailures() {
  const failures = [];
  for (const file of SCREEN_DIRS.flatMap(screens).sort()) {
    const src = readFileSync(join(ROOT, file), "utf8");
    const broken = RULES.filter((rule) => rule.test(src)).map((rule) => rule.name);
    const listed = LEGACY_SCREENS.includes(file);
    if (broken.length > 0 && !listed) failures.push(`${file}: ${broken.join("; ")} (compose app/ui instead)`);
    if (broken.length === 0 && listed) failures.push(`${file}: on the kit now; remove it from LEGACY_SCREENS`);
  }
  for (const file of LEGACY_SCREENS) {
    try {
      statSync(join(ROOT, file));
    } catch {
      failures.push(`${file}: listed in LEGACY_SCREENS but missing`);
    }
  }
  return failures;
}

export function iconCopies() {
  const lucide = dirname(createRequire(import.meta.url).resolve("lucide-static/package.json"));
  const names = readdirSync(ICONS_DIR).filter((name) => name.endsWith(".svg"));
  return [
    { file: "LICENSE", source: join(lucide, "LICENSE") },
    ...names.map((name) => ({ file: name, source: join(lucide, "icons", name) })),
  ].map(({ file, source }) => ({
    file,
    vendored: readFileSync(join(ICONS_DIR, file), "utf8"),
    upstream: readFileSync(source, "utf8"),
  }));
}

if (import.meta.main) {
  const stale = iconCopies().filter((copy) => copy.vendored !== copy.upstream);
  if (process.argv.includes("--sync-icons")) {
    for (const copy of stale) writeFileSync(join(ICONS_DIR, copy.file), copy.upstream);
    console.log(`${stale.length} icon file(s) refreshed`);
    process.exit(0);
  }
  const failures = [
    ...stale.map((copy) => `assets/icons/${copy.file}: differs from lucide-static; run bun run icons:sync`),
    ...layeringFailures(),
  ];
  if (failures.length > 0) {
    console.error(failures.join("\n"));
    process.exit(1);
  }
  console.log(`ui check passed (${LEGACY_SCREENS.length} legacy screens left)`);
}
