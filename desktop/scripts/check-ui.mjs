// Checks the app's one UI standard, the shadcn/ui kit in app/ui (app/ui/README.md):
// - the Lucide icons in assets/icons stay byte-equal to the pinned lucide-static devDependency;
// - screens (app/shell, app/features, app/desktop, app/components) compose the kit only: no `nsh/base` control
//   (window chrome `TitleBar` excepted), no import of app/legacy-ui, no arbitrary `-[…]` / `[prop:value]` classes,
//   no raw hex or rgb() color literals. The class and color rules read string literals only, so a tuple type or a
//   comment is no class.
// LEGACY_SCREENS lists the screens still on app/legacy-ui; it may only shrink. A listed screen that passes fails the
// check until it leaves the list. `--sync-icons` refreshes the icon copies instead of checking them.
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, posix } from "node:path";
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

// Whitespace is optional wherever punctuation separates the tokens: `import{Button}from"nsh/base"` is an import too.
const NSH_BASE_IMPORT = new RegExp(
  String.raw`\b(import|export)(?:\s+type\b)?(?:\s*(\{[^}]*\}|\*\s*as\s+[$\w]+|\*)|\s+([$\w]+(?:\s*,\s*(?:\{[^}]*\}|\*\s*as\s+[$\w]+))?))\s*from\s*(["'])nsh\/base(\/[^"']*)?\4|\bimport\s*(["'])nsh\/base(?:\/[^"']*)?\6|\b(?:import|require)\s*\(\s*(["'])nsh\/base(?:\/[^"']*)?\7\s*\)`,
  "g",
);

const LEGACY_UI_IMPORT =
  /(?:\bfrom\s*|\bimport\s*|\b(?:import|require)\s*\(\s*)(["'])(?:[^"']*\/)?legacy-ui(?:\/[^"']*)?\1/;

// One class token of a string literal: an arbitrary value (`w-[42px]`, `font-['Fira_Code']`, `data-[open]:p-1`) or a
// standalone arbitrary property (`[width:42px]`, `hover:[--gap:8px]`).
const ARBITRARY_CLASS = /[a-z0-9]-\[[^\]]+\]|(?:^|:)\[[a-z-][a-z0-9-]*:[^\]]+\]/;

const HEX_LITERAL = /^#[0-9a-fA-F]{3,8}$/;
const RGB_COLOR = /\brgba?\s*\(\s*[\d.]+%?\s*[,\s]\s*[\d.]+%?/i;

/**
 * Splits a source into its code without comments and the texts of its string literals (a template literal's text
 * parts; its `${}` expressions are code). A quote that does not close on its line starts no string: it is JSX text
 * (`don't`), as is a `//` in JSX text, which ends that line's code here.
 */
export function scanSource(src) {
  const strings = [];
  let code = "";
  const codeUntil = (start, closeOnBrace) => {
    let i = start;
    let depth = 0;
    while (i < src.length) {
      const c = src[i];
      const next = src[i + 1];
      if (c === "/" && next === "/") {
        const end = src.indexOf("\n", i);
        i = end === -1 ? src.length : end;
        continue;
      }
      if (c === "/" && next === "*") {
        const end = src.indexOf("*/", i + 2);
        i = end === -1 ? src.length : end + 2;
        code += " ";
        continue;
      }
      if (c === '"' || c === "'") {
        let j = i + 1;
        while (j < src.length && src[j] !== c && src[j] !== "\n") j += src[j] === "\\" ? 2 : 1;
        if (src[j] === c) {
          strings.push(src.slice(i + 1, j));
          code += src.slice(i, j + 1);
          i = j + 1;
          continue;
        }
      }
      if (c === "`") {
        i = template(i + 1);
        continue;
      }
      if (closeOnBrace && c === "{") depth++;
      if (closeOnBrace && c === "}") {
        if (depth === 0) return i + 1;
        depth--;
      }
      code += c;
      i++;
    }
    return i;
  };
  const template = (start) => {
    let i = start;
    let text = "";
    code += "`";
    while (i < src.length) {
      const c = src[i];
      if (c === "\\") {
        text += src.slice(i, i + 2);
        i += 2;
      } else if (c === "`") {
        code += "`";
        strings.push(text);
        return i + 1;
      } else if (c === "$" && src[i + 1] === "{") {
        strings.push(text);
        text = "";
        i = codeUntil(i + 2, true);
      } else {
        text += c;
        i++;
      }
    }
    strings.push(text);
    return i;
  };
  codeUntil(0, false);
  return { code, strings };
}

function importsDisallowedNshBase(src) {
  for (const m of src.matchAll(NSH_BASE_IMPORT)) {
    const [, keyword, braced, named, , subpath] = m;
    const clause = braced ?? named;
    if (keyword !== "import" || subpath || !clause?.startsWith("{") || !clause.endsWith("}")) {
      return true;
    }
    const names = clause
      .slice(1, -1)
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean);
    if (names.length === 0) continue;
    const disallowed = names.some((entry) => {
      const imported = entry.replace(/^type\s+/, "").split(/\s+as\s+/)[0].trim();
      return imported !== "TitleBar";
    });
    if (disallowed) return true;
  }
  return false;
}

const RULES = [
  { name: "imports a control from nsh/base", test: ({ code }) => importsDisallowedNshBase(code) },
  { name: "imports app/legacy-ui", test: ({ code }) => LEGACY_UI_IMPORT.test(code) },
  {
    name: "writes an arbitrary [...] class",
    test: ({ strings }) => strings.some((text) => text.split(/\s+/).some((token) => ARBITRARY_CLASS.test(token))),
  },
  {
    name: "writes a hex or rgb() color literal",
    test: ({ strings }) => strings.some((text) => HEX_LITERAL.test(text) || RGB_COLOR.test(text)),
  },
];

export function ruleViolations(src) {
  const scanned = scanSource(src);
  return RULES.filter((rule) => rule.test(scanned)).map((rule) => rule.name);
}

function screens(dir) {
  return readdirSync(join(ROOT, dir)).flatMap((name) => {
    const path = posix.join(dir, name);
    if (statSync(join(ROOT, path)).isDirectory()) return screens(path);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });
}

export function listScreenFiles() {
  return SCREEN_DIRS.flatMap(screens).sort();
}

export function layeringFailures() {
  const failures = [];
  for (const file of listScreenFiles()) {
    const src = readFileSync(join(ROOT, file), "utf8");
    const broken = ruleViolations(src);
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
