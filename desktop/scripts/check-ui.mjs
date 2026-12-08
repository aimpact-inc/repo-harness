// Checks the app's one UI standard, the shadcn/ui kit in app/ui (app/ui/README.md):
// - the Lucide icons in assets/icons stay byte-equal to the pinned lucide-static devDependency;
// - screens (app/shell, app/features, app/desktop, app/components) compose the kit only: no `nsh/base` control
//   (window chrome `TitleBar` excepted), no import of app/legacy-ui, no raw hex or rgb() color literal, and no value
//   import that reaches app/legacy-ui (see `legacyTaint`);
// - every non-kit .ts/.tsx source file under app/ (excluding app/ui and *.d.ts; screens, app/App.tsx, app/theme,
//   shared modules, fixtures, app/test-entries and *.test.* included) writes no arbitrary `-[…]` / `[prop:value]`
//   class token in any string or template literal.
// The rules read TSX syntax nodes (TypeScript's parser, `typescript/unstable`), so comments, JSX text, regular
// expressions and non-literal types (such as tuple types) are never read as literals; string literal types are scanned
// as string literals. A literal that legitimately contains arbitrary-class-shaped text (for example a display label)
// must carry a standalone `// check-ui-allow-arbitrary: <reason>` comment on the immediately preceding line; it applies
// to a single matching literal on that next line only, never to a block or whole file. `--sync-icons` refreshes the
// icon copies instead of checking them.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { API } from "typescript/unstable/async";
import { SyntaxKind, computeLineStarts, getLeadingCommentRanges, skipTrivia } from "typescript/unstable/ast";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ICONS_DIR = join(ROOT, "assets/icons");
const SCREEN_DIRS = ["app/shell", "app/features", "app/desktop", "app/components"];

// The kit is a clean boundary: it composes `nsh/base` by design, and no legacy taint passes through it.
const KIT_DIR = "app/ui/";
// The earlier `Rh*` components, deleted when the last screen moved to the kit. An import of it fails the check.
const LEGACY_UI = /(?:^|\/)legacy-ui(?:\/|$)/;

// One class token: an arbitrary value (`w-[42px]`, `font-['Fira_Code']`, `data-[open]:p-1`) or a standalone arbitrary
// property (`[width:42px]`, `hover:[--gap:8px]`).
const ARBITRARY_CLASS = /[a-z0-9]-\[[^\]]+\]|(?:^|:)\[[a-z-][a-z0-9-]*:[^\]]+\]/;

// A standalone single-line comment with a non-empty reason allows one matching literal on the next line only.
const ALLOW_ARBITRARY_COMMENT = /^\/\/\s*check-ui-allow-arbitrary:\s*\S/;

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

function hasArbitraryClass(text) {
  return text.split(/\s+/).some((token) => ARBITRARY_CLASS.test(token));
}

function staticSpecifier(node) {
  return node?.kind === SyntaxKind.StringLiteral || node?.kind === SyntaxKind.NoSubstitutionTemplateLiteral
    ? node.text
    : null;
}

/** 1-based line number for a character offset in a source file. */
function lineNumber(lineStarts, pos) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineStarts[mid] <= pos) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

/**
 * What the rules read from one source file's syntax tree: its imports, every string/template literal text (for color
 * rules), and whether any arbitrary-class literal appears without a narrow preceding-line allow comment.
 */
function sourceFacts(sourceFile, text) {
  const imports = [];
  const strings = [];
  const lineStarts = computeLineStarts(text);
  const seenTriviaPos = new Set();
  const allowedNextLines = new Set();
  const arbitraryHitsByLine = new Map();

  const recordAllowComments = (node) => {
    // Inside JSX children, `// ...` is JsxText rather than a JS comment; comments there must live inside `{...}`.
    if (
      node.kind === SyntaxKind.JsxText ||
      node.parent?.kind === SyntaxKind.JsxElement ||
      node.parent?.kind === SyntaxKind.JsxFragment ||
      seenTriviaPos.has(node.pos)
    ) {
      return;
    }
    seenTriviaPos.add(node.pos);
    for (const range of getLeadingCommentRanges(text, node.pos) ?? []) {
      if (range.kind !== SyntaxKind.SingleLineCommentTrivia) continue;
      if (!ALLOW_ARBITRARY_COMMENT.test(text.slice(range.pos, range.end))) continue;
      const line = lineNumber(lineStarts, range.pos);
      if (text.slice(lineStarts[line - 1], range.pos).trim().length > 0) continue;
      allowedNextLines.add(line + 1);
    }
  };

  const recordLiteral = (node, value) => {
    strings.push(value);
    if (!hasArbitraryClass(value)) return;
    const line = lineNumber(lineStarts, skipTrivia(text, node.pos));
    arbitraryHitsByLine.set(line, (arbitraryHitsByLine.get(line) ?? 0) + 1);
  };

  const visit = (node) => {
    recordAllowComments(node);
    switch (node.kind) {
      case SyntaxKind.ImportDeclaration: {
        const clause = node.importClause;
        const named = clause?.namedBindings?.kind === SyntaxKind.NamedImports ? clause.namedBindings.elements : [];
        imports.push({
          specifier: node.moduleSpecifier.text,
          kind: "import",
          typeOnly: Boolean(clause?.isTypeOnly) || (clause !== undefined && !clause.name && named.length > 0 && named.every((n) => n.isTypeOnly)),
          defaultName: clause?.name?.text ?? null,
          namespaceName: clause?.namedBindings?.kind === SyntaxKind.NamespaceImport ? clause.namedBindings.name.text : null,
          named: named.map((n) => ({ imported: (n.propertyName ?? n.name).text, local: n.name.text })),
          sideEffect: clause === undefined,
        });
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
      case SyntaxKind.StringLiteral:
      case SyntaxKind.NoSubstitutionTemplateLiteral:
        recordLiteral(node, node.text);
        break;
      case SyntaxKind.TemplateExpression:
        recordLiteral(node, templateText(node));
        break;
    }
    node.forEachChild(visit);
  };
  visit(sourceFile);

  const unallowedArbitrary = [...arbitraryHitsByLine.entries()].some(
    ([line, count]) => !(count === 1 && allowedNextLines.has(line)),
  );
  return { imports, strings, unallowedArbitrary };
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
      facts.set(file, sourceFacts(sourceFile, sources[file]));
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

const ARBITRARY_RULE = {
  name: "writes an arbitrary [...] class",
  test: ({ unallowedArbitrary }) => unallowedArbitrary,
};

const RULES = [
  { name: "imports a control from nsh/base", test: importsDisallowedNshBase },
  { name: "imports app/legacy-ui", test: ({ imports }) => imports.some((entry) => LEGACY_UI.test(entry.specifier)) },
  ARBITRARY_RULE,
  {
    name: "writes a hex or rgb() color literal",
    test: ({ strings }) => strings.some((text) => HEX_LITERAL.test(text) || hasRgbColor(text)),
  },
];

function fileViolations(facts) {
  return RULES.filter((rule) => rule.test(facts)).map((rule) => rule.name);
}

/** The single-file rules a screen source breaks. */
export async function ruleViolations(src) {
  const file = "app/screen.tsx";
  const facts = await parseSources({ [file]: src });
  return fileViolations(facts.get(file));
}

function resolveModule(from, specifier, known) {
  if (!specifier.startsWith(".")) return null;
  const target = posix.normalize(posix.join(posix.dirname(from), specifier));
  return ["", ".tsx", ".ts", "/index.tsx", "/index.ts"].map((ext) => target + ext).find((path) => known.has(path)) ?? null;
}

/**
 * Legacy taint: a module that value-imports app/legacy-ui (static, `import()` or `require()`), or imports, re-exports
 * or `export *`s from a tainted module, over relative imports. Type-only imports carry no code. The kit stops it.
 * Returns module → the import chain that taints it.
 */
function legacyTaint(facts, known) {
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
    return /\.tsx?$/.test(name) && !/\.d\.ts$/.test(name) ? [path] : [];
  });
}

function isScreen(file) {
  return !/\.test\.tsx?$|\.d\.ts$/.test(file) && SCREEN_DIRS.some((dir) => file.startsWith(`${dir}/`));
}

function isArbitraryScanFile(file) {
  return file.startsWith("app/") && !file.startsWith(KIT_DIR) && !/\.d\.ts$/.test(file);
}

export function listScreenFiles() {
  return moduleFiles("app").filter(isScreen).sort();
}

// The app's non-kit modules: every .ts/.tsx file under app/ except app/ui/ and *.d.ts.
function readModules() {
  const files = moduleFiles("app").filter((file) => !file.startsWith(KIT_DIR));
  return Object.fromEntries(files.map((file) => [file, readFileSync(join(ROOT, file), "utf8")]));
}

/** The layering failures of the app modules among `sources` (path → source; default: the app's modules). */
export async function layeringFailures(sources = readModules()) {
  const known = new Set(Object.keys(sources));
  const facts = await parseSources(sources);
  const taint = legacyTaint(facts, known);
  const failures = [];
  for (const file of [...known].sort()) {
    const own = facts.get(file);
    const broken = [];
    if (isScreen(file)) {
      broken.push(...fileViolations(own));
      if (taint.has(file)) broken.push(`imports legacy code: ${[file, ...taint.get(file)].join(" → ")}`);
    } else if (isArbitraryScanFile(file) && own.unallowedArbitrary) {
      broken.push(ARBITRARY_RULE.name);
    }
    if (broken.length > 0) failures.push(`${file}: ${broken.join("; ")} (compose app/ui instead)`);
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
  console.log("ui check passed");
}
