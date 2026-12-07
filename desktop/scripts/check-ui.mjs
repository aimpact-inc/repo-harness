// Checks the app's one UI standard, the shadcn/ui kit in app/ui (app/ui/README.md):
// - the Lucide icons in assets/icons stay byte-equal to the pinned lucide-static devDependency;
// - screens (app/shell, app/features, app/desktop, app/components) compose the kit only: no `nsh/base` control
//   (window chrome `TitleBar` excepted), no import of app/legacy-ui, no arbitrary `-[…]` / `[prop:value]` class, no
//   raw hex or rgb() color literal, and no value import that reaches legacy code (see `legacyTaint`).
// The rules read TSX syntax nodes (TypeScript's parser, `typescript/unstable`), so comments, JSX text, regular
// expressions and types are never read as code or classes.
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
];

// The shell files that mount whole pages. Each page leaves LEGACY_SCREENS in its own slice, so a host that imports a
// listed page holds no legacy control of its own; the direct rules still apply to it.
const PAGE_HOSTS = ["app/shell/RepoHarnessApp.tsx", "app/shell/WorkspaceHost.tsx"];

// The kit is a clean boundary: it composes `nsh/base` by design, and no legacy taint passes through it.
const KIT_DIR = "app/ui/";
const LEGACY_UI = /(?:^|\/)legacy-ui(?:\/|$)/;

// One class token: an arbitrary value (`w-[42px]`, `font-['Fira_Code']`, `data-[open]:p-1`) or a standalone arbitrary
// property (`[width:42px]`, `hover:[--gap:8px]`).
const ARBITRARY_CLASS = /[a-z0-9]-\[[^\]]+\]|(?:^|:)\[[a-z-][a-z0-9-]*:[^\]]+\]/;

const HEX_LITERAL = /^#[0-9a-fA-F]{3,8}$/;

/** A complete rgb()/rgba() value: balanced parentheses (`calc()`, `var()`, `from hsl(…)` inside) and a non-empty body. */
function hasRgbColor(text) {
  for (const match of text.matchAll(/\brgba?\(/gi)) {
    let depth = 1;
    let i = match.index + match[0].length;
    while (i < text.length && depth > 0) {
      if (text[i] === "(") depth++;
      if (text[i] === ")") depth--;
      i++;
    }
    if (depth === 0 && text.slice(match.index + match[0].length, i - 1).trim().length > 0) return true;
  }
  return false;
}

// A template's `${}` stands for one value, so `w-[${width}px]` reads as the class `w-[0px]`.
const TEMPLATE_HOLE = "0";

function templateText(node) {
  return [node.head.text, ...node.templateSpans.map((span) => TEMPLATE_HOLE + span.literal.text)].join("");
}

function isClassName(name) {
  return name === "class" || name.endsWith("Class");
}

function staticSpecifier(node) {
  return node?.kind === SyntaxKind.StringLiteral || node?.kind === SyntaxKind.NoSubstitutionTemplateLiteral
    ? node.text
    : null;
}

function propertyName(node) {
  return node.kind === SyntaxKind.Identifier || node.kind === SyntaxKind.StringLiteral ? node.text : null;
}

/** What the rules read from one source file's syntax tree. */
function sourceFacts(sourceFile) {
  const imports = [];
  const strings = [];
  // Every value a name takes in the file (declarations and assignments, in any scope): a class read through a name
  // resolves to all of them, so a same-name binding elsewhere can only add classes, never hide one.
  const bindings = new Map();
  const imported = new Map();
  const classRoots = [];
  const components = new Set();
  const elements = [];
  const bind = (name, node) => bindings.set(name, [...(bindings.get(name) ?? []), node]);
  const visit = (node) => {
    switch (node.kind) {
      case SyntaxKind.ImportDeclaration: {
        const clause = node.importClause;
        const named = clause?.namedBindings?.kind === SyntaxKind.NamedImports ? clause.namedBindings.elements : [];
        const specifier = node.moduleSpecifier.text;
        const entry = {
          specifier,
          kind: "import",
          typeOnly: Boolean(clause?.isTypeOnly) || (clause !== undefined && !clause.name && named.length > 0 && named.every((n) => n.isTypeOnly)),
          defaultName: clause?.name?.text ?? null,
          namespaceName: clause?.namedBindings?.kind === SyntaxKind.NamespaceImport ? clause.namedBindings.name.text : null,
          named: named.map((n) => ({ imported: (n.propertyName ?? n.name).text, local: n.name.text })),
          sideEffect: clause === undefined,
        };
        imports.push(entry);
        if (entry.defaultName) imported.set(entry.defaultName, { specifier, name: "default" });
        for (const n of entry.named) imported.set(n.local, { specifier, name: n.imported });
        return;
      }
      case SyntaxKind.ExportDeclaration:
        if (node.moduleSpecifier) {
          const elements = node.exportClause?.kind === SyntaxKind.NamedExports ? node.exportClause.elements : [];
          imports.push({
            specifier: node.moduleSpecifier.text,
            kind: "export",
            typeOnly: Boolean(node.isTypeOnly) || (elements.length > 0 && elements.every((n) => n.isTypeOnly)),
            named: elements.map((n) => ({ imported: (n.propertyName ?? n.name).text, local: n.name.text })),
          });
        }
        return;
      case SyntaxKind.CallExpression: {
        const callee = node.expression;
        const dynamic = callee.kind === SyntaxKind.ImportKeyword || (callee.kind === SyntaxKind.Identifier && callee.text === "require");
        const specifier = dynamic ? staticSpecifier(node.arguments[0]) : null;
        if (specifier !== null) imports.push({ specifier, kind: "dynamic", typeOnly: false, named: [] });
        break;
      }
      case SyntaxKind.VariableDeclaration:
        if (node.name.kind === SyntaxKind.Identifier && node.initializer) {
          bind(node.name.text, node.initializer);
          const init = node.initializer.kind;
          if (init === SyntaxKind.ArrowFunction || init === SyntaxKind.FunctionExpression) components.add(node.name.text);
        }
        break;
      case SyntaxKind.FunctionDeclaration:
        if (node.name) components.add(node.name.text);
        break;
      case SyntaxKind.BinaryExpression:
        if (node.operatorToken.kind === SyntaxKind.EqualsToken && node.left.kind === SyntaxKind.Identifier) bind(node.left.text, node.right);
        break;
      case SyntaxKind.JsxOpeningElement:
      case SyntaxKind.JsxSelfClosingElement:
        elements.push(node);
        break;
      case SyntaxKind.JsxAttribute:
        if (node.name.kind === SyntaxKind.Identifier && isClassName(node.name.text) && node.initializer) classRoots.push(node.initializer);
        break;
      case SyntaxKind.JsxSpreadAttribute:
        classRoots.push(node.expression);
        break;
      case SyntaxKind.PropertyAssignment: {
        const name = propertyName(node.name);
        if (name !== null && isClassName(name)) classRoots.push(node.initializer);
        break;
      }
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
  // A component of this file may pass any prop to a class (`<Box tone="w-[1px]" />` → `class={props.tone}`), so every
  // attribute of a local component is read as a class.
  for (const element of elements) {
    if (element.tagName.kind !== SyntaxKind.Identifier || !components.has(element.tagName.text)) continue;
    for (const attribute of element.attributes.properties) {
      if (attribute.kind === SyntaxKind.JsxAttribute && attribute.initializer) classRoots.push(attribute.initializer);
    }
  }
  return { imports, strings, bindings, imported, classRoots };
}

/** Class texts of every file: its class roots, following names to all their values here and in imported files. */
function resolveClasses(facts, known) {
  const classes = new Map([...facts.keys()].map((file) => [file, []]));
  for (const [file, own] of facts) {
    const out = classes.get(file);
    const followed = new Set();
    const followName = (at, name) => {
      const key = `${at}\0${name}`;
      if (followed.has(key)) return;
      followed.add(key);
      const here = facts.get(at);
      for (const value of here.bindings.get(name) ?? []) collect(at, value);
      const source = here.imported.get(name);
      const target = source && resolveModule(at, source.specifier, known);
      if (target && facts.has(target)) followName(target, source.name);
      for (const entry of here.imports) {
        if (entry.kind !== "export") continue;
        const match = entry.named.find((n) => n.local === name);
        const from = resolveModule(at, entry.specifier, known);
        if (from && facts.has(from) && (match || entry.named.length === 0)) followName(from, match ? match.imported : name);
      }
    };
    const collect = (at, node) => {
      if (node.kind === SyntaxKind.StringLiteral || node.kind === SyntaxKind.NoSubstitutionTemplateLiteral) {
        out.push(node.text);
        return;
      }
      if (node.kind === SyntaxKind.TemplateExpression) out.push(templateText(node));
      if (node.kind === SyntaxKind.Identifier) {
        followName(at, node.text);
        return;
      }
      node.forEachChild((child) => collect(at, child));
    };
    for (const root of own.classRoots) collect(file, root);
  }
  return classes;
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
  { name: "imports app/legacy-ui", test: ({ imports }) => imports.some((entry) => LEGACY_UI.test(entry.specifier)) },
  {
    name: "writes an arbitrary [...] class",
    test: ({ classes }) => classes.some((text) => text.split(/\s+/).some((token) => ARBITRARY_CLASS.test(token))),
  },
  {
    name: "writes a hex or rgb() color literal",
    test: ({ strings }) => strings.some((text) => HEX_LITERAL.test(text) || hasRgbColor(text)),
  },
];

function fileViolations(facts, classes) {
  return RULES.filter((rule) => rule.test({ ...facts, classes })).map((rule) => rule.name);
}

/** The single-file rules a screen source breaks. */
export async function ruleViolations(src) {
  const file = "app/screen.tsx";
  const facts = await parseSources({ [file]: src });
  return fileViolations(facts.get(file), resolveClasses(facts, new Set([file])).get(file));
}

function resolveModule(from, specifier, known) {
  if (!specifier.startsWith(".")) return null;
  const target = posix.normalize(posix.join(posix.dirname(from), specifier));
  return ["", ".tsx", ".ts", "/index.tsx", "/index.ts"].map((ext) => target + ext).find((path) => known.has(path)) ?? null;
}

/**
 * Legacy taint: a module that value-imports app/legacy-ui or a listed screen (static, `import()` or `require()`), or
 * imports, re-exports or `export *`s from a tainted module, over relative imports. Type-only imports carry no code.
 * The kit stops it. Returns module → the import chain that taints it.
 */
function legacyTaint(facts, legacy, known) {
  const edges = new Map();
  for (const [file, own] of facts) {
    if (file.startsWith(KIT_DIR)) continue;
    edges.set(file, own.imports.filter((entry) => !entry.typeOnly).flatMap((entry) => {
      if (LEGACY_UI.test(entry.specifier)) return [{ legacyUi: true }];
      const target = resolveModule(file, entry.specifier, known);
      return target && !target.startsWith(KIT_DIR) ? [{ target }] : [];
    }));
  }
  const chains = new Map();
  for (const [file, out] of edges) {
    if (out.some((edge) => edge.legacyUi)) chains.set(file, ["app/legacy-ui"]);
    else {
      const listed = out.find((edge) => legacy.includes(edge.target));
      if (listed) chains.set(file, [`${listed.target} (in LEGACY_SCREENS)`]);
    }
  }
  for (let grew = true; grew; ) {
    grew = false;
    for (const [file, out] of edges) {
      if (chains.has(file)) continue;
      const via = out.find((edge) => edge.target && chains.has(edge.target));
      if (via) {
        chains.set(file, [via.target, ...chains.get(via.target)]);
        grew = true;
      }
    }
  }
  return chains;
}

function moduleFiles(dir) {
  return readdirSync(join(ROOT, dir)).flatMap((name) => {
    const path = posix.join(dir, name);
    if (statSync(join(ROOT, path)).isDirectory()) return moduleFiles(path);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$|\.d\.ts$/.test(name) ? [path] : [];
  });
}

function isScreen(file) {
  return SCREEN_DIRS.some((dir) => file.startsWith(`${dir}/`));
}

export function listScreenFiles() {
  return moduleFiles("app").filter(isScreen).sort();
}

// The app's modules the taint can pass through: all but tests, the kit and app/legacy-ui (whose imports are rules).
function readModules() {
  const files = moduleFiles("app").filter((file) => !file.startsWith(KIT_DIR) && !LEGACY_UI.test(file));
  return Object.fromEntries(files.map((file) => [file, readFileSync(join(ROOT, file), "utf8")]));
}

/**
 * The layering failures of the screens among `sources` (path → source; default: the app's modules) against a
 * LEGACY_SCREENS list. A screen off the list fails a direct rule or the legacy taint; a listed screen that passes both
 * must leave the list.
 */
export async function layeringFailures(sources = readModules(), legacy = LEGACY_SCREENS) {
  const known = new Set(Object.keys(sources));
  const facts = await parseSources(sources);
  const classes = resolveClasses(facts, known);
  const taint = legacyTaint(facts, legacy, known);
  const failures = [];
  for (const file of [...known].filter(isScreen).sort()) {
    const broken = fileViolations(facts.get(file), classes.get(file));
    if (taint.has(file) && !PAGE_HOSTS.includes(file)) broken.push(`imports legacy code: ${[file, ...taint.get(file)].join(" → ")}`);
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
