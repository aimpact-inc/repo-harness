// Checks the app's one UI standard, the shadcn/ui kit in app/ui (app/ui/README.md):
// - the Lucide icons in assets/icons stay byte-equal to the pinned lucide-static devDependency;
// - screens (app/shell, app/features, app/desktop, app/components) compose the kit only: no `nsh/base` control
//   (window chrome `TitleBar` excepted), no import of app/legacy-ui, no arbitrary `-[…]` / `[prop:value]` class, no
//   raw hex or rgb() color literal, and no component of a screen still in LEGACY_SCREENS rendered as JSX.
// The rules read TSX syntax nodes (TypeScript's parser, `typescript/unstable`): import declarations, class attribute
// values and string literals, so comments, JSX text and types are never read as code or classes.
// LEGACY_SCREENS lists the screens still on app/legacy-ui; it may only shrink. A listed screen that passes fails the
// check until it leaves the list. `--sync-icons` refreshes the icon copies instead of checking them.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { API } from "typescript/unstable/async";
import { SyntaxKind } from "typescript/unstable/ast";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ICONS_DIR = join(ROOT, "assets/icons");
const SCREEN_DIRS = ["app/shell", "app/features", "app/desktop", "app/components"];

export const LEGACY_SCREENS = [
  "app/desktop/StartupErrorView.tsx",
  "app/features/antigravity-acp/AntigravityAcpPage.tsx",
  "app/features/architecture/ArchitectureHistory.tsx",
  "app/features/architecture/ArchitectureLayers.tsx",
  "app/features/architecture/ArchitectureMap.tsx",
  "app/features/architecture/ArchitectureModules.tsx",
  "app/features/architecture/ArchitectureSequence.tsx",
  "app/features/architecture/ArchitectureWorkspace.tsx",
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

// The shell files that mount whole pages. Each page leaves LEGACY_SCREENS in its own slice, so mounting a listed page
// is no legacy control here; inside a feature, a listed component keeps its parent on the list.
const PAGE_HOSTS = ["app/shell/RepoHarnessApp.tsx", "app/shell/WorkspaceHost.tsx"];

// One class token: an arbitrary value (`w-[42px]`, `font-['Fira_Code']`, `data-[open]:p-1`) or a standalone arbitrary
// property (`[width:42px]`, `hover:[--gap:8px]`).
const ARBITRARY_CLASS = /[a-z0-9]-\[[^\]]+\]|(?:^|:)\[[a-z-][a-z0-9-]*:[^\]]+\]/;

const HEX_LITERAL = /^#[0-9a-fA-F]{3,8}$/;
// A complete rgb()/rgba() value with at least one component: signed, `none`, `/ alpha` and relative (`from …`) forms.
const RGB_COLOR = /\brgba?\(\s*[^()\s][^()]*\)/i;

// A template's `${}` stands for one value, so `w-[${width}px]` reads as the class `w-[0px]`.
const TEMPLATE_HOLE = "0";

function templateText(node) {
  return [node.head.text, ...node.templateSpans.map((span) => TEMPLATE_HOLE + span.literal.text)].join("");
}

function isClassAttribute(name) {
  return name === "class" || name.endsWith("Class");
}

function jsxTagRoot(tag) {
  let node = tag;
  while (node.kind === SyntaxKind.PropertyAccessExpression) node = node.expression;
  return node.kind === SyntaxKind.Identifier ? node.text : null;
}

/** What the rules read from one source file's syntax tree. */
function sourceFacts(sourceFile) {
  const imports = [];
  const strings = [];
  const classRoots = [];
  const tags = new Set();
  const declarations = new Map();
  const visit = (node) => {
    switch (node.kind) {
      case SyntaxKind.ImportDeclaration: {
        const clause = node.importClause;
        const named = clause?.namedBindings?.kind === SyntaxKind.NamedImports ? clause.namedBindings.elements : [];
        imports.push({
          specifier: node.moduleSpecifier.text,
          kind: "import",
          defaultName: clause?.name?.text ?? null,
          namespaceName: clause?.namedBindings?.kind === SyntaxKind.NamespaceImport ? clause.namedBindings.name.text : null,
          named: named.map((entry) => ({ imported: (entry.propertyName ?? entry.name).text, local: entry.name.text })),
          sideEffect: clause === undefined,
        });
        return;
      }
      case SyntaxKind.ExportDeclaration:
        if (node.moduleSpecifier) imports.push({ specifier: node.moduleSpecifier.text, kind: "export", named: [] });
        return;
      case SyntaxKind.CallExpression: {
        const callee = node.expression;
        const [first] = node.arguments;
        const dynamic = callee.kind === SyntaxKind.ImportKeyword || (callee.kind === SyntaxKind.Identifier && callee.text === "require");
        if (dynamic && first?.kind === SyntaxKind.StringLiteral) imports.push({ specifier: first.text, kind: "dynamic", named: [] });
        break;
      }
      case SyntaxKind.VariableDeclaration:
        if (node.name.kind === SyntaxKind.Identifier && node.initializer) declarations.set(node.name.text, node.initializer);
        break;
      case SyntaxKind.JsxOpeningElement:
      case SyntaxKind.JsxSelfClosingElement: {
        const root = jsxTagRoot(node.tagName);
        if (root) tags.add(root);
        break;
      }
      case SyntaxKind.JsxAttribute:
        if (node.name.kind === SyntaxKind.Identifier && isClassAttribute(node.name.text) && node.initializer) {
          classRoots.push(node.initializer);
        }
        break;
      case SyntaxKind.StringLiteral:
      case SyntaxKind.NoSubstitutionTemplateLiteral:
        strings.push(node.text);
        break;
      case SyntaxKind.TemplateExpression:
        strings.push(templateText(node));
        break;
    }
    node.forEachChild(visit);
  };
  visit(sourceFile);

  // A class value's texts: its literals and templates, and the same-file constants it names (`class={VARIANT[v]}`).
  const classes = [];
  const followed = new Set();
  const collect = (node) => {
    if (node.kind === SyntaxKind.StringLiteral || node.kind === SyntaxKind.NoSubstitutionTemplateLiteral) {
      classes.push(node.text);
      return;
    }
    if (node.kind === SyntaxKind.TemplateExpression) {
      classes.push(templateText(node));
      for (const span of node.templateSpans) collect(span.expression);
      return;
    }
    if (node.kind === SyntaxKind.Identifier) {
      const initializer = declarations.get(node.text);
      if (initializer && !followed.has(node.text)) {
        followed.add(node.text);
        collect(initializer);
      }
      return;
    }
    node.forEachChild(collect);
  };
  classRoots.forEach(collect);
  return { imports, strings, classes, tags };
}

/**
 * Parses TSX sources (path → text) with TypeScript's parser in one session; returns path → facts. The sources are
 * written to a temporary project, so the parser reads real paths on every platform.
 */
export async function parseSources(sources) {
  const files = Object.keys(sources);
  const dir = mkdtempSync(join(tmpdir(), "rh-check-ui-"));
  const api = new API({ cwd: dir });
  try {
    for (const file of files) {
      mkdirSync(join(dir, dirname(file)), { recursive: true });
      writeFileSync(join(dir, file), sources[file]);
    }
    const config = { compilerOptions: { jsx: "preserve", noLib: true, noResolve: true, types: [] }, files };
    writeFileSync(join(dir, "tsconfig.json"), JSON.stringify(config));
    const snapshot = await api.updateSnapshot({ openProjects: [join(dir, "tsconfig.json")] });
    const [project] = snapshot.getProjects();
    const parsed = (await project.program.getSourceFileNames()).map((name) => name.replaceAll("\\", "/"));
    const facts = new Map();
    for (const file of files) {
      const name = parsed.find((entry) => entry.endsWith(`/${file}`));
      const sourceFile = name === undefined ? undefined : await project.program.getSourceFile(name);
      if (!sourceFile) throw new Error(`${file}: TypeScript returned no syntax tree`);
      facts.set(file, sourceFacts(sourceFile));
    }
    return facts;
  } finally {
    await api.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function importsDisallowedNshBase({ imports }) {
  return imports.some((entry) => {
    if (entry.specifier !== "nsh/base" && !entry.specifier.startsWith("nsh/base/")) return false;
    if (entry.kind !== "import" || entry.specifier !== "nsh/base" || entry.sideEffect) return true;
    if (entry.defaultName || entry.namespaceName) return true;
    return entry.named.some((name) => name.imported !== "TitleBar");
  });
}

const RULES = [
  { name: "imports a control from nsh/base", test: importsDisallowedNshBase },
  {
    name: "imports app/legacy-ui",
    test: ({ imports }) => imports.some((entry) => /(?:^|\/)legacy-ui(?:\/|$)/.test(entry.specifier)),
  },
  {
    name: "writes an arbitrary [...] class",
    test: ({ classes }) => classes.some((text) => text.split(/\s+/).some((token) => ARBITRARY_CLASS.test(token))),
  },
  {
    name: "writes a hex or rgb() color literal",
    test: ({ strings }) => strings.some((text) => HEX_LITERAL.test(text) || RGB_COLOR.test(text)),
  },
];

function fileViolations(facts) {
  return RULES.filter((rule) => rule.test(facts)).map((rule) => rule.name);
}

/** The single-file rules a screen source breaks. */
export async function ruleViolations(src) {
  const facts = await parseSources({ "app/screen.tsx": src });
  return fileViolations(facts.get("app/screen.tsx"));
}

function resolveScreen(from, specifier, known) {
  if (!specifier.startsWith(".")) return null;
  const target = posix.normalize(posix.join(posix.dirname(from), specifier));
  return ["", ".tsx", ".ts", "/index.tsx", "/index.ts"].map((ext) => target + ext).find((path) => known.has(path)) ?? null;
}

/** The JSX it renders from a screen still in `legacy`: `renders ArchitectureModules from …`. */
function legacyRenders(file, facts, legacy, known) {
  if (PAGE_HOSTS.includes(file)) return [];
  return facts.imports.flatMap((entry) => {
    const target = resolveScreen(file, entry.specifier, known);
    if (!target || !legacy.includes(target) || entry.kind !== "import") return [];
    const locals = [entry.defaultName, entry.namespaceName, ...entry.named.map((name) => name.local)].filter(Boolean);
    const rendered = locals.filter((name) => facts.tags.has(name));
    return rendered.length > 0 ? [`renders ${rendered.join(", ")} from ${target}, still in LEGACY_SCREENS`] : [];
  });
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

function readScreens() {
  return Object.fromEntries(listScreenFiles().map((file) => [file, readFileSync(join(ROOT, file), "utf8")]));
}

/** The layering failures of the screens (path → source; default: the desktop tree) against a LEGACY_SCREENS list. */
export async function layeringFailures(sources = readScreens(), legacy = LEGACY_SCREENS) {
  const facts = await parseSources(sources);
  const known = new Set(Object.keys(sources));
  const failures = [];
  for (const file of [...known].sort()) {
    const broken = [...fileViolations(facts.get(file)), ...legacyRenders(file, facts.get(file), legacy, known)];
    const listed = legacy.includes(file);
    if (broken.length > 0 && !listed) failures.push(`${file}: ${broken.join("; ")} (compose app/ui instead)`);
    if (broken.length === 0 && listed) failures.push(`${file}: on the kit now; remove it from LEGACY_SCREENS`);
  }
  for (const file of legacy) {
    if (!known.has(file)) failures.push(`${file}: listed in LEGACY_SCREENS but missing`);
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
    ...(await layeringFailures()),
  ];
  if (failures.length > 0) {
    console.error(failures.join("\n"));
    process.exit(1);
  }
  console.log(`ui check passed (${LEGACY_SCREENS.length} legacy screens left)`);
}
