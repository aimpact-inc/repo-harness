#!/usr/bin/env bun

import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { API, type Checker, type Project, type Snapshot } from 'typescript/unstable/async';
import { ARCHCTX_REQUIRED_VERSION } from '../src/core/architecture/projection';
import { runPackageLocalArchctxJson } from '../src/effects/architecture/archctx-provider';
import { readArchitectureNativeContext } from '../src/effects/architecture/architecture-read';
import * as ast from 'typescript/unstable/ast';
import {
  NodeFlags,
  SyntaxKind,
  isAssignmentOperator,
  isArrayBindingPattern,
  isAwaitExpression,
  isBinaryExpression,
  isCallExpression,
  isClassDeclaration,
  isEnumDeclaration,
  isExportDeclaration,
  isExternalModuleReference,
  isFunctionDeclaration,
  isFunctionExpression,
  isForInStatement,
  isForOfStatement,
  isIdentifier,
  isImportDeclaration,
  isImportEqualsDeclaration,
  isImportTypeNode,
  isInterfaceDeclaration,
  isLiteralTypeNode,
  isMethodDeclaration,
  isNamedImports,
  isNamespaceImport,
  isNewExpression,
  isObjectBindingPattern,
  isObjectLiteralExpression,
  isParenthesizedExpression,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isPrefixUnaryExpression,
  isPostfixUnaryExpression,
  isRegularExpressionLiteral,
  isShorthandPropertyAssignment,
  isStringLiteralLikeNode,
  isStringLiteral,
  isTaggedTemplateExpression,
  isTemplateExpression,
  isTypeAliasDeclaration,
  isTypeQueryNode,
  isVariableDeclaration,
  isVariableDeclarationList,
  isVariableStatement,
  isYieldExpression,
  type BindingName,
  type CallExpression,
  type Identifier,
  type Node,
  type SourceFile,
  type VariableDeclaration,
} from 'typescript/unstable/ast';

const CORE_ROOTS = ['src/core'] as const;

const INTRA_LAYER_ROOTS = ['src/cli', 'src/core', 'src/effects'] as const;

// The core/plugin rule reads every non-test source file in these roots.
const TIER_ROOTS = ['src', 'scripts'] as const;
const HARNESS_TIERS = new Set(['core', 'plugin', 'composition']);
const HARNESS_CONTRACTS = new Set(['Host', 'Event', 'Review', 'Surface', 'Check']);
const ARCHCTX_RESOLVE_TIMEOUT_MS = 30_000;

// Keyed by "<dir> <-> <dir>" in sorted order; each value states why the cycle remains.
// Remove an entry when its cycle is gone; the checker reports a stale entry.
export const INTRA_LAYER_CYCLE_ALLOWANCES: Readonly<Record<string, string>> = {};

// Loads the Pi SDK selected on PATH at runtime.
const RUNTIME_SDK_LOADS: Readonly<Record<string, string>> = {
  'src/effects/pi-capability-child.ts':
    "import(pathToFileURL(join(process.argv[2]!, 'dist/config.js')).href)",
  'src/effects/pi-model-child.ts':
    "import(pathToFileURL(join(root, 'dist/index.js')).href)",
};

const CAPABILITY_SOURCE = 'src/core/capabilities/registry.ts';
const CAPABILITY_SCRIPT = 'scripts/capability-resolver.ts';
const CAPABILITY_PROJECTION = 'assets/templates/helpers/capability-resolver.ts';
const STATE_SNAPSHOT_ADAPTER = 'src/cli/hook/state-snapshot.ts';
const BOSS_WRITE_RUN_SOURCE = 'src/effects/operator/write-run.ts';
const BOSS_ADVISOR_ROUTE_SOURCE = 'src/effects/operator/advisor-seat-route.ts';
const RETIRED_ADAPTER_PATHS = [
  'src/cli/hook/workflow-profile.ts',
  'src/operator-web',
  'packages/operator-web',
] as const;

const CANONICAL_SYMBOL_OWNERS: Readonly<Record<string, string>> = {
  WorkflowProfile: 'src/core/workflow/profile.ts',
  WorkflowOperationKind: 'src/core/workflow/profile.ts',
  WorkflowProfileInput: 'src/core/workflow/profile.ts',
  WorkflowProfileSignals: 'src/core/workflow/profile.ts',
  WorkflowProfileResolution: 'src/core/workflow/profile.ts',
  WorkflowProfileError: 'src/core/workflow/profile.ts',
  WorkflowProfileResult: 'src/core/workflow/profile.ts',
  StrictRiskCategory: 'src/core/workflow/profile.ts',
  resolveWorkflowProfile: 'src/core/workflow/profile.ts',
  CAPABILITY_REGISTRY_VERSION: CAPABILITY_SOURCE,
  ContractFiles: CAPABILITY_SOURCE,
  Capability: CAPABILITY_SOURCE,
  CapabilityRegistry: CAPABILITY_SOURCE,
  CapabilityRegistryDiagnosticCode: CAPABILITY_SOURCE,
  CapabilityRegistryDiagnostic: CAPABILITY_SOURCE,
  CapabilityRegistryResolution: CAPABILITY_SOURCE,
  CapabilityPathMatch: CAPABILITY_SOURCE,
  CapabilityPathMatchResult: CAPABILITY_SOURCE,
  CapabilityPathResolution: CAPABILITY_SOURCE,
  normalizeCapabilityPath: CAPABILITY_SOURCE,
  validateCapabilityRegistryValue: CAPABILITY_SOURCE,
  parseCapabilityRegistry: CAPABILITY_SOURCE,
  matchCapabilityPath: CAPABILITY_SOURCE,
  resolveCapabilityPaths: CAPABILITY_SOURCE,
  CAPABILITY_SOURCE_MODES: CAPABILITY_SOURCE,
  CapabilitySourceMode: CAPABILITY_SOURCE,
  ArchcontextPathOwner: CAPABILITY_SOURCE,
  architectureModulePathFor: CAPABILITY_SOURCE,
  capabilityPathResolutionFromArchcontextOwners: CAPABILITY_SOURCE,
  stripWrappingQuotes: 'src/core/state/artifact-parsers.ts',
  markdownHeader: 'src/core/state/artifact-parsers.ts',
  markdownBullet: 'src/core/state/artifact-parsers.ts',
  markdownSection: 'src/core/state/artifact-parsers.ts',
  markdownSectionHeader: 'src/core/state/artifact-parsers.ts',
  parseAllowedPaths: 'src/core/state/artifact-parsers.ts',
  firstOpenTask: 'src/core/state/artifact-parsers.ts',
  parseIsoOrLocalTimestamp: 'src/core/state/artifact-parsers.ts',
  planStatusFromText: 'src/core/state/artifact-parsers.ts',
  planSlugFromPath: 'src/core/state/artifact-parsers.ts',
  artifactStemFromPlan: 'src/core/state/artifact-parsers.ts',
  evidenceContractComplete: 'src/core/state/artifact-parsers.ts',
  EffectiveStateV2: 'src/core/state/types.ts',
  EffectiveState: 'src/core/state/types.ts',
  EffectiveStateInputs: 'src/core/state/project-effective-state.ts',
  projectEffectiveState: 'src/core/state/project-effective-state.ts',
} as const;

const REQUIRED_CAPABILITY_IMPORTS = new Set([
  'matchCapabilityPath',
  'normalizeCapabilityPath',
  'parseCapabilityRegistry',
]);

const FORBIDDEN_CORE_MODULES = [
  'fs',
  'path',
  'child_process',
  'process',
  'commander',
  '@modelcontextprotocol/sdk',
] as const;

const PROCESS_EXECUTION_CALLS = new Set([
  'Bun.$',
  'Bun.spawn',
  'Bun.spawnSync',
  'Deno.Command',
  '$',
  'exec',
  'execFile',
  'execFileSync',
  'execSync',
  'fork',
  'process.abort',
  'process.chdir',
  'process.exit',
  'process.kill',
  'spawn',
  'spawnSync',
]);

type HostCliName = 'agy' | 'codex' | 'claude' | 'pi' | 'hc' | 'herdr-app';
const HOST_CLI_NAMES = new Set<HostCliName>(['agy', 'codex', 'claude', 'pi', 'hc', 'herdr-app']);
const HOST_CLI_OWNERS: Readonly<Record<HostCliName, string>> = {
  hc: 'src/effects/terminal/herdr-core.ts',
  'herdr-app': 'src/effects/terminal/herdr-core.ts',
  pi: 'src/effects/pi-host-probe.ts',
  agy: 'src/effects/board/seats-catalog.ts',
  codex: 'src/effects/board/seats-catalog.ts',
  claude: 'src/effects/board/seats-catalog.ts',
};
const HOST_CLI_LAUNCHER_OWNERS = new Set<string>([
  'src/effects/terminal/herdr-core.ts',
  'src/effects/terminal/herdr-connect.ts',
  'src/effects/pi-host-probe.ts',
  'src/effects/board/quota.ts',
  'src/effects/board/seats-catalog.ts',
  'src/effects/setup/cli-inventory.ts',
  'src/cli/commands/seats-runtime.ts',
]);
const CHILD_PROCESS_SPECIFIERS = new Set(['child_process', 'node:child_process']);
const CHILD_PROCESS_SPAWN_FUNCS = new Set(['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync']);
const LAUNCH_TARGET_PROPS = new Set(['command', 'path', 'entryPath']);
const MAX_STRING_COMBINATIONS = 64;
const isHostCliSourceFile = (name: string): boolean => /\.(?:[cm]?[jt]s|[jt]sx)$/.test(name) && !/\.d\.[cm]?ts$/.test(name);

const CLI_AUTHORITY_NAME = /^(?:(?:calculate|compute|derive|parse|validate|match|resolve).*WorkflowProfile|(?:parse|validate|match|resolve).*Capability(?:Registry|Path|Paths)|(?:extract|parse).*(?:AllowedPaths|ArtifactAuthority|WorkflowArtifact)|(?:get|parse|resolve).*PlanStatus|artifactStemFromPlan(?:Path)?|evidenceContractComplete|markdown(?:Header|Bullet|Section|SectionHeader)|firstOpenTask|parseIsoOrLocalTimestamp)$/i;
const SNAPSHOT_AUTHORITY_NAME = /(?:markdown|allowedpaths|parseiso|firstopentask|state(?:lock|cache|version)|git(?:common|dir|head|rev|status)|readfilesync|writefilesync|renameSync|spawnSync|execSync)/i;
const SNAPSHOT_FORBIDDEN_IMPORT = /(?:artifact-parsers|workflow\/profile|capabilities\/registry|state-lock|git-state-version-store|collect-state-inputs)/;

export interface StateBoundaryViolation {
  readonly code: string;
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly message: string;
}

export interface StateBoundaryCheckResult {
  readonly ok: boolean;
  readonly filesChecked: number;
  readonly violations: readonly StateBoundaryViolation[];
}

interface ParsedSources {
  readonly sources: ReadonlyMap<string, SourceFile>;
  readonly references: ReadonlyMap<SourceFile, ModuleReferences>;
  readonly violations: readonly StateBoundaryViolation[];
}

function normalizePath(value: string): string {
  return value.replaceAll('\\', '/').replace(/^\.\//, '');
}

function relPath(repoRoot: string, absolutePath: string): string {
  return normalizePath(relative(repoRoot, absolutePath));
}

function violation(
  code: string,
  file: string,
  message: string,
  line = 1,
  column = 1,
): StateBoundaryViolation {
  return { code, file, line, column, message };
}

function nodeViolation(
  repoRoot: string,
  source: SourceFile,
  node: Node,
  code: string,
  message: string,
): StateBoundaryViolation {
  const position = source.getLineAndCharacterOfPosition(node.getStart(source));
  return violation(
    code,
    relPath(repoRoot, source.fileName),
    message,
    position.line + 1,
    position.character + 1,
  );
}

function collectSourceFiles(
  repoRoot: string,
  relativeRoot: string,
  matches: (name: string) => boolean,
  violations: StateBoundaryViolation[],
): string[] {
  const absoluteRoot = resolve(repoRoot, relativeRoot);
  if (!existsSync(absoluteRoot)) {
    violations.push(violation(
      'REQUIRED_PATH_MISSING',
      relativeRoot,
      `required architecture path is missing: ${relativeRoot}`,
    ));
    return [];
  }
  if (!lstatSync(absoluteRoot).isDirectory()) {
    violations.push(violation(
      'REQUIRED_PATH_INVALID',
      relativeRoot,
      `required architecture path is not a directory: ${relativeRoot}`,
    ));
    return [];
  }

  const files: string[] = [];
  const stack = [absoluteRoot];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const absoluteEntry = resolve(current, entry.name);
      if (entry.isSymbolicLink()) {
        violations.push(violation(
          'SOURCE_SYMLINK_FORBIDDEN',
          relPath(repoRoot, absoluteEntry),
          'source-boundary checks do not follow symbolic links',
        ));
      } else if (entry.isDirectory()) {
        stack.push(absoluteEntry);
      } else if (entry.isFile() && matches(entry.name)) {
        files.push(absoluteEntry);
      }
    }
  }
  return files.sort((left, right) => relPath(repoRoot, left).localeCompare(relPath(repoRoot, right)));
}

function collectTypeScriptFiles(
  repoRoot: string,
  relativeRoot: string,
  violations: StateBoundaryViolation[],
): string[] {
  return collectSourceFiles(repoRoot, relativeRoot, (name) => /\.tsx?$/.test(name), violations);
}

function visit(node: Node, callback: (node: Node) => void): void {
  callback(node);
  node.forEachChild((child) => {
    visit(child, callback);
    return undefined;
  });
}

function importSpecifier(node: Node): string | null {
  if (isImportDeclaration(node) || isExportDeclaration(node)) {
    return node.moduleSpecifier && isStringLiteralLikeNode(node.moduleSpecifier)
      ? node.moduleSpecifier.text
      : null;
  }
  if (isImportEqualsDeclaration(node) && isExternalModuleReference(node.moduleReference)) {
    const expression = node.moduleReference.expression;
    return expression && isStringLiteralLikeNode(expression) ? expression.text : null;
  }
  return null;
}

interface ModuleReference {
  readonly node: Node;
  readonly specifier: string;
}

interface ModuleReferences {
  readonly resolved: readonly ModuleReference[];
  readonly unresolvedLoads: readonly Node[];
}

function isAssignedIdentifier(identifier: Identifier): boolean {
  let target: Node = identifier;
  while (target.parent) {
    const parent = target.parent;
    if (isPropertyAssignment(parent)) {
      if (parent.initializer !== target) return false;
      target = parent;
      continue;
    }
    if (isBinaryExpression(parent)) {
      return parent.left === target && isAssignmentOperator(parent.operatorToken.kind);
    }
    if (isPrefixUnaryExpression(parent) || isPostfixUnaryExpression(parent)) {
      return parent.operator === SyntaxKind.PlusPlusToken || parent.operator === SyntaxKind.MinusMinusToken;
    }
    if (isForInStatement(parent) || isForOfStatement(parent)) return parent.initializer === target;
    switch (parent.kind) {
      case SyntaxKind.ParenthesizedExpression:
      case SyntaxKind.ArrayLiteralExpression:
      case SyntaxKind.ObjectLiteralExpression:
      case SyntaxKind.SpreadElement:
      case SyntaxKind.SpreadAssignment:
      case SyntaxKind.ShorthandPropertyAssignment:
      case SyntaxKind.NonNullExpression:
        target = parent;
        continue;
      default:
        return false;
    }
  }
  return false;
}

async function constImportSpecifiers(
  source: SourceFile,
  loads: readonly Node[],
  checker: Checker,
): Promise<ReadonlyMap<Node, string>> {
  const imports = loads.filter((node): node is CallExpression => isCallExpression(node)
    && node.expression.kind === SyntaxKind.ImportKeyword
    && node.arguments.length === 1
    && isIdentifier(node.arguments[0]!));
  if (imports.length === 0) return new Map();
  const candidates: { name: Identifier; specifier: string }[] = [];
  for (const statement of source.statements) {
    if (!isVariableStatement(statement) || (statement.declarationList.flags & NodeFlags.Const) === 0) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (isIdentifier(declaration.name) && declaration.initializer && isStringLiteral(declaration.initializer)) {
        candidates.push({ name: declaration.name, specifier: declaration.initializer.text });
      }
    }
  }
  if (candidates.length === 0) return new Map();

  const names = new Set(candidates.map(declaration => declaration.name.text));
  const writes: Identifier[] = [];
  visit(source, node => {
    if (isIdentifier(node) && names.has(node.text) && isAssignedIdentifier(node)) writes.push(node);
  });
  const nodes = [
    ...candidates.map(declaration => declaration.name),
    ...imports.map(node => node.arguments[0]!),
    ...writes,
  ];
  // The compiler binding distinguishes a file const from shadowing parameters and locals.
  const symbols = await checker.getSymbolAtLocation(nodes);
  await Promise.all(writes.map(async (node, index) => {
    if (isShorthandPropertyAssignment(node.parent)) {
      symbols[candidates.length + imports.length + index] = await checker.getShorthandAssignmentValueSymbol(node.parent);
    }
  }));
  const values = new Map<number, string>();
  candidates.forEach((declaration, index) => {
    const symbol = symbols[index];
    if (symbol?.declarations.length === 1) {
      values.set(symbol.id, declaration.specifier);
    }
  });
  for (const symbol of symbols.slice(candidates.length + imports.length)) {
    if (symbol) values.delete(symbol.id);
  }
  const specifiers = new Map<Node, string>();
  imports.forEach((node, index) => {
    const symbol = symbols[candidates.length + index];
    const specifier = symbol ? values.get(symbol.id) : undefined;
    if (specifier !== undefined) specifiers.set(node, specifier);
  });
  return specifiers;
}

async function moduleReferences(source: SourceFile, checker: Checker): Promise<ModuleReferences> {
  const resolved: ModuleReference[] = [];
  const unresolvedLoads: Node[] = [];
  visit(source, (node) => {
    const staticSpecifier = importSpecifier(node);
    if (staticSpecifier !== null) {
      resolved.push({ node, specifier: staticSpecifier });
      return;
    }
    if (isImportTypeNode(node)) {
      if (isLiteralTypeNode(node.argument) && isStringLiteralLikeNode(node.argument.literal)) {
        resolved.push({ node, specifier: node.argument.literal.text });
      }
      return;
    }
    if (!isCallExpression(node)) return;
    const dynamicImport = node.expression.kind === SyntaxKind.ImportKeyword;
    const requireCall = isIdentifier(node.expression) && node.expression.text === 'require';
    if (!dynamicImport && !requireCall) return;
    const argument = node.arguments[0];
    if (argument && isStringLiteralLikeNode(argument)) {
      resolved.push({ node, specifier: argument.text });
    } else {
      unresolvedLoads.push(node);
    }
  });
  const specifiers = await constImportSpecifiers(source, unresolvedLoads, checker);
  for (const [node, specifier] of specifiers) resolved.push({ node, specifier });
  return { resolved, unresolvedLoads: unresolvedLoads.filter(node => !specifiers.has(node)) };
}

function callName(node: Node): string | null {
  if (isIdentifier(node)) return node.text;
  if (!isPropertyAccessExpression(node)) return null;
  const receiver = callName(node.expression);
  return receiver ? `${receiver}.${node.name.text}` : node.name.text;
}

function forbiddenCoreModule(specifier: string): string | null {
  const normalized = specifier.startsWith('node:') ? specifier.slice('node:'.length) : specifier;
  return FORBIDDEN_CORE_MODULES.find(
    (candidate) => normalized === candidate || normalized.startsWith(`${candidate}/`),
  ) ?? null;
}

function reverseLayerImport(repoRoot: string, source: SourceFile, specifier: string): string | null {
  let target = normalizePath(specifier);
  if (specifier.startsWith('.')) {
    target = relPath(repoRoot, resolve(dirname(source.fileName), specifier));
  }
  for (const forbidden of ['src/cli', 'src/effects']) {
    if (target === forbidden || target.startsWith(`${forbidden}/`)) return forbidden;
  }
  return null;
}

interface HostCliCtx { readonly repoRoot: string; readonly sources: ReadonlyMap<string, SourceFile>; readonly source: SourceFile; }
function unwrapExpression(node: Node, unwrapAwait = false): Node {
  let c = node;
  while (isParenthesizedExpression(c) || ast.isAsExpression(c) || ast.isNonNullExpression(c) || ast.isSatisfiesExpression(c) || (unwrapAwait && isAwaitExpression(c))) c = c.expression;
  return c;
}
const unwrapValueExpression = (node: Node): Node => unwrapExpression(node, true);
const hasModifier = (node: { readonly modifiers?: readonly Node[] }, kind: SyntaxKind): boolean => node.modifiers?.some((m) => m.kind === kind) === true;
const isFunctionLikeNode = (n: Node): boolean => isFunctionDeclaration(n) || isFunctionExpression(n) || ast.isArrowFunction(n) || isMethodDeclaration(n) || ast.isGetAccessorDeclaration(n) || ast.isSetAccessorDeclaration(n) || ast.isConstructorDeclaration(n);
const isStatementContainerNode = (n: Node): n is Node & { readonly statements: readonly Node[] } => ast.isBlock(n) || ast.isCaseClause(n) || ast.isDefaultClause(n) || ast.isModuleBlock(n) || ast.isSourceFile(n);
const isLoopStatementNode = (n: Node): boolean => ast.isForStatement(n) || isForInStatement(n) || isForOfStatement(n) || ast.isWhileStatement(n) || ast.isDoStatement(n);
const isVarDeclList = (n: Node | undefined): boolean => n !== undefined && isVariableDeclarationList(n) && (n.flags & (NodeFlags.Let | NodeFlags.Const)) === 0;
function withVisited<T>(visited: Set<Node>, node: Node, fn: () => T): T { visited.add(node); try { return fn(); } finally { visited.delete(node); } }
function dedupeBy<T>(items: readonly T[], keyOf: (item: T) => string): T[] {
  const seen = new Set<string>();
  return items.filter((item) => { const k = keyOf(item); if (seen.has(k)) return false; seen.add(k); return true; });
}
function branchSubexpressions(expr: Node): readonly Node[] | null {
  if (ast.isConditionalExpression(expr)) return [expr.whenTrue, expr.whenFalse];
  if (!isBinaryExpression(expr)) return null;
  const op = expr.operatorToken.kind;
  return op === SyntaxKind.AmpersandAmpersandToken ? [expr.right] : (op === SyntaxKind.QuestionQuestionToken || op === SyntaxKind.BarBarToken) ? [expr.left, expr.right] : null;
}

type ShellDialect = 'posix' | 'cmd' | 'both';
const POSIX_KW = new Set(['if', 'then', 'elif', 'else', 'do', 'while', 'until', '!', '{']);
const POSIX_SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ash', 'ksh', 'mksh', 'csh', 'tcsh', 'fish']);
const TYPE_WRAPPERS = new Set(['NonNullable', 'Readonly', 'Required', 'Partial', 'Awaited']);
const exeStem = (raw: string): string => (raw.trim().split(/[\\/]/).at(-1) ?? '').replace(/\.(?:exe|cmd|bat|com)$/i, '').toLowerCase();
const shellDialectFromPath = (raw: string): ShellDialect => { const s = exeStem(raw); return POSIX_SHELLS.has(s) ? 'posix' : s === 'cmd' ? 'cmd' : 'both'; };
function hostCliFromExecutableText(raw: string, stripQuotes: 'both' | 'none' = 'both'): HostCliName | null {
  const trimmed = stripQuotes === 'both' ? raw.trim().replace(/^["']|["']$/g, '') : raw.trim();
  const stem = trimmed === '' ? '' : exeStem(trimmed);
  return HOST_CLI_NAMES.has(stem as HostCliName) ? (stem as HostCliName) : null;
}
const isPosixBoundary = (ch: string): boolean => ch === ' ' || ch === '\t' || ch === '<' || ch === '>' || ch === '(' || ch === ')';

function splitUnquotedPosixCommands(raw: string): { readonly commands: string[]; readonly substitutions: string[] } {
  const commands: string[] = [], substitutions: string[] = [];
  let cur = '', quote: '"' | "'" | null = null, inWord = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote === "'") { if (ch === "'") quote = null; cur += ch; continue; }
    if (ch === '$' && raw[i + 1] === '(' && raw[i + 2] !== '(') {
      let depth = 1, j = i + 2, sq: '"' | "'" | null = null, iw = false;
      for (; j < raw.length && depth > 0; j += 1) {
        const c = raw[j]!;
        if (sq === "'") { if (c === "'") sq = null; continue; }
        if (c === '\\' && j + 1 < raw.length) { j += 1; iw = true; continue; }
        if (sq === '"') { if (c === '"') sq = null; continue; }
        if (c === '"' || c === "'") { sq = c; iw = true; continue; }
        if (c === '#' && !iw) { while (j + 1 < raw.length && raw[j + 1] !== '\n') j += 1; continue; }
        if (c === '(' || c === ')') { depth += c === '(' ? 1 : -1; iw = false; }
        else iw = !(isPosixBoundary(c) || c === ';' || c === '&' || c === '|' || c === '\n');
      }
      if (depth === 0) { substitutions.push(raw.slice(i + 2, j - 1)); cur += raw.slice(i, j); inWord = true; i = j - 1; continue; }
    }
    if (ch === '`') {
      let sub = '', j = i + 1;
      for (; j < raw.length && raw[j] !== '`'; j += 1) {
        if (raw[j] === '\\' && j + 1 < raw.length && (raw[j + 1] === '`' || raw[j + 1] === '\\' || raw[j + 1] === '$' || (quote === '"' && raw[j + 1] === '"'))) sub += raw[++j]!;
        else sub += raw[j]!;
      }
      if (j < raw.length) { substitutions.push(sub); cur += raw.slice(i, j + 1); inWord = true; i = j; continue; }
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < raw.length) { cur += ch + raw[++i]!; continue; }
      if (ch === '"') quote = null;
      cur += ch; continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; inWord = true; cur += ch; continue; }
    if (ch === '\\' && i + 1 < raw.length) { if (raw[i + 1] === '\n') { i += 1; continue; } inWord = true; cur += ch + raw[++i]!; continue; }
    if (ch === '#' && !inWord) { while (i + 1 < raw.length && raw[i + 1] !== '\n') i += 1; continue; }
    if ((ch === '&' && (raw[i - 1] === '>' || raw[i - 1] === '<' || raw[i + 1] === '>')) || (ch === '|' && raw[i - 1] === '>')) {
      inWord = false; cur += ch; continue;
    }
    if (ch === ';' || ch === '&' || ch === '|' || ch === '\n') {
      if (cur.replace(/^[ \t]+|[ \t]+$/g, '') !== '') commands.push(cur);
      cur = ''; inWord = false; continue;
    }
    inWord = !isPosixBoundary(ch); cur += ch;
  }
  if (cur.replace(/^[ \t]+|[ \t]+$/g, '') !== '') commands.push(cur);
  return { commands, substitutions };
}

function readPosixWord(str: string, start: number): { readonly raw: string; readonly value: string; readonly quoted: boolean; readonly next: number } {
  let value = '', quote: '"' | "'" | null = null, quoted = false, i = start;
  for (; i < str.length; i += 1) {
    const ch = str[i]!;
    if (quote !== null) {
      if (ch === '\\' && quote === '"' && i + 1 < str.length && '"`$\\'.includes(str[i + 1]!)) { value += str[++i]!; continue; }
      if (ch === '\\' && quote === '"' && str[i + 1] === '\n') { i += 1; continue; }
      if (ch === quote) { quote = null; continue; }
      value += ch; continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; quoted = true; continue; }
    if (ch === '\\' && i + 1 < str.length) { if (str[i + 1] === '\n') { i += 1; continue; } quoted = true; value += str[++i]!; continue; }
    if (isPosixBoundary(ch) || ch === ';' || ch === '&' || ch === '|' || ch === '\n') break;
    value += ch;
  }
  return { raw: str.slice(start, i), value, quoted, next: i };
}

function hostCliFromPosixCommand(raw: string, depth = 0): HostCliName | null {
  if (depth > 4) return null;
  const { commands, substitutions } = splitUnquotedPosixCommands(raw);
  for (const sub of substitutions) { const cli = hostCliFromPosixCommand(sub, depth + 1); if (cli) return cli; }
  for (const seg of commands) {
    let pos = 0;
    const skip = (re: RegExp) => { const m = re.exec(seg.slice(pos)); if (m) pos += m[0].length; };
    while (pos < seg.length) {
      skip(/^[ \t(]+/);
      const redir = /^(?:[0-9]*(?:<<-|<<<|<<|>>|<&|>&|<>|>\||<|>)|&>>|&>)/.exec(seg.slice(pos));
      if (redir) { pos += redir[0].length; skip(/^[ \t]*/); pos = readPosixWord(seg, pos).next; continue; }
      const w = readPosixWord(seg, pos);
      if (w.next === pos) break;
      pos = w.next;
      if (!w.quoted && (POSIX_KW.has(w.value) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w.raw))) continue;
      if (!w.quoted && (w.value === 'exec' || w.value === 'command' || w.value === 'env' || w.value === 'nohup' || w.value === 'time')) {
        let queryOnly = false;
        while (pos < seg.length) {
          skip(/^[ \t]+/);
          const saved = pos, opt = readPosixWord(seg, pos);
          if (opt.next === pos || opt.quoted || !opt.value.startsWith('-') || opt.value === '-') { pos = saved; break; }
          pos = opt.next;
          if (opt.value === '--') break;
          if (w.value === 'command' && /[vV]/.test(opt.value)) { queryOnly = true; break; }
          if ((w.value === 'exec' && opt.value === '-a') || (w.value === 'env' && (opt.value === '-u' || opt.value === '-C'))) { skip(/^[ \t]+/); pos = readPosixWord(seg, pos).next; }
        }
        if (queryOnly) break;
        continue;
      }
      const cli = hostCliFromExecutableText(w.value, 'none');
      if (cli) return cli;
      break;
    }
  }
  return null;
}

function splitUnquotedCmdCommands(raw: string): string[] {
  const commands: string[] = [];
  let cur = '', inQuote = false;
  const flush = () => { if (cur.replace(/^[ \t\r]+|[ \t\r]+$/g, '') !== '') commands.push(cur); cur = ''; };
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch === '"') { inQuote = !inQuote; cur += ch; continue; }
    if (inQuote) { cur += ch; continue; }
    if (ch === '^' && i + 1 < raw.length) { cur += ch + raw[++i]!; continue; }
    if (/^[ \t\r(@]*$/.test(cur) && /^rem(?=[ \t\r\n]|$)/i.test(raw.slice(i))) { while (i + 1 < raw.length && raw[i + 1] !== '\n') i += 1; continue; }
    if (ch === '&' && (raw[i - 1] === '>' || raw[i - 1] === '<')) { cur += ch; continue; }
    if (ch === '&' || ch === '|' || ch === '\n' || (ch === ')' && /^[ \t\r]+else(?=[ \t\r(\n]|$)/i.test(raw.slice(i + 1)))) { flush(); continue; }
    cur += ch;
  }
  flush();
  return commands;
}

function readCmdWord(str: string, start: number): { readonly value: string; readonly quoted: boolean; readonly next: number } {
  let value = '', inQuote = false, quoted = false, i = start;
  for (; i < str.length; i += 1) {
    const ch = str[i]!;
    if (ch === '"') { inQuote = !inQuote; quoted = true; continue; }
    if (inQuote) { value += ch; continue; }
    if (ch === '^' && i + 1 < str.length) { value += str[++i]!; continue; }
    if (/[ \t\r\n&|<>()=,;]/.test(ch)) break;
    value += ch;
  }
  return { value, quoted, next: i };
}

function hostCliFromCmdCommand(raw: string): HostCliName | null {
  for (const seg of splitUnquotedCmdCommands(raw)) {
    let pos = 0;
    const skip = (re: RegExp) => { const m = re.exec(seg.slice(pos)); if (m) pos += m[0].length; };
    while (pos < seg.length) {
      skip(/^[ \t\r(@]+/);
      const redir = /^[0-9]*(?:>>|<&|>&|<|>)/.exec(seg.slice(pos));
      if (redir) { pos += redir[0].length; skip(/^[ \t]*/); pos = readCmdWord(seg, pos).next; continue; }
      const w = readCmdWord(seg, pos);
      if (w.next === pos) break;
      pos = w.next;
      const lower = w.value.toLowerCase();
      if (!w.quoted && (lower === 'call' || lower === 'else')) continue;
      if (!w.quoted && lower === 'if') {
        skip(/^[ \t]+/); skip(/^\/i(?=[ \t]|$)[ \t]*/i); skip(/^not(?=[ \t]|$)[ \t]*/i);
        const cond = readCmdWord(seg, pos); pos = cond.next;
        if (/^(?:exist|defined|errorlevel|cmdextversion)$/i.test(cond.value)) { skip(/^[ \t]+/); pos = readCmdWord(seg, pos).next; }
        else if (!cond.value.includes('==')) {
          skip(/^[ \t]+/);
          const cmp = /^(?:==|(?:equ|neq|lss|leq|gtr|geq)(?=[ \t]|$))/i.exec(seg.slice(pos));
          if (cmp) { pos += cmp[0].length; skip(/^[ \t]+/); pos = readCmdWord(seg, pos).next; }
        }
        continue;
      }
      const cli = hostCliFromExecutableText(w.value, 'none');
      if (cli) return cli;
      break;
    }
  }
  return null;
}

const hostCliFromShellCommand = (raw: string, dialect: ShellDialect = 'both'): HostCliName | null =>
  dialect === 'posix' ? hostCliFromPosixCommand(raw) : dialect === 'cmd' ? hostCliFromCmdCommand(raw) : hostCliFromPosixCommand(raw) ?? hostCliFromCmdCommand(raw);

type BindingStep =
  | { readonly kind: 'prop'; readonly keys: readonly string[]; readonly defaultInit?: Node }
  | { readonly kind: 'index'; readonly index: number; readonly defaultInit?: Node };
type LexicalBinding =
  | { readonly kind: 'var'; readonly decl: VariableDeclaration; readonly steps: readonly BindingStep[]; readonly isAmbient: boolean; readonly forOfExpr?: Node }
  | { readonly kind: 'param'; readonly decl: ast.ParameterDeclaration; readonly steps: readonly BindingStep[] }
  | { readonly kind: 'func'; readonly decl: Node; readonly isAmbient: boolean }
  | { readonly kind: 'import_named'; readonly decl: Node; readonly specifier: string; readonly importedName: string }
  | { readonly kind: 'import_default' | 'import_namespace'; readonly decl: Node; readonly specifier: string }
  | { readonly kind: 'other'; readonly decl: Node };

function matchBindingPattern(pattern: BindingName, name: string, scopeNode: Node, ctx: HostCliCtx, visited: Set<Node>): readonly BindingStep[] | null {
  if (isIdentifier(pattern)) return pattern.text === name ? [] : null;
  if (isObjectBindingPattern(pattern)) {
    for (const el of pattern.elements) {
      if (el.dotDotDotToken || !el.name) continue;
      const inner = matchBindingPattern(el.name, name, scopeNode, ctx, visited);
      if (inner !== null) {
        const keys = el.propertyName ? propertyKeyNames(el.propertyName, scopeNode, ctx, visited) : (isIdentifier(el.name) ? [el.name.text] : []);
        return [{ kind: 'prop', keys, ...(el.initializer ? { defaultInit: el.initializer } : {}) }, ...inner];
      }
    }
  } else if (isArrayBindingPattern(pattern)) {
    for (let i = 0; i < pattern.elements.length; i += 1) {
      const el = pattern.elements[i]!;
      if (ast.isOmittedExpression(el) || el.dotDotDotToken || !el.name) continue;
      const inner = matchBindingPattern(el.name, name, scopeNode, ctx, visited);
      if (inner !== null) return [{ kind: 'index', index: i, ...(el.initializer ? { defaultInit: el.initializer } : {}) }, ...inner];
    }
  }
  return null;
}

function findHoistedVarBinding(root: Node, name: string, ctx: HostCliCtx, visited: Set<Node>): Extract<LexicalBinding, { kind: 'var' }> | null {
  let found: Extract<LexicalBinding, { kind: 'var' }> | null = null;
  const walk = (n: Node): void => {
    if (found !== null || (n !== root && (isFunctionLikeNode(n) || ast.isModuleBlock(n)))) return;
    if (isVariableDeclaration(n) && isVarDeclList(n.parent)) {
      const steps = matchBindingPattern(n.name, name, n, ctx, visited);
      if (steps !== null) {
        const st = n.parent.parent;
        found = { kind: 'var', decl: n, steps, isAmbient: Boolean(st && isVariableStatement(st) && hasModifier(st, SyntaxKind.DeclareKeyword)), ...(st && isForOfStatement(st) ? { forOfExpr: st.expression } : {}) };
        return;
      }
    }
    n.forEachChild((c) => { walk(c); return undefined; });
  };
  walk(root);
  return found;
}

function findLexicalBinding(scopeNode: Node, name: string, ctx: HostCliCtx, visited = new Set<Node>()): LexicalBinding | null {
  for (let cur: Node | undefined = scopeNode; cur; cur = cur.parent) {
    if (isFunctionLikeNode(cur)) {
      for (const param of (cur as ast.FunctionLikeDeclaration).parameters) {
        const steps = matchBindingPattern(param.name, name, param, ctx, visited);
        if (steps !== null) return { kind: 'param', decl: param, steps };
      }
      if (isFunctionExpression(cur) && cur.name?.text === name) return { kind: 'func', decl: cur, isAmbient: false };
    }
    if (ast.isCatchClause(cur) && cur.variableDeclaration) {
      const steps = matchBindingPattern(cur.variableDeclaration.name, name, cur.variableDeclaration, ctx, visited);
      if (steps !== null) return { kind: 'var', decl: cur.variableDeclaration, steps, isAmbient: false };
    }
    if ((ast.isForStatement(cur) || isForInStatement(cur) || isForOfStatement(cur)) && cur.initializer && isVariableDeclarationList(cur.initializer) && !isVarDeclList(cur.initializer)) {
      const forOfExpr = isForOfStatement(cur) ? cur.expression : undefined;
      for (const decl of cur.initializer.declarations) {
        const steps = matchBindingPattern(decl.name, name, decl, ctx, visited);
        if (steps !== null) return { kind: 'var', decl, steps, isAmbient: false, ...(forOfExpr ? { forOfExpr } : {}) };
      }
    }
    if (isStatementContainerNode(cur)) {
      for (const s of cur.statements) {
        if (isVariableStatement(s) && !isVarDeclList(s.declarationList)) {
          const isAmbient = hasModifier(s, SyntaxKind.DeclareKeyword);
          for (const decl of s.declarationList.declarations) {
            const steps = matchBindingPattern(decl.name, name, decl, ctx, visited);
            if (steps !== null) return { kind: 'var', decl, steps, isAmbient };
          }
        } else if (isFunctionDeclaration(s) && s.name?.text === name) return { kind: 'func', decl: s, isAmbient: s.body === undefined || hasModifier(s, SyntaxKind.DeclareKeyword) };
        else if ((isClassDeclaration(s) || isEnumDeclaration(s)) && s.name?.text === name) return { kind: 'other', decl: s };
        else if (isImportDeclaration(s) && isStringLiteralLikeNode(s.moduleSpecifier) && s.importClause) {
          const spec = s.moduleSpecifier.text, clause = s.importClause, nb = clause.namedBindings;
          if (clause.name?.text === name) return { kind: 'import_default', decl: s, specifier: spec };
          if (nb && isNamespaceImport(nb) && nb.name.text === name) return { kind: 'import_namespace', decl: s, specifier: spec };
          if (nb && isNamedImports(nb)) for (const el of nb.elements) if (el.name.text === name) return { kind: 'import_named', decl: el, specifier: spec, importedName: el.propertyName?.text ?? el.name.text };
        } else if (isImportEqualsDeclaration(s) && s.name.text === name && isExternalModuleReference(s.moduleReference) && s.moduleReference.expression && isStringLiteralLikeNode(s.moduleReference.expression)) {
          return { kind: 'import_namespace', decl: s, specifier: s.moduleReference.expression.text };
        }
      }
    }
    if (isFunctionLikeNode(cur) || ast.isSourceFile(cur) || ast.isModuleBlock(cur)) { const h = findHoistedVarBinding(cur, name, ctx, visited); if (h) return h; }
  }
  return null;
}

function bindingOwnerScope(decl: VariableDeclaration | ast.ParameterDeclaration, source: SourceFile): Node {
  const blockScoped = isVariableDeclaration(decl) && isVariableDeclarationList(decl.parent) && (decl.parent.flags & (NodeFlags.Const | NodeFlags.Let)) !== 0;
  for (let cur: Node | undefined = decl.parent; cur; cur = cur.parent) {
    if (blockScoped ? isStatementContainerNode(cur) : (isFunctionLikeNode(cur) || ast.isSourceFile(cur))) return cur;
  }
  return source;
}

type VariableWriteKind = 'assign' | 'plus_assign' | 'logical_assign' | 'for_of' | 'other_compound';
interface VariableWrite {
  readonly pos: number; readonly endPos: number; readonly statement: Node | null; readonly container: Node | null;
  readonly enclosingFunction: Node | null; readonly rhs: Node | null; readonly steps: readonly BindingStep[];
  readonly kind: VariableWriteKind; readonly mustExecuteInContainer: boolean; readonly loops: ReadonlySet<Node>;
}

function collectWritesToDecl(decl: VariableDeclaration | ast.ParameterDeclaration, targetName: string, ownerScope: Node, ctx: HostCliCtx): VariableWrite[] {
  const writes: VariableWrite[] = [];
  const isVarOrParam = ast.isParameterDeclaration(decl) || (isVariableDeclaration(decl) && isVarDeclList(decl.parent));
  const addMeta = (node: Node, exprNode: Node, rhs: Node | null, steps: readonly BindingStep[], kind: VariableWriteKind): void => {
    const loops = new Set<Node>();
    let enclosingFunction: Node | null = null;
    for (let c = node.parent; c && c !== ownerScope; c = c.parent) {
      if (isLoopStatementNode(c)) loops.add(c);
      if (enclosingFunction === null && isFunctionLikeNode(c)) enclosingFunction = c;
    }
    let top = exprNode;
    while (top.parent && isParenthesizedExpression(top.parent)) top = top.parent;
    const statement = ast.isExpressionStatement(top) || isVariableStatement(top) ? top : (top.parent && ast.isExpressionStatement(top.parent) ? top.parent : null);
    const container = statement?.parent && isStatementContainerNode(statement.parent) ? statement.parent : null;
    const endPos = (isForOfStatement(top) || ast.isForStatement(top)) && rhs ? rhs.getEnd() : (statement ?? top).getEnd();
    writes.push({ pos: (statement ?? top).getStart(ctx.source), endPos, statement, container, enclosingFunction, rhs, steps, kind, mustExecuteInContainer: statement !== null && container !== null, loops });
  };
  visit(ownerScope, (node) => {
    if (isVarOrParam && isVariableDeclaration(node) && isVarDeclList(node.parent)) {
      const parentStmt = node.parent.parent;
      const rhs = node.initializer ?? (parentStmt && isForOfStatement(parentStmt) ? parentStmt.expression : null);
      if (rhs && parentStmt) {
        const steps = matchBindingPattern(node.name, targetName, node, ctx, new Set());
        if (steps !== null && findLexicalBinding(node, targetName, ctx)?.decl === decl) addMeta(node, parentStmt, rhs, steps, isForOfStatement(parentStmt) ? 'for_of' : 'assign');
      }
      return;
    }
    if (!isIdentifier(node) || node.text !== targetName || !isAssignedIdentifier(node)) return;
    if (findLexicalBinding(node, targetName, ctx)?.decl !== decl) return;
    const steps: BindingStep[] = [];
    let pendingDefault: Node | undefined, cur: Node = node, rhs: Node | null = null, kind: VariableWriteKind = 'other_compound';
    while (cur.parent) {
      const p = cur.parent;
      if (isParenthesizedExpression(p) || ast.isNonNullExpression(p)) { cur = p; continue; }
      if (isBinaryExpression(p) && p.left === cur) {
        const op = p.operatorToken.kind, gp = p.parent;
        if (op === SyntaxKind.EqualsToken && gp && (ast.isArrayLiteralExpression(gp) || isPropertyAssignment(gp))) { pendingDefault = p.right; cur = p; continue; }
        cur = p;
        if (op === SyntaxKind.EqualsToken) { rhs = p.right; kind = 'assign'; }
        else if (steps.length === 0 && op === SyntaxKind.PlusEqualsToken) { rhs = p.right; kind = 'plus_assign'; }
        else if (steps.length === 0 && (op === SyntaxKind.QuestionQuestionEqualsToken || op === SyntaxKind.BarBarEqualsToken || op === SyntaxKind.AmpersandAmpersandEqualsToken)) { rhs = p.right; kind = 'logical_assign'; }
        break;
      }
      if (isShorthandPropertyAssignment(p) && isIdentifier(p.name)) {
        const def = p.objectAssignmentInitializer ?? pendingDefault;
        steps.unshift({ kind: 'prop', keys: [p.name.text], ...(def ? { defaultInit: def } : {}) });
        pendingDefault = undefined; cur = p; continue;
      }
      if (isPropertyAssignment(p) && p.initializer === cur) {
        steps.unshift({ kind: 'prop', keys: propertyKeyNames(p.name, p, ctx, new Set()), ...(pendingDefault ? { defaultInit: pendingDefault } : {}) });
        pendingDefault = undefined; cur = p; continue;
      }
      if (isObjectLiteralExpression(p)) { cur = p; continue; }
      if (ast.isArrayLiteralExpression(p)) {
        const idx = p.elements.indexOf(cur as never);
        if (idx < 0) break;
        steps.unshift({ kind: 'index', index: idx, ...(pendingDefault ? { defaultInit: pendingDefault } : {}) });
        pendingDefault = undefined; cur = p; continue;
      }
      if (isForOfStatement(p) && p.initializer === cur) { rhs = p.expression; kind = 'for_of'; cur = p; break; }
      cur = p; break;
    }
    addMeta(node, cur, rhs, steps, kind);
  });
  return writes;
}

type ReachingValue = { readonly kind: 'expr'; readonly node: Node; readonly fromDestructuredProps?: readonly string[] } | { readonly kind: 'string'; readonly value: string } | { readonly kind: 'unknown' };
interface StringResolution { readonly values: readonly string[]; readonly complete: boolean; }
interface ScopedArg { readonly node: Node; readonly scope: Node; }
interface ObjectPropLookup { readonly values: readonly ScopedArg[]; readonly resolvedObject: boolean; readonly hasUnknownOverride: boolean; readonly definitelyPresent: boolean; }
const dedupeReachingValues = (values: readonly ReachingValue[]) => dedupeBy(values, (v) =>
  v.kind === 'string' ? `s:${v.value}` : v.kind === 'unknown' ? 'u' : `${v.fromDestructuredProps ? v.fromDestructuredProps.join(',') : 'e'}:${v.node.pos}:${v.node.end}:${v.node.kind}`);

function reachingForIdentifier(expr: Identifier, scopeNode: Node, ctx: HostCliCtx, visited: Set<Node>): { readonly binding: Extract<LexicalBinding, { kind: 'var' | 'param' }>; readonly values: ReachingValue[] } | null {
  const b = findLexicalBinding(scopeNode, expr.text, ctx, visited);
  if (!b || (b.kind !== 'var' && b.kind !== 'param')) return null;
  return { binding: b, values: reachingValues(b.decl, expr.text, scopeNode, ctx, visited, b.steps, b.kind === 'var' ? b.forOfExpr : undefined) };
}

function resolveSingleObjectKey(objNode: Node, key: string, scopeNode: Node, ctx: HostCliCtx, visited: Set<Node>): ObjectPropLookup {
  const expr = unwrapValueExpression(objNode);
  if (isObjectLiteralExpression(expr)) {
    let current: ScopedArg[] = [], hasUnknownOverride = false, definitelyPresent = false;
    for (const prop of expr.properties) {
      if (isPropertyAssignment(prop) || isShorthandPropertyAssignment(prop)) {
        const names = isPropertyAssignment(prop) ? propertyKeyNames(prop.name, scopeNode, ctx, visited) : (isIdentifier(prop.name) ? [prop.name.text] : []);
        if (names.includes(key)) {
          const val: ScopedArg = { node: isPropertyAssignment(prop) ? prop.initializer : prop.name, scope: scopeNode };
          if (names.length === 1) { current = [val]; hasUnknownOverride = false; definitelyPresent = true; } else current.push(val);
        }
      } else if (ast.isSpreadAssignment(prop)) {
        const sub = resolveSingleObjectKey(prop.expression, key, scopeNode, ctx, visited);
        if (sub.resolvedObject) {
          if (sub.definitelyPresent) { current = [...sub.values]; hasUnknownOverride = sub.hasUnknownOverride; definitelyPresent = true; }
          else { current.push(...sub.values); if (sub.hasUnknownOverride) hasUnknownOverride = true; }
        } else hasUnknownOverride = true;
      }
    }
    return { values: current, resolvedObject: true, hasUnknownOverride, definitelyPresent };
  }
  const branches = branchSubexpressions(expr);
  if (branches) {
    const subs = branches.map((b) => resolveSingleObjectKey(b, key, scopeNode, ctx, visited));
    const isAnd = isBinaryExpression(expr) && expr.operatorToken.kind === SyntaxKind.AmpersandAmpersandToken;
    return { values: subs.flatMap((s) => s.values), resolvedObject: subs.every((s) => s.resolvedObject), hasUnknownOverride: subs.some((s) => s.hasUnknownOverride), definitelyPresent: !isAnd && subs.every((s) => s.definitelyPresent) };
  }
  if (isIdentifier(expr)) {
    const hit = reachingForIdentifier(expr, scopeNode, ctx, visited);
    if (!hit || hit.values.length === 0) return { values: [], resolvedObject: false, hasUnknownOverride: true, definitelyPresent: false };
    const values: ScopedArg[] = [];
    let resolvedObject = true, hasUnknownOverride = false, definitelyPresent = true;
    for (const c of hit.values) {
      if (c.kind !== 'expr' || c.fromDestructuredProps || visited.has(c.node)) { resolvedObject = false; hasUnknownOverride = true; definitelyPresent = false; continue; }
      const sub = withVisited(visited, c.node, () => resolveSingleObjectKey(c.node, key, c.node, ctx, visited));
      values.push(...sub.values);
      if (!sub.resolvedObject) resolvedObject = false;
      if (sub.hasUnknownOverride) hasUnknownOverride = true;
      if (!sub.definitelyPresent) definitelyPresent = false;
    }
    return { values, resolvedObject, hasUnknownOverride, definitelyPresent };
  }
  return { values: [], resolvedObject: false, hasUnknownOverride: true, definitelyPresent: false };
}

function resolveObjectPropertyValues(objNode: Node, keys: readonly string[], scopeNode: Node, ctx: HostCliCtx, visited: Set<Node>): ObjectPropLookup {
  const uniqueKeys = [...new Set(keys)];
  if (uniqueKeys.length === 0) return { values: [], resolvedObject: false, hasUnknownOverride: true, definitelyPresent: false };
  if (uniqueKeys.length === 1) return resolveSingleObjectKey(objNode, uniqueKeys[0]!, scopeNode, ctx, visited);
  const subs = uniqueKeys.map((k) => resolveSingleObjectKey(objNode, k, scopeNode, ctx, visited));
  return { values: subs.flatMap((s) => s.values), resolvedObject: subs.every((s) => s.resolvedObject), hasUnknownOverride: subs.some((s) => s.hasUnknownOverride), definitelyPresent: subs.every((s) => s.definitelyPresent) };
}

function expandElements(items: readonly Node[], scopeNode: Node, ctx: HostCliCtx, visited: Set<Node>, allowPartialEmpty: boolean): Array<readonly ScopedArg[]> | null {
  let sets: ScopedArg[][] = [[]];
  for (const el of items) {
    if (ast.isSpreadElement(el)) {
      const sub = resolveArrayElementSets(el.expression, scopeNode, ctx, visited);
      if (!sub || sub.length === 0) return allowPartialEmpty || sets.every((s) => s.length > 0) ? sets : null;
      const next: ScopedArg[][] = [];
      for (const base of sets) for (const add of sub) if (next.length < 16) next.push([...base, ...add]);
      sets = next;
    } else for (const base of sets) base.push({ node: el, scope: scopeNode });
  }
  return sets;
}

function resolveArrayElementSets(node: Node, scopeNode: Node, ctx: HostCliCtx, visited: Set<Node>): Array<readonly ScopedArg[]> | null {
  const expr = unwrapValueExpression(node);
  if (ast.isArrayLiteralExpression(expr)) return expandElements(expr.elements, scopeNode, ctx, visited, false);
  const branches = branchSubexpressions(expr);
  if (branches) { const all = branches.flatMap((b) => resolveArrayElementSets(b, scopeNode, ctx, visited) ?? []); return all.length > 0 ? all.slice(0, 16) : null; }
  if (isIdentifier(expr)) {
    const hit = reachingForIdentifier(expr, scopeNode, ctx, visited);
    if (!hit) return null;
    const all = hit.values.flatMap((c) => c.kind !== 'expr' || c.fromDestructuredProps || visited.has(c.node) ? [] : (withVisited(visited, c.node, () => resolveArrayElementSets(c.node, c.node, ctx, visited)) ?? []));
    return all.length > 0 ? all.slice(0, 16) : null;
  }
  return null;
}

function projectReachingValue(node: Node, steps: readonly BindingStep[], scopeNode: Node, ctx: HostCliCtx, visited: Set<Node>): ReachingValue[] {
  if (steps.length === 0) return [{ kind: 'expr', node }];
  const [first, ...rest] = steps;
  const out: ReachingValue[] = [];
  if (first!.kind === 'prop') {
    const lookup = resolveObjectPropertyValues(node, first!.keys, scopeNode, ctx, visited);
    if (lookup.resolvedObject) {
      for (const v of lookup.values) out.push(...projectReachingValue(v.node, rest, v.scope, ctx, visited));
      if ((!lookup.definitelyPresent || lookup.hasUnknownOverride) && first!.defaultInit) out.push(...projectReachingValue(first!.defaultInit, rest, first!.defaultInit, ctx, visited));
      return out;
    }
    if (rest.length === 0) out.push({ kind: 'expr', node, fromDestructuredProps: first!.keys });
    if (first!.defaultInit) out.push(...projectReachingValue(first!.defaultInit, rest, first!.defaultInit, ctx, visited));
    return out;
  }
  const sets = resolveArrayElementSets(node, scopeNode, ctx, visited);
  if (sets) {
    for (const els of sets) {
      const target = els[first!.index];
      const missing = !target || ast.isOmittedExpression(target.node) || (isIdentifier(target.node) && target.node.text === 'undefined' && findLexicalBinding(target.scope, 'undefined', ctx, visited) === null);
      if (!missing) out.push(...projectReachingValue(target.node, rest, target.scope, ctx, visited));
      else if (first!.defaultInit) out.push(...projectReachingValue(first!.defaultInit, rest, first!.defaultInit, ctx, visited));
    }
  } else if (first!.defaultInit) out.push(...projectReachingValue(first!.defaultInit, rest, first!.defaultInit, ctx, visited));
  return out;
}

function projectForOfValues(iterable: Node, steps: readonly BindingStep[], scopeNode: Node, ctx: HostCliCtx, visited: Set<Node>): ReachingValue[] {
  const sets = resolveArrayElementSets(iterable, scopeNode, ctx, visited);
  return sets ? sets.flatMap((els) => els.flatMap((el) => projectReachingValue(el.node, steps, el.scope, ctx, visited))) : [];
}

function hasUnscopedJump(node: Node, includeContinue: boolean): boolean {
  let found = false;
  const walk = (n: Node): void => {
    if (found || isFunctionLikeNode(n) || isLoopStatementNode(n)) return;
    if (ast.isBreakStatement(n) || (includeContinue && ast.isContinueStatement(n))) { found = true; return; }
    if (ast.isSwitchStatement(n) && !includeContinue) return;
    n.forEachChild((c) => { walk(c); return undefined; });
  };
  walk(node);
  return found;
}

function reachingValues(decl: VariableDeclaration | ast.ParameterDeclaration, targetName: string, useNode: Node, ctx: HostCliCtx, visited: Set<Node>, bindingSteps: readonly BindingStep[] = [], forOfExpr?: Node): ReachingValue[] {
  const initVals = (): ReachingValue[] => forOfExpr
    ? projectForOfValues(forOfExpr, bindingSteps, forOfExpr, ctx, visited)
    : (decl.initializer ? projectReachingValue(decl.initializer, bindingSteps, decl.initializer, ctx, visited) : []);
  if (isVariableDeclaration(decl) && isVariableDeclarationList(decl.parent) && (decl.parent.flags & NodeFlags.Const) !== 0) return dedupeReachingValues(initVals());
  const ownerScope = bindingOwnerScope(decl, ctx.source);
  const writes = collectWritesToDecl(decl, targetName, ownerScope, ctx);
  const isVar = isVariableDeclaration(decl) && isVarDeclList(decl.parent);
  if (writes.length === 0) return dedupeReachingValues(initVals());

  const usePos = useNode.getStart(ctx.source);
  const ancestorContainers: Array<Node & { readonly statements: readonly Node[] }> = [];
  const ancestorContainerSet = new Set<Node>(), ancestorLoops = new Set<Node>(), ancestorFunctions = new Set<Node>();
  let crossedNestedFunction = false;
  for (let c: Node | undefined = useNode; c; c = c.parent) {
    if (!crossedNestedFunction && isStatementContainerNode(c)) { ancestorContainers.unshift(c); ancestorContainerSet.add(c); }
    if (isLoopStatementNode(c)) ancestorLoops.add(c);
    if (c === ownerScope) break;
    if (isFunctionLikeNode(c)) { ancestorFunctions.add(c); crossedNestedFunction = true; }
  }

  const resolveNodeStrings = (n: Node): StringResolution =>
    visited.has(n) ? { values: [], complete: false } : withVisited(visited, n, () => resolvePossibleStrings(n, n, ctx, visited));
  const writeRhsValues = (w: VariableWrite): ReachingValue[] =>
    !w.rhs ? [{ kind: 'unknown' }] : w.kind === 'for_of' ? projectForOfValues(w.rhs, w.steps, w.rhs, ctx, visited) : projectReachingValue(w.rhs, w.steps, w.rhs, ctx, visited);
  const applyPlusAssign = (vals: ReachingValue[], w: VariableWrite, isDefinite: boolean): ReachingValue[] => {
    if (!w.rhs) return [...vals, { kind: 'unknown' }];
    const rhsRes = resolveNodeStrings(w.rhs);
    const baseOf = (v: ReachingValue): StringResolution | null =>
      v.kind === 'string' ? { values: [v.value], complete: true } : v.kind === 'expr' && !v.fromDestructuredProps ? resolveNodeStrings(v.node) : null;
    if (isDefinite && rhsRes.complete && rhsRes.values.length > 0) {
      const next: ReachingValue[] = [];
      let overflowed = false;
      for (const ex of vals) {
        const base = baseOf(ex), folded = base && base.complete ? combineStringLists(base, rhsRes) : null;
        if (folded && folded.complete && next.length + folded.values.length <= MAX_STRING_COMBINATIONS) for (const value of folded.values) next.push({ kind: 'string', value });
        else { if (folded && !folded.complete) overflowed = true; next.push(ex); }
      }
      if (overflowed) next.push({ kind: 'unknown' });
      return dedupeReachingValues(next);
    }
    const out = [...vals];
    if (rhsRes.values.length > 0) for (const ex of vals) { const base = baseOf(ex); if (base) for (const value of combineStringLists(base, rhsRes).values) out.push({ kind: 'string', value }); }
    if (!rhsRes.complete) out.push({ kind: 'unknown' });
    return dedupeReachingValues(out);
  };

  const writesByStmt = new Map<Node, VariableWrite>();
  for (const w of writes) if (w.statement && (w.kind === 'assign' || w.kind === 'plus_assign')) writesByStmt.set(w.statement, w);
  type KillRes = { readonly exits: boolean; readonly kills: boolean; readonly values: ReachingValue[] };
  const NO_KILL: KillRes = { exits: false, kills: false, values: [] };
  const stepInto = (s: Node, state: { kills: boolean; vals: ReachingValue[] }): boolean => {
    const r = analyzeStmt(s);
    if (r.exits) return true;
    if (r.kills) { state.kills = true; state.vals = r.values; }
    else if (state.kills) {
      const pw = writesByStmt.get(s);
      if (pw?.kind === 'plus_assign') state.vals = applyPlusAssign(state.vals, pw, true);
      else {
        const start = s.getStart(ctx.source), end = s.getEnd();
        for (const w of writes) if (w.pos >= start && w.endPos <= end) state.vals = w.kind === 'plus_assign' ? applyPlusAssign(state.vals, w, false) : [...state.vals, ...writeRhsValues(w)];
        state.vals = dedupeReachingValues(state.vals);
      }
    }
    return false;
  };
  const analyzeStmt = (stmt: Node): KillRes => {
    if (ast.isReturnStatement(stmt) || ast.isThrowStatement(stmt)) return { exits: true, kills: false, values: [] };
    const direct = writesByStmt.get(stmt);
    if (direct) return direct.kind === 'assign' ? { exits: false, kills: true, values: writeRhsValues(direct) } : NO_KILL;
    if (ast.isBlock(stmt)) {
      if (stmt.parent && ast.isLabeledStatement(stmt.parent)) return NO_KILL;
      const st = { kills: false, vals: [] as ReachingValue[] };
      for (const s of stmt.statements) {
        if (hasUnscopedJump(s, true)) return NO_KILL;
        if (stepInto(s, st)) return { exits: true, kills: false, values: [] };
      }
      return { exits: false, kills: st.kills, values: st.vals };
    }
    if (ast.isIfStatement(stmt)) {
      if (!stmt.elseStatement) return NO_KILL;
      const t = analyzeStmt(stmt.thenStatement), e = analyzeStmt(stmt.elseStatement);
      if (t.exits && e.exits) return { exits: true, kills: false, values: [] };
      if (t.exits) return e;
      if (e.exits) return t;
      return t.kills && e.kills ? { exits: false, kills: true, values: dedupeReachingValues([...t.values, ...e.values]) } : NO_KILL;
    }
    if (ast.isSwitchStatement(stmt)) {
      const clauses = stmt.caseBlock.clauses;
      if (!clauses.some(ast.isDefaultClause)) return NO_KILL;
      const exitVals: ReachingValue[] = [];
      let anyReachableExit = false;
      for (let i = 0; i < clauses.length; i += 1) {
        const rawStmts = clauses[i]!.statements;
        const stmts = rawStmts.length === 1 && ast.isBlock(rawStmts[0]!) ? rawStmts[0]!.statements : rawStmts;
        const st = { kills: false, vals: [] as ReachingValue[] };
        let ended = false;
        for (const s of stmts) {
          if (ast.isBreakStatement(s)) { if (!st.kills) return NO_KILL; exitVals.push(...st.vals); anyReachableExit = true; ended = true; break; }
          if (ast.isContinueStatement(s)) { ended = true; break; }
          if (hasUnscopedJump(s, true)) return NO_KILL;
          if (stepInto(s, st)) { ended = true; break; }
        }
        if (!ended && i === clauses.length - 1) { if (!st.kills) return NO_KILL; exitVals.push(...st.vals); anyReachableExit = true; }
      }
      return anyReachableExit ? { exits: false, kills: true, values: dedupeReachingValues(exitVals) } : { exits: true, kills: false, values: [] };
    }
    return NO_KILL;
  };

  let latestKillEnd = -1, latestKillVals: ReachingValue[] | null = null;
  for (const container of ancestorContainers) {
    for (const stmt of container.statements) {
      if (stmt.getEnd() > usePos) break;
      const r = analyzeStmt(stmt);
      if (r.kills && stmt.getEnd() > latestKillEnd) { latestKillEnd = stmt.getEnd(); latestKillVals = r.values; }
    }
  }

  let values: ReachingValue[] = latestKillVals !== null ? [...latestKillVals] : (isVar ? [] : initVals());
  const seq: VariableWrite[] = [], unord: VariableWrite[] = [];
  for (const w of writes) {
    const sharesLoop = [...w.loops].some((loop) => ancestorLoops.has(loop));
    const inNestedOther = w.enclosingFunction !== null && !ancestorFunctions.has(w.enclosingFunction);
    if (w.pos >= latestKillEnd && w.endPos <= usePos) (inNestedOther ? unord : seq).push(w);
    else if ((w.endPos > usePos || latestKillVals === null) && (sharesLoop || (crossedNestedFunction && latestKillVals === null))) unord.push(w);
  }
  seq.sort((a, b) => a.pos - b.pos); unord.sort((a, b) => a.pos - b.pos);
  const isUncondBlock = (c: Node | null): boolean =>
    c !== null && (ancestorContainerSet.has(c) || (ast.isBlock(c) && !(c.parent && ast.isLabeledStatement(c.parent)) && isUncondBlock(c.parent ?? null)));
  for (const w of seq) values = w.kind === 'plus_assign' ? applyPlusAssign(values, w, w.mustExecuteInContainer && isUncondBlock(w.container)) : [...values, ...writeRhsValues(w)];
  for (const w of unord) values = w.kind === 'plus_assign' ? applyPlusAssign(values, w, false) : [...values, ...writeRhsValues(w)];
  return dedupeReachingValues(values);
}

function combineStringLists(left: StringResolution, right: StringResolution): StringResolution {
  if (left.values.length === 0 || right.values.length === 0) return { values: [], complete: false };
  const combined: string[] = [];
  let overflowed = false;
  for (const a of left.values) {
    for (const b of right.values) { if (combined.length >= MAX_STRING_COMBINATIONS) { overflowed = true; break; } combined.push(a + b); }
    if (overflowed) break;
  }
  return { values: [...new Set(combined)], complete: left.complete && right.complete && !overflowed };
}

function resolvePossibleStrings(node: Node, scopeNode: Node, ctx: HostCliCtx, visited: Set<Node>): StringResolution {
  const expr = unwrapExpression(node);
  if (isStringLiteralLikeNode(expr)) return { values: [expr.text], complete: true };
  if (isBinaryExpression(expr) && expr.operatorToken.kind === SyntaxKind.PlusToken) return combineStringLists(resolvePossibleStrings(expr.left, scopeNode, ctx, visited), resolvePossibleStrings(expr.right, scopeNode, ctx, visited));
  const branches = branchSubexpressions(expr);
  if (branches) {
    const subs = branches.map((b) => resolvePossibleStrings(b, scopeNode, ctx, visited));
    const isAnd = isBinaryExpression(expr) && expr.operatorToken.kind === SyntaxKind.AmpersandAmpersandToken;
    return { values: [...new Set(subs.flatMap((s) => s.values))], complete: !isAnd && subs.every((s) => s.complete) };
  }
  if (isTemplateExpression(expr)) {
    let acc: StringResolution = { values: [expr.head.text], complete: true };
    for (const span of expr.templateSpans) {
      acc = combineStringLists(acc, resolvePossibleStrings(span.expression, scopeNode, ctx, visited));
      if (acc.values.length === 0) return { values: [], complete: false };
      acc = { values: acc.values.map((v) => v + span.literal.text), complete: acc.complete };
    }
    return { values: [...new Set(acc.values)], complete: acc.complete && acc.values.length > 0 };
  }
  if (isIdentifier(expr)) {
    const hit = reachingForIdentifier(expr, scopeNode, ctx, visited);
    if (!hit || hit.values.length === 0) return { values: [], complete: false };
    const collected: string[] = [];
    let complete = true;
    for (const c of hit.values) {
      if (c.kind === 'string') { collected.push(c.value); continue; }
      if (c.kind === 'unknown' || c.fromDestructuredProps || visited.has(c.node)) { complete = false; continue; }
      const res = withVisited(visited, c.node, () => resolvePossibleStrings(c.node, c.node, ctx, visited));
      collected.push(...res.values);
      if (!res.complete) complete = false;
    }
    const unique = [...new Set(collected)];
    return { values: unique, complete: complete && unique.length > 0 };
  }
  return { values: [], complete: false };
}

const propertyKeyNames = (nameNode: Node, scopeNode: Node, ctx: HostCliCtx, visited: Set<Node>): readonly string[] =>
  isIdentifier(nameNode) || isStringLiteralLikeNode(nameNode) ? [nameNode.text] : ast.isComputedPropertyName(nameNode) ? resolvePossibleStrings(nameNode.expression, scopeNode, ctx, visited).values : [];
function staticPropertyNames(expr: Node, scopeNode: Node, ctx: HostCliCtx, visited: Set<Node>): { readonly object: Node; readonly names: readonly string[] } | null {
  if (isPropertyAccessExpression(expr)) return { object: expr.expression, names: [expr.name.text] };
  if (ast.isElementAccessExpression(expr) && expr.argumentExpression) { const names = resolvePossibleStrings(expr.argumentExpression, scopeNode, ctx, visited).values; return names.length === 0 ? null : { object: expr.expression, names }; }
  return null;
}
function unwrapReceiverOnlyBind(expr: Node, scopeNode: Node, ctx: HostCliCtx, visited: Set<Node>): Node | null {
  if (!isCallExpression(expr) || expr.arguments.length > 1 || expr.arguments.some(ast.isSpreadElement)) return null;
  const access = staticPropertyNames(unwrapValueExpression(expr.expression), scopeNode, ctx, visited);
  return access && access.names.includes('bind') ? access.object : null;
}

function resolveLocalSourceFile(ctx: HostCliCtx, specifier: string): { readonly rel: string; readonly source?: SourceFile } | null {
  if (!specifier.startsWith('.')) return null;
  const normalizedSpec = specifier.replaceAll('\\', '/');
  const baseRel = relPath(ctx.repoRoot, resolve(dirname(ctx.source.fileName), normalizedSpec)), stem = baseRel.replace(/\.[cm]?[jt]sx?$/, '');
  for (const rel of [baseRel, `${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`, `${stem}.js`, `${stem}.jsx`, `${stem}.mjs`, `${stem}.cjs`, `${baseRel}/index.ts`, `${baseRel}/index.tsx`, `${baseRel}/index.mjs`, `${baseRel}/index.js`]) {
    const source = ctx.sources.get(rel);
    if (source) return { rel, source };
  }
  return { rel: baseRel };
}

function isUnshadowedGlobalBun(node: Node, scopeNode: Node, ctx: HostCliCtx, visited: Set<Node>): boolean {
  const expr = unwrapExpression(node);
  if (isIdentifier(expr)) {
    if (expr.text === 'Bun') { const b = findLexicalBinding(scopeNode, 'Bun', ctx, visited); return b === null || (b.kind === 'var' && b.isAmbient); }
    const hit = reachingForIdentifier(expr, scopeNode, ctx, visited);
    return Boolean(hit && hit.binding.kind === 'var' && hit.values.some((c) => c.kind === 'expr' && !c.fromDestructuredProps && !visited.has(c.node) && withVisited(visited, c.node, () => isUnshadowedGlobalBun(c.node, c.node, ctx, visited))));
  }
  const access = staticPropertyNames(expr, scopeNode, ctx, visited);
  return Boolean(access && access.names.includes('Bun') && isIdentifier(unwrapExpression(access.object)) && (unwrapExpression(access.object) as Identifier).text === 'globalThis' && findLexicalBinding(scopeNode, 'globalThis', ctx, visited) === null);
}

function resolveThenModuleSpecifiers(param: ast.ParameterDeclaration, ctx: HostCliCtx, visited: Set<Node>): readonly string[] {
  const fn = param.parent;
  if (!fn || (!ast.isArrowFunction(fn) && !isFunctionExpression(fn)) || fn.parameters[0] !== param) return [];
  const call = fn.parent;
  if (!call || !isCallExpression(call) || call.arguments[0] !== fn) return [];
  const access = staticPropertyNames(unwrapExpression(call.expression), call, ctx, visited);
  return access && access.names.includes('then') ? resolveModuleSpecifiers(access.object, call, ctx, visited) : [];
}

interface ExportMatcher {
  readonly names: ReadonlySet<string>; readonly matchesModule: (specifier: string) => boolean;
  readonly allowAmbient?: boolean; readonly allowUnbound?: boolean; readonly allowAnyModuleName?: string;
  readonly allowUnboundObject?: string; readonly allowGlobalBun?: boolean;
}
const CREATE_REQUIRE_MATCHER: ExportMatcher = { names: new Set(['createRequire']), matchesModule: (s) => s === 'module' || s === 'node:module' };
const PROMISIFY_MATCHER: ExportMatcher = { names: new Set(['promisify']), matchesModule: (s) => s === 'util' || s === 'node:util', allowAmbient: true, allowUnbound: true, allowUnboundObject: 'util' };
const PI_RESOLVER_MATCHER: ExportMatcher = { names: new Set(['resolvePiPathTarget', 'resolvePiLaunchTarget', 'piExecutable']), matchesModule: (s) => /(?:^|[\\/])pi-executable(?:\.[cm]?[jt]s)?$/.test(s), allowAmbient: true };
const BUN_WHICH_MATCHER: ExportMatcher = { names: new Set(['which']), matchesModule: () => false, allowGlobalBun: true };
const PATH_LOOKUP_MATCHER: ExportMatcher = { names: new Set(['resolveWindowsPathCommand', 'resolveWindowsLaunchTarget']), matchesModule: (s) => /(?:^|[\\/])process-windows-launcher(?:\.[cm]?[jt]s)?$/.test(s), allowAmbient: true, allowAnyModuleName: 'findCommandOnPath' };

function matchesReexportedExport(ctx: HostCliCtx, specifier: string, exportedName: string, matcher: ExportMatcher, visitedFiles: Set<string>): boolean {
  if (matcher.names.has(exportedName) && matcher.matchesModule(specifier)) return true;
  const target = resolveLocalSourceFile(ctx, specifier);
  if (!target) return false;
  if (matcher.names.has(exportedName) && matcher.matchesModule(target.rel)) return true;
  if (!target.source || visitedFiles.has(target.rel)) return false;
  visitedFiles.add(target.rel);
  const tCtx: HostCliCtx = { ...ctx, source: target.source };
  for (const stmt of target.source.statements) {
    if (isExportDeclaration(stmt)) {
      const modSpec = stmt.moduleSpecifier && isStringLiteralLikeNode(stmt.moduleSpecifier) ? stmt.moduleSpecifier.text : null;
      if (stmt.exportClause && ast.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) if (el.name.text === exportedName) {
          const orig = el.propertyName?.text ?? el.name.text;
          if (modSpec !== null ? matchesReexportedExport(tCtx, modSpec, orig, matcher, visitedFiles) : matchesModuleExport(el.propertyName ?? el.name, target.source, tCtx, new Set(), matcher)) return true;
        }
      } else if (!stmt.exportClause && modSpec !== null && matchesReexportedExport(tCtx, modSpec, exportedName, matcher, visitedFiles)) return true;
    } else if (isVariableStatement(stmt) && hasModifier(stmt, SyntaxKind.ExportKeyword)) {
      for (const d of stmt.declarationList.declarations) if (isIdentifier(d.name) && d.name.text === exportedName && d.initializer && matchesModuleExport(d.initializer, d.initializer, tCtx, new Set(), matcher)) return true;
    } else if (exportedName === 'default' && ast.isExportAssignment(stmt) && matchesModuleExport(stmt.expression, stmt.expression, tCtx, new Set(), matcher)) return true;
  }
  return false;
}

function matchesModuleExport(node: Node, scopeNode: Node, ctx: HostCliCtx, visited: Set<Node>, matcher: ExportMatcher): boolean {
  const expr = unwrapValueExpression(node), bound = unwrapReceiverOnlyBind(expr, scopeNode, ctx, visited);
  if (bound) return matchesModuleExport(bound, bound, ctx, visited, matcher);
  const access = staticPropertyNames(expr, scopeNode, ctx, visited);
  if (access) {
    if (matcher.allowAnyModuleName && access.names.includes(matcher.allowAnyModuleName)) return true;
    if (matcher.allowGlobalBun && access.names.some((n) => matcher.names.has(n)) && isUnshadowedGlobalBun(access.object, scopeNode, ctx, visited)) return true;
    if (resolveModuleSpecifiers(access.object, scopeNode, ctx, visited).some((s) => access.names.some((n) => matchesReexportedExport(ctx, s, n, matcher, new Set())))) return true;
    if (matcher.allowUnboundObject && access.names.some((n) => matcher.names.has(n))) {
      const obj = unwrapExpression(access.object);
      if (isIdentifier(obj) && obj.text === matcher.allowUnboundObject) { const b = findLexicalBinding(scopeNode, matcher.allowUnboundObject, ctx, visited); return b === null || (b.kind === 'var' && b.isAmbient); }
    }
    return false;
  }
  if (!isIdentifier(expr)) return false;
  const b = findLexicalBinding(scopeNode, expr.text, ctx, visited);
  if (!b) return Boolean((matcher.allowUnbound && matcher.names.has(expr.text)) || expr.text === matcher.allowAnyModuleName);
  if (b.kind === 'import_named') return b.importedName === matcher.allowAnyModuleName || matchesReexportedExport(ctx, b.specifier, b.importedName, matcher, new Set());
  if (b.kind === 'import_default') return matchesReexportedExport(ctx, b.specifier, 'default', matcher, new Set());
  if (b.kind === 'func') return expr.text === matcher.allowAnyModuleName || Boolean(matcher.allowAmbient && b.isAmbient && matcher.names.has(expr.text));
  if (b.kind === 'param') {
    const props = b.steps.length === 1 && b.steps[0]!.kind === 'prop' ? b.steps[0]!.keys : [];
    return props.length > 0 && !visited.has(b.decl) && withVisited(visited, b.decl, () => resolveThenModuleSpecifiers(b.decl, ctx, visited).some((s) => props.some((p) => matchesReexportedExport(ctx, s, p, matcher, new Set()))));
  }
  if (b.kind === 'var') {
    if (b.isAmbient && b.steps.length === 0 && matcher.allowAmbient && (matcher.names.has(expr.text) || expr.text === matcher.allowAnyModuleName)) return true;
    return reachingValues(b.decl, expr.text, scopeNode, ctx, visited, b.steps, b.forOfExpr).some((c) => c.kind === 'expr' && !visited.has(c.node) && withVisited(visited, c.node, () =>
      c.fromDestructuredProps
        ? Boolean((matcher.allowAnyModuleName && c.fromDestructuredProps.includes(matcher.allowAnyModuleName)) ||
          (matcher.allowGlobalBun && c.fromDestructuredProps.some((p) => matcher.names.has(p)) && isUnshadowedGlobalBun(c.node, c.node, ctx, visited)) ||
          resolveModuleSpecifiers(c.node, c.node, ctx, visited).some((s) => c.fromDestructuredProps!.some((p) => matchesReexportedExport(ctx, s, p, matcher, new Set()))))
        : matchesModuleExport(c.node, c.node, ctx, visited, matcher)));
  }
  return false;
}

function isRequireFunctionExpr(node: Node, scopeNode: Node, ctx: HostCliCtx, visited: Set<Node>): boolean {
  const expr = unwrapValueExpression(node), bound = unwrapReceiverOnlyBind(expr, scopeNode, ctx, visited);
  if (bound) return isRequireFunctionExpr(bound, bound, ctx, visited);
  if (isCallExpression(expr)) return matchesModuleExport(expr.expression, scopeNode, ctx, visited, CREATE_REQUIRE_MATCHER);
  if (!isIdentifier(expr)) return false;
  const b = findLexicalBinding(scopeNode, expr.text, ctx, visited);
  if (b === null || (b.kind === 'func' && b.isAmbient)) return expr.text === 'require';
  return b.kind === 'var' && ((b.isAmbient && b.steps.length === 0 && expr.text === 'require') ||
    reachingValues(b.decl, expr.text, scopeNode, ctx, visited, b.steps, b.forOfExpr).some((c) => c.kind === 'expr' && !c.fromDestructuredProps && !visited.has(c.node) && withVisited(visited, c.node, () => isRequireFunctionExpr(c.node, c.node, ctx, visited))));
}

function resolveModuleSpecifiers(node: Node, scopeNode: Node, ctx: HostCliCtx, visited: Set<Node>): readonly string[] {
  const expr = unwrapValueExpression(node), access = staticPropertyNames(expr, scopeNode, ctx, visited);
  if (access && access.names.includes('default')) return resolveModuleSpecifiers(access.object, scopeNode, ctx, visited);
  if (isCallExpression(expr) && expr.arguments[0]) return (expr.expression.kind === SyntaxKind.ImportKeyword || isRequireFunctionExpr(expr.expression, scopeNode, ctx, visited)) ? resolvePossibleStrings(expr.arguments[0], scopeNode, ctx, visited).values : [];
  if (!isIdentifier(expr)) return [];
  const b = findLexicalBinding(scopeNode, expr.text, ctx, visited);
  if (!b) return [];
  if (b.kind === 'import_default' || b.kind === 'import_namespace') return [b.specifier];
  if (b.kind === 'param') {
    const ok = b.steps.length === 0 || (b.steps.length === 1 && b.steps[0]!.kind === 'prop' && b.steps[0]!.keys.includes('default'));
    return ok && !visited.has(b.decl) ? withVisited(visited, b.decl, () => resolveThenModuleSpecifiers(b.decl, ctx, visited)) : [];
  }
  if (b.kind === 'var') {
    return [...new Set(reachingValues(b.decl, expr.text, scopeNode, ctx, visited, b.steps, b.forOfExpr).flatMap((c) =>
      c.kind !== 'expr' || visited.has(c.node) || (c.fromDestructuredProps && !c.fromDestructuredProps.includes('default')) ? [] : withVisited(visited, c.node, () => resolveModuleSpecifiers(c.node, c.node, ctx, visited))))];
  }
  return [];
}

interface ResolvedTypeDecl { readonly decl: ast.TypeAliasDeclaration | ast.InterfaceDeclaration; readonly ctx: HostCliCtx; }
interface ScopedType { readonly type: Node; readonly scope: Node; readonly ctx: HostCliCtx; }

function findTypeDecl(scopeNode: Node, typeName: string, ctx: HostCliCtx, visitedFiles = new Set<string>(), exportedOnly = false): ResolvedTypeDecl | null {
  for (let cur: Node | undefined = scopeNode; cur; cur = cur.parent) {
    if (!isStatementContainerNode(cur)) continue;
    for (const stmt of cur.statements) {
      if ((isTypeAliasDeclaration(stmt) || isInterfaceDeclaration(stmt)) && stmt.name.text === typeName && (!exportedOnly || hasModifier(stmt, SyntaxKind.ExportKeyword))) return { decl: stmt, ctx };
      if (!exportedOnly && isImportDeclaration(stmt) && isStringLiteralLikeNode(stmt.moduleSpecifier)) {
        const nb = stmt.importClause?.namedBindings;
        if (nb && isNamedImports(nb)) for (const el of nb.elements) if (el.name.text === typeName) {
          const target = resolveLocalSourceFile(ctx, stmt.moduleSpecifier.text);
          if (!target?.source || visitedFiles.has(target.rel)) return null;
          visitedFiles.add(target.rel);
          return findTypeDecl(target.source, el.propertyName?.text ?? el.name.text, { ...ctx, source: target.source }, visitedFiles, true);
        }
      }
      if (exportedOnly && isExportDeclaration(stmt)) {
        const modSpec = stmt.moduleSpecifier && isStringLiteralLikeNode(stmt.moduleSpecifier) ? stmt.moduleSpecifier.text : null;
        if (stmt.exportClause && ast.isNamedExports(stmt.exportClause)) {
          for (const el of stmt.exportClause.elements) if (el.name.text === typeName) {
            const orig = el.propertyName?.text ?? el.name.text;
            if (modSpec === null) return findTypeDecl(cur, orig, ctx, visitedFiles, false);
            const target = resolveLocalSourceFile(ctx, modSpec);
            if (!target?.source || visitedFiles.has(target.rel)) return null;
            visitedFiles.add(target.rel);
            return findTypeDecl(target.source, orig, { ...ctx, source: target.source }, visitedFiles, true);
          }
        } else if (!stmt.exportClause && modSpec !== null) {
          const target = resolveLocalSourceFile(ctx, modSpec);
          if (target?.source && !visitedFiles.has(target.rel)) {
            visitedFiles.add(target.rel);
            const hit = findTypeDecl(target.source, typeName, { ...ctx, source: target.source }, visitedFiles, true);
            if (hit) return hit;
          }
        }
      }
    }
  }
  return null;
}

function resolveTypeRef(typeName: Node, scopeNode: Node, ctx: HostCliCtx): ResolvedTypeDecl | null {
  if (isIdentifier(typeName)) return findTypeDecl(scopeNode, typeName.text, ctx);
  if (ast.isQualifiedName(typeName) && isIdentifier(typeName.left)) {
    const rightName = typeName.right.text;
    for (const s of resolveModuleSpecifiers(typeName.left, scopeNode, ctx, new Set())) {
      const target = resolveLocalSourceFile(ctx, s);
      if (!target?.source) continue;
      const found = findTypeDecl(target.source, rightName, { ...ctx, source: target.source }, new Set([target.rel]), true);
      if (found) return found;
    }
  }
  return null;
}

function unwrapTypeNodes(typeNode: Node, scopeNode: Node, ctx: HostCliCtx, visited: Set<Node>): ScopedType[] {
  if (visited.has(typeNode)) return [];
  if (ast.isParenthesizedTypeNode(typeNode)) return unwrapTypeNodes(typeNode.type, scopeNode, ctx, visited);
  if (ast.isUnionOrIntersectionTypeNode(typeNode)) return typeNode.types.flatMap((t) => unwrapTypeNodes(t, scopeNode, ctx, visited));
  if (ast.isTypeReferenceNode(typeNode)) {
    if (isIdentifier(typeNode.typeName) && TYPE_WRAPPERS.has(typeNode.typeName.text) && typeNode.typeArguments?.[0]) {
      const inner = typeNode.typeArguments[0]!;
      return withVisited(visited, typeNode, () => unwrapTypeNodes(inner, scopeNode, ctx, visited));
    }
    const found = resolveTypeRef(typeNode.typeName, scopeNode, ctx);
    if (found && isTypeAliasDeclaration(found.decl)) { const alias = found.decl; return withVisited(visited, typeNode, () => unwrapTypeNodes(alias.type, alias, found.ctx, visited)); }
  }
  return [{ type: typeNode, scope: scopeNode, ctx }];
}

function isPiTargetType(typeNode: Node, scopeNode: Node, ctx: HostCliCtx, visited: Set<Node>): boolean {
  return unwrapTypeNodes(typeNode, scopeNode, ctx, visited).some(({ type, scope, ctx: tCtx }) => {
    if (!ast.isTypeReferenceNode(type) || !isIdentifier(type.typeName) || type.typeName.text !== 'ReturnType') return false;
    const arg0 = type.typeArguments?.[0];
    if (!arg0 || !isTypeQueryNode(arg0)) return false;
    const exprName = arg0.exprName;
    if (isIdentifier(exprName)) return matchesModuleExport(exprName, scope, tCtx, new Set(), PI_RESOLVER_MATCHER);
    if (ast.isQualifiedName(exprName) && isIdentifier(exprName.left)) {
      const rightText = exprName.right.text;
      return resolveModuleSpecifiers(exprName.left, scope, tCtx, new Set()).some((s) => matchesReexportedExport(tCtx, s, rightText, PI_RESOLVER_MATCHER, new Set()));
    }
    return false;
  });
}

function isPiCommandType(typeNode: Node, scopeNode: Node, ctx: HostCliCtx, visited: Set<Node>): boolean {
  return unwrapTypeNodes(typeNode, scopeNode, ctx, visited).some(({ type, scope, ctx: tCtx }) =>
    ast.isIndexedAccessTypeNode(type) && isLiteralTypeNode(type.indexType) && isStringLiteralLikeNode(type.indexType.literal) &&
    LAUNCH_TARGET_PROPS.has(type.indexType.literal.text) && isPiTargetType(type.objectType, scope, tCtx, visited));
}

function resolveTypeMemberTypes(typeNode: Node, propNames: readonly string[], scopeNode: Node, ctx: HostCliCtx, visited: Set<Node>): ScopedType[] {
  const wanted = new Set(propNames);
  const fromMembers = (members: readonly Node[], mScope: Node, mCtx: HostCliCtx): ScopedType[] =>
    members.flatMap((m) => ast.isPropertySignatureDeclaration(m) && m.type && propertyKeyNames(m.name, mScope, mCtx, new Set()).some((k) => wanted.has(k)) ? [{ type: m.type, scope: mScope, ctx: mCtx }] : []);
  const fromInterface = (iface: ast.InterfaceDeclaration, iCtx: HostCliCtx): ScopedType[] => {
    const out = fromMembers(iface.members, iface, iCtx);
    for (const h of iface.heritageClauses ?? []) for (const t of h.types) {
      if (!isIdentifier(t.expression) || visited.has(t)) continue;
      const base = findTypeDecl(iface, t.expression.text, iCtx);
      if (base) out.push(...withVisited(visited, t, () => isTypeAliasDeclaration(base.decl)
        ? resolveTypeMemberTypes(base.decl.type, propNames, base.decl, base.ctx, visited)
        : fromInterface(base.decl, base.ctx)));
    }
    return out;
  };
  return unwrapTypeNodes(typeNode, scopeNode, ctx, visited).flatMap(({ type, scope, ctx: tCtx }) => {
    if (ast.isTypeLiteralNode(type)) return fromMembers(type.members, scope, tCtx);
    if (ast.isTypeReferenceNode(type)) {
      const found = resolveTypeRef(type.typeName, scope, tCtx);
      if (found && isInterfaceDeclaration(found.decl)) { const iface = found.decl; return withVisited(visited, type, () => fromInterface(iface, found.ctx)); }
    }
    return [];
  });
}

function resolveTypePropertyHostCli(typeNode: Node, propNames: readonly string[], scopeNode: Node, ctx: HostCliCtx, visited: Set<Node>): HostCliName | null {
  if (propNames.some((p) => LAUNCH_TARGET_PROPS.has(p)) && isPiTargetType(typeNode, scopeNode, ctx, visited)) return 'pi';
  return resolveTypeMemberTypes(typeNode, propNames, scopeNode, ctx, visited).some((m) => isPiCommandType(m.type, m.scope, m.ctx, visited)) ? 'pi' : null;
}

function resolveExprTypeNodes(node: Node, scopeNode: Node, ctx: HostCliCtx, visited: Set<Node>): ScopedType[] {
  const expr = unwrapValueExpression(node), branches = branchSubexpressions(expr);
  if (branches) return branches.flatMap((b) => resolveExprTypeNodes(b, scopeNode, ctx, visited));
  const access = staticPropertyNames(expr, scopeNode, ctx, visited);
  if (access) return resolveExprTypeNodes(access.object, scopeNode, ctx, visited).flatMap((t) => resolveTypeMemberTypes(t.type, access.names, t.scope, t.ctx, visited));
  if (isIdentifier(expr)) {
    const hit = reachingForIdentifier(expr, scopeNode, ctx, visited);
    if (!hit) return [];
    const out: ScopedType[] = [];
    if (hit.binding.decl.type) {
      let types: ScopedType[] = [{ type: hit.binding.decl.type, scope: hit.binding.decl, ctx }];
      for (const step of hit.binding.steps) {
        if (step.kind !== 'prop') { types = []; break; }
        types = types.flatMap((t) => resolveTypeMemberTypes(t.type, step.keys, t.scope, t.ctx, visited));
      }
      out.push(...types);
    }
    for (const c of hit.values) {
      if (c.kind !== 'expr' || visited.has(c.node)) continue;
      const sub = withVisited(visited, c.node, () => resolveExprTypeNodes(c.node, c.node, ctx, visited));
      out.push(...(c.fromDestructuredProps ? sub.flatMap((t) => resolveTypeMemberTypes(t.type, c.fromDestructuredProps!, t.scope, t.ctx, visited)) : sub));
    }
    return out;
  }
  return [];
}

function resolveObjectPropertyHostCli(objectNode: Node, propNames: readonly string[], scopeNode: Node, ctx: HostCliCtx, visited: Set<Node>): HostCliName | null {
  const lookup = resolveObjectPropertyValues(objectNode, propNames, scopeNode, ctx, visited);
  for (const v of lookup.values) { const cli = resolveHostCliExpr(v.node, v.scope, ctx, false, 'both', visited); if (cli) return cli; }
  if (lookup.resolvedObject && !lookup.hasUnknownOverride) return null;
  const inner = staticPropertyNames(unwrapValueExpression(objectNode), scopeNode, ctx, visited);
  if (inner) {
    const innerLookup = resolveObjectPropertyValues(inner.object, inner.names, scopeNode, ctx, visited);
    for (const v of innerLookup.values) { const cli = resolveObjectPropertyHostCli(v.node, propNames, v.scope, ctx, visited); if (cli) return cli; }
  }
  for (const t of resolveExprTypeNodes(objectNode, scopeNode, ctx, visited)) {
    const cli = resolveTypePropertyHostCli(t.type, propNames, t.scope, t.ctx, visited);
    if (cli) return cli;
  }
  return resolveHostCliExpr(objectNode, scopeNode, ctx, false, 'both', visited);
}

function resolveHostCliExpr(node: Node, scopeNode: Node, ctx: HostCliCtx, shellMode: boolean, shellDialect: ShellDialect, visited: Set<Node>): HostCliName | null {
  const expr = unwrapValueExpression(node);
  const checkText = (text: string) => (shellMode ? hostCliFromShellCommand(text, shellDialect) : hostCliFromExecutableText(text));
  if (isStringLiteralLikeNode(expr)) return checkText(expr.text);
  if (isTemplateExpression(expr)) {
    const res = resolvePossibleStrings(expr, scopeNode, ctx, visited);
    for (const value of res.values) { const cli = checkText(value); if (cli) return cli; }
    if (res.complete) return null;
    if (shellMode) return hostCliFromShellCommand(expr.head.text, shellDialect);
    const tail = expr.templateSpans.at(-1)?.literal.text ?? '', sep = Math.max(tail.lastIndexOf('/'), tail.lastIndexOf('\\'));
    return sep >= 0 ? hostCliFromExecutableText(tail.slice(sep + 1)) : null;
  }
  if (isBinaryExpression(expr) && expr.operatorToken.kind === SyntaxKind.PlusToken) {
    for (const value of resolvePossibleStrings(expr, scopeNode, ctx, visited).values) { const cli = checkText(value); if (cli) return cli; }
    return null;
  }
  const branches = branchSubexpressions(expr);
  if (branches) { for (const b of branches) { const cli = resolveHostCliExpr(b, scopeNode, ctx, shellMode, shellDialect, visited); if (cli) return cli; } return null; }
  if (isCallExpression(expr)) {
    if (matchesModuleExport(expr.expression, scopeNode, ctx, visited, PI_RESOLVER_MATCHER)) return 'pi';
    if ((matchesModuleExport(expr.expression, scopeNode, ctx, visited, BUN_WHICH_MATCHER) || matchesModuleExport(expr.expression, scopeNode, ctx, visited, PATH_LOOKUP_MATCHER)) && expr.arguments[0]) return resolveHostCliExpr(expr.arguments[0], scopeNode, ctx, false, 'both', visited);
    const callee = callName(unwrapExpression(expr.expression));
    if ((callee === 'join' || callee === 'path.join' || callee === 'resolve' || callee === 'path.resolve') && expr.arguments.length > 0) return resolveHostCliExpr(expr.arguments[expr.arguments.length - 1]!, scopeNode, ctx, false, 'both', visited);
    return null;
  }
  const access = staticPropertyNames(expr, scopeNode, ctx, visited);
  if (access) { const lp = access.names.filter((n) => LAUNCH_TARGET_PROPS.has(n)); return lp.length > 0 ? resolveObjectPropertyHostCli(access.object, lp, scopeNode, ctx, visited) : null; }
  if (isIdentifier(expr)) {
    const hit = reachingForIdentifier(expr, scopeNode, ctx, visited);
    if (!hit) return null;
    if (hit.values.length > 0) {
      for (const c of hit.values) {
        if (c.kind === 'string') { const cli = checkText(c.value); if (cli) return cli; continue; }
        if (c.kind !== 'expr' || visited.has(c.node)) continue;
        const cli = withVisited(visited, c.node, () => c.fromDestructuredProps
          ? (c.fromDestructuredProps.some((p) => LAUNCH_TARGET_PROPS.has(p)) ? resolveObjectPropertyHostCli(c.node, c.fromDestructuredProps.filter((p) => LAUNCH_TARGET_PROPS.has(p)), c.node, ctx, visited) : null)
          : resolveHostCliExpr(c.node, c.node, ctx, shellMode, shellDialect, visited));
        if (cli) return cli;
      }
      return null;
    }
    const { binding } = hit;
    if (binding.decl.type) {
      if (binding.steps.length === 0) return isPiCommandType(binding.decl.type, binding.decl, ctx, visited) ? 'pi' : null;
      if (binding.steps.length === 1 && binding.steps[0]!.kind === 'prop') return resolveTypePropertyHostCli(binding.decl.type, binding.steps[0]!.keys, binding.decl, ctx, visited);
    }
  }
  return null;
}

function resolveBunSpawnTarget(node: Node, scopeNode: Node, ctx: HostCliCtx, visited: Set<Node>): HostCliName | null {
  const expr = unwrapValueExpression(node), branches = branchSubexpressions(expr);
  if (branches) { for (const b of branches) { const cli = resolveBunSpawnTarget(b, scopeNode, ctx, visited); if (cli) return cli; } return null; }
  if (isObjectLiteralExpression(expr)) { for (const v of resolveObjectPropertyValues(expr, ['cmd'], scopeNode, ctx, visited).values) { const cli = resolveBunSpawnTarget(v.node, v.scope, ctx, visited); if (cli) return cli; } return null; }
  const sets = resolveArrayElementSets(expr, scopeNode, ctx, visited);
  if (sets) { for (const els of sets) if (els[0]) { const cli = resolveHostCliExpr(els[0].node, els[0].scope, ctx, false, 'both', visited); if (cli) return cli; } return null; }
  if (isIdentifier(expr)) {
    const hit = reachingForIdentifier(expr, scopeNode, ctx, visited);
    if (hit) for (const c of hit.values) { if (c.kind === 'expr' && !c.fromDestructuredProps && !visited.has(c.node)) { const cli = withVisited(visited, c.node, () => resolveBunSpawnTarget(c.node, c.node, ctx, visited)); if (cli) return cli; } }
  }
  return null;
}

interface ResolvedSpawnTarget { readonly kind: string; readonly boundArgs: readonly ScopedArg[]; }
const dedupeSpawnTargets = (targets: readonly ResolvedSpawnTarget[]) => dedupeBy(targets, (t) => `${t.kind}:${t.boundArgs.map((a) => `${a.node.pos}:${a.node.end}`).join(',')}`);

function spawnTargetsForProps(obj: Node, props: readonly string[], scopeNode: Node, ctx: HostCliCtx, visited: Set<Node>): ResolvedSpawnTarget[] {
  const found: ResolvedSpawnTarget[] = [];
  const bunProps = props.filter((p) => p === 'spawn' || p === 'spawnSync');
  if (bunProps.length > 0 && isUnshadowedGlobalBun(obj, scopeNode, ctx, visited)) for (const p of bunProps) found.push({ kind: `Bun.${p}`, boundArgs: [] });
  const cpProps = props.filter((p) => CHILD_PROCESS_SPAWN_FUNCS.has(p));
  if (cpProps.length > 0 && resolveModuleSpecifiers(obj, scopeNode, ctx, visited).some((s) => CHILD_PROCESS_SPECIFIERS.has(s))) for (const p of cpProps) found.push({ kind: p, boundArgs: [] });
  return found;
}

function resolveSpawnTargets(exprNode: Node, scopeNode: Node, ctx: HostCliCtx, visited: Set<Node>): ResolvedSpawnTarget[] {
  const expr = unwrapValueExpression(exprNode);
  if (isCallExpression(expr)) {
    if (expr.arguments[0] && matchesModuleExport(expr.expression, scopeNode, ctx, visited, PROMISIFY_MATCHER)) return resolveSpawnTargets(expr.arguments[0], expr.arguments[0], ctx, visited);
    const bindAccess = staticPropertyNames(unwrapValueExpression(expr.expression), scopeNode, ctx, visited);
    if (bindAccess && bindAccess.names.includes('bind') && !expr.arguments.some(ast.isSpreadElement)) {
      const inner = resolveSpawnTargets(bindAccess.object, bindAccess.object, ctx, visited);
      if (expr.arguments.length <= 1) return inner;
      const appended = expr.arguments.slice(1).map((arg): ScopedArg => ({ node: arg, scope: arg }));
      return dedupeSpawnTargets(inner.map((t) => ({ kind: t.kind, boundArgs: [...t.boundArgs, ...appended] })));
    }
    return [];
  }
  const branches = branchSubexpressions(expr);
  if (branches) return dedupeSpawnTargets(branches.flatMap((b) => resolveSpawnTargets(b, scopeNode, ctx, visited)));
  const access = staticPropertyNames(expr, scopeNode, ctx, visited);
  if (access) return dedupeSpawnTargets(spawnTargetsForProps(access.object, access.names, scopeNode, ctx, visited));
  if (!isIdentifier(expr)) return [];
  const b = findLexicalBinding(scopeNode, expr.text, ctx, visited);
  if (b === null || (b.kind === 'func' && b.isAmbient) || (b.kind === 'var' && b.isAmbient && b.steps.length === 0)) return CHILD_PROCESS_SPAWN_FUNCS.has(expr.text) ? [{ kind: expr.text, boundArgs: [] }] : [];
  if (b.kind === 'import_named') return CHILD_PROCESS_SPECIFIERS.has(b.specifier) && CHILD_PROCESS_SPAWN_FUNCS.has(b.importedName) ? [{ kind: b.importedName, boundArgs: [] }] : [];
  if (b.kind === 'param') {
    const props = b.steps.length === 1 && b.steps[0]!.kind === 'prop' ? b.steps[0]!.keys.filter((p) => CHILD_PROCESS_SPAWN_FUNCS.has(p)) : [];
    return props.length > 0 && !visited.has(b.decl) ? withVisited(visited, b.decl, () => resolveThenModuleSpecifiers(b.decl, ctx, visited).some((s) => CHILD_PROCESS_SPECIFIERS.has(s)) ? props.map((kind) => ({ kind, boundArgs: [] })) : []) : [];
  }
  if (b.kind === 'var') {
    return dedupeSpawnTargets(reachingValues(b.decl, expr.text, scopeNode, ctx, visited, b.steps, b.forOfExpr).flatMap((c) =>
      c.kind !== 'expr' || visited.has(c.node) ? [] : withVisited(visited, c.node, () => c.fromDestructuredProps ? spawnTargetsForProps(c.node, c.fromDestructuredProps, c.node, ctx, visited) : resolveSpawnTargets(c.node, c.node, ctx, visited))));
  }
  return [];
}

function resolveShellOption(optionsArg: ScopedArg | undefined, ctx: HostCliCtx, visited: Set<Node>, defaultShellEnabled = false): { readonly enabled: boolean; readonly dialect: ShellDialect } | null {
  if (!optionsArg) return null;
  const expr = unwrapValueExpression(optionsArg.node);
  if (isFunctionLikeNode(expr) || ast.isArrayLiteralExpression(expr)) return null;
  const lookup = resolveObjectPropertyValues(expr, ['shell'], optionsArg.scope, ctx, visited);
  if (lookup.values.length === 0) return null;
  const infos = lookup.values.map((v) => {
    const val = unwrapValueExpression(v.node);
    if (val.kind === SyntaxKind.FalseKeyword || val.kind === SyntaxKind.NullKeyword || (isIdentifier(val) && val.text === 'undefined' && findLexicalBinding(v.scope, 'undefined', ctx, visited) === null)) return { enabled: false, dialect: 'both' as ShellDialect };
    if (val.kind === SyntaxKind.TrueKeyword) return { enabled: true, dialect: 'both' as ShellDialect };
    const res = resolvePossibleStrings(val, v.scope, ctx, visited);
    if (!res.complete || res.values.length === 0) return { enabled: true, dialect: 'both' as ShellDialect };
    const dialects = new Set(res.values.map(shellDialectFromPath));
    return { enabled: true, dialect: dialects.size === 1 ? [...dialects][0]! : 'both' as ShellDialect };
  });
  if (!lookup.hasUnknownOverride) {
    if (!defaultShellEnabled && infos.every((i) => !i.enabled)) return { enabled: false, dialect: 'both' };
    if (defaultShellEnabled && (!lookup.definitelyPresent || infos.some((i) => !i.enabled))) return { enabled: true, dialect: 'both' };
    const dialects = new Set(infos.filter((i) => i.enabled).map((i) => i.dialect));
    if (dialects.size === 1) return { enabled: true, dialect: [...dialects][0]! };
  }
  return { enabled: true, dialect: 'both' };
}

function checkHostCliDirectSpawns(repoRoot: string, files: Iterable<string>, sources: ReadonlyMap<string, SourceFile>, violations: StateBoundaryViolation[]): void {
  for (const file of files) {
    if (HOST_CLI_LAUNCHER_OWNERS.has(file)) continue;
    const source = sources.get(file);
    if (!source) continue;
    const ctx: HostCliCtx = { repoRoot, sources, source };
    visit(source, (node) => {
      if (!isCallExpression(node)) return;
      const targets = resolveSpawnTargets(node.expression, node, ctx, new Set<Node>());
      if (targets.length === 0) return;
      const callArgSets = expandElements(node.arguments, node, ctx, new Set<Node>(), true) ?? [[]];
      for (const target of targets) {
        for (const callArgs of callArgSets) {
          const effectiveArgs = [...target.boundArgs, ...callArgs], firstArg = effectiveArgs[0];
          if (!firstArg) continue;
          let cli: HostCliName | null = null;
          if (target.kind === 'Bun.spawn' || target.kind === 'Bun.spawnSync') cli = resolveBunSpawnTarget(firstArg.node, firstArg.scope, ctx, new Set<Node>());
          else if (target.kind === 'exec' || target.kind === 'execSync') cli = resolveHostCliExpr(firstArg.node, firstArg.scope, ctx, true, resolveShellOption(effectiveArgs[1], ctx, new Set<Node>(), true)?.dialect ?? 'both', new Set<Node>());
          else {
            const shellOpt = resolveShellOption(effectiveArgs[2], ctx, new Set<Node>()) ?? resolveShellOption(effectiveArgs[1], ctx, new Set<Node>());
            if (shellOpt?.enabled) {
              cli = resolveHostCliExpr(firstArg.node, firstArg.scope, ctx, true, shellOpt.dialect, new Set<Node>());
              if (cli === null && effectiveArgs[1]) {
                const argSets = resolveArrayElementSets(effectiveArgs[1].node, effectiveArgs[1].scope, ctx, new Set<Node>());
                const headRes = resolvePossibleStrings(firstArg.node, firstArg.scope, ctx, new Set<Node>());
                if (argSets && headRes.values.length > 0) outer: for (const els of argSets) {
                  let acc = headRes;
                  for (const e of els) {
                    const part = resolvePossibleStrings(e.node, e.scope, ctx, new Set<Node>());
                    acc = combineStringLists(combineStringLists(acc, { values: [' '], complete: true }), part.values.length > 0 ? part : { values: ['_'], complete: false });
                  }
                  for (const cmd of acc.values) { cli = hostCliFromShellCommand(cmd, shellOpt.dialect); if (cli) break outer; }
                }
              }
            } else cli = resolveHostCliExpr(firstArg.node, firstArg.scope, ctx, false, 'both', new Set<Node>());
          }
          if (!cli) continue;
          violations.push(nodeViolation(repoRoot, source, node, 'HOST_CLI_DIRECT_SPAWN', `direct spawn of host CLI "${cli}" via ${target.kind} is forbidden outside owning launcher modules; use ${HOST_CLI_OWNERS[cli]} for ${cli}`));
          return;
        }
      }
    });
  }
}

function checkCoreDependencies(
  repoRoot: string,
  source: SourceFile,
  references: ModuleReferences,
  violations: StateBoundaryViolation[],
): void {
  const inspectModule = (node: Node, specifier: string): void => {
    const forbidden = forbiddenCoreModule(specifier);
    if (forbidden) {
      violations.push(nodeViolation(
        repoRoot,
        source,
        node,
        'CORE_FORBIDDEN_IMPORT',
        `pure core cannot import ${specifier} (forbidden runtime authority: ${forbidden})`,
      ));
    }
    const reverse = reverseLayerImport(repoRoot, source, specifier);
    if (reverse) {
      violations.push(nodeViolation(
        repoRoot,
        source,
        node,
        'CORE_REVERSE_IMPORT',
        `pure core cannot depend on adapter/effect layer ${reverse}: ${specifier}`,
      ));
    }
  };

  for (const reference of references.resolved) inspectModule(reference.node, reference.specifier);
  for (const node of references.unresolvedLoads) {
    violations.push(nodeViolation(
      repoRoot,
      source,
      node,
      'CORE_DYNAMIC_IMPORT_UNRESOLVED',
      'pure core dynamic module loads must use a literal so the boundary can be verified',
    ));
  }

  visit(source, (node) => {
    if (isCallExpression(node)) {
      const name = callName(node.expression);
      if (
        name &&
        PROCESS_EXECUTION_CALLS.has(name) &&
        (isIdentifier(node.expression) || name.includes('.'))
      ) {
        violations.push(nodeViolation(
          repoRoot,
          source,
          node,
          'CORE_PROCESS_EXECUTION',
          `pure core cannot execute processes or terminate/change the host process: ${name}`,
        ));
      }
    }

    if (isNewExpression(node) && callName(node.expression) === 'Deno.Command') {
      violations.push(nodeViolation(
        repoRoot,
        source,
        node,
        'CORE_PROCESS_EXECUTION',
        'pure core cannot execute processes: Deno.Command',
      ));
    }

    if (isTaggedTemplateExpression(node)) {
      const name = callName(node.tag);
      if (name === '$' || name === 'Bun.$') {
        violations.push(nodeViolation(
          repoRoot,
          source,
          node,
          'CORE_PROCESS_EXECUTION',
          `pure core cannot execute shell templates: ${name}`,
        ));
      }
    }
  });
}

function resolvesToScriptsLayer(repoRoot: string, source: SourceFile, specifier: string): boolean {
  let target = normalizePath(specifier);
  if (specifier.startsWith('.')) {
    target = relPath(repoRoot, resolve(dirname(source.fileName), specifier));
  }
  return target === 'scripts' || target.startsWith('scripts/');
}

function checkSrcScriptImports(
  repoRoot: string,
  source: SourceFile,
  references: ModuleReferences,
  violations: StateBoundaryViolation[],
): void {
  const report = (node: Node, specifier: string): void => {
    if (!resolvesToScriptsLayer(repoRoot, source, specifier)) return;
    violations.push(nodeViolation(
      repoRoot,
      source,
      node,
      'SRC_SCRIPT_IMPORT',
      `src cannot import scripts/: ${specifier}`,
    ));
  };

  for (const { node, specifier } of references.resolved) report(node, specifier);
}

function checkEffectDependencies(
  repoRoot: string,
  source: SourceFile,
  references: ModuleReferences,
  violations: StateBoundaryViolation[],
): void {
  const inspectModule = (node: Node, specifier: string): void => {
    if (reverseLayerImport(repoRoot, source, specifier) !== 'src/cli') return;
    violations.push(nodeViolation(
      repoRoot,
      source,
      node,
      'EFFECTS_REVERSE_IMPORT',
      `effect modules cannot depend on CLI adapters: ${specifier}`,
    ));
  };

  for (const reference of references.resolved) inspectModule(reference.node, reference.specifier);
  const runtimeSdkLoad = RUNTIME_SDK_LOADS[relPath(repoRoot, source.fileName)];
  for (const node of references.unresolvedLoads) {
    if (runtimeSdkLoad !== undefined && node.getText(source) === runtimeSdkLoad) continue;
    violations.push(nodeViolation(
      repoRoot,
      source,
      node,
      'EFFECTS_DYNAMIC_IMPORT_UNRESOLVED',
      'effect dynamic module loads must resolve to a literal or match the exact runtime SDK load so reverse CLI dependencies can be verified',
    ));
  }
}

function layerDirectoryOf(path: string, directories: ReadonlySet<string>): string | null {
  for (const root of INTRA_LAYER_ROOTS) {
    if (!path.startsWith(`${root}/`)) continue;
    const directory = `${root}/${path.slice(root.length + 1).split('/')[0]}`;
    return directories.has(directory) ? directory : null;
  }
  return null;
}

function layerOf(directory: string): string {
  return directory.slice(0, directory.lastIndexOf('/'));
}

interface DirectoryEdge {
  readonly node: Node;
  readonly source: SourceFile;
  readonly file: string;
  readonly specifier: string;
}

function edgeLocation(edge: DirectoryEdge): string {
  const position = edge.source.getLineAndCharacterOfPosition(edge.node.getStart(edge.source));
  return `${edge.file}:${position.line + 1} imports ${edge.specifier}`;
}

function checkIntraLayerCycles(
  repoRoot: string,
  sources: ReadonlyMap<string, SourceFile>,
  references: ReadonlyMap<SourceFile, ModuleReferences>,
  allowances: Readonly<Record<string, string>>,
  violations: StateBoundaryViolation[],
): void {
  const directories = new Set<string>();
  for (const file of sources.keys()) {
    for (const root of INTRA_LAYER_ROOTS) {
      const segments = file.startsWith(`${root}/`) ? file.slice(root.length + 1).split('/') : [];
      if (segments.length > 1) directories.add(`${root}/${segments[0]}`);
    }
  }

  const edges = new Map<string, DirectoryEdge>();
  for (const [file, source] of [...sources].sort(([left], [right]) => left.localeCompare(right))) {
    const from = layerDirectoryOf(file, directories);
    if (!from) continue;
    for (const { node, specifier } of references.get(source)!.resolved) {
      if (!specifier.startsWith('.')) continue;
      const to = layerDirectoryOf(relPath(repoRoot, resolve(dirname(source.fileName), specifier)), directories);
      if (!to || to === from || layerOf(to) !== layerOf(from)) continue;
      const key = `${from} -> ${to}`;
      if (!edges.has(key)) edges.set(key, { node, source, file, specifier });
    }
  }

  const reported = new Set<string>();
  for (const [key, forward] of edges) {
    const [from, to] = key.split(' -> ');
    if (from > to) continue;
    const backward = edges.get(`${to} -> ${from}`);
    if (!backward) continue;
    const pair = `${from} <-> ${to}`;
    reported.add(pair);
    if (allowances[pair]) continue;
    violations.push(nodeViolation(
      repoRoot,
      forward.source,
      forward.node,
      'INTRA_LAYER_CYCLE',
      `intra-layer directory cycle ${pair}: ${edgeLocation(forward)}; ${edgeLocation(backward)}`,
    ));
  }
  for (const pair of Object.keys(allowances).sort()) {
    // An allowance only goes stale against a tree that contains both directories.
    if (reported.has(pair) || !pair.split(' <-> ').every((directory) => directories.has(directory))) continue;
    violations.push(violation(
      'INTRA_LAYER_CYCLE_ALLOWANCE_STALE',
      pair.split(' <-> ')[0],
      `intra-layer cycle allowance ${pair} no longer matches a cycle; remove it`,
    ));
  }
}

function bindingNames(name: BindingName): string[] {
  if (isIdentifier(name)) return [name.text];
  if (!isObjectBindingPattern(name) && !isArrayBindingPattern(name)) return [];
  return name.elements.flatMap((element) =>
    element.name ? bindingNames(element.name) : []);
}

function declarationNames(node: Node): string[] {
  if (isVariableDeclaration(node)) return bindingNames(node.name);
  if (
    isFunctionDeclaration(node) ||
    isClassDeclaration(node) ||
    isInterfaceDeclaration(node) ||
    isTypeAliasDeclaration(node) ||
    isEnumDeclaration(node)
  ) {
    return node.name ? [node.name.text] : [];
  }
  if (isMethodDeclaration(node) && node.name) {
    return isIdentifier(node.name) ? [node.name.text] : [node.name.getText()];
  }
  return [];
}

function checkCanonicalDeclarations(
  repoRoot: string,
  sources: ReadonlyMap<string, SourceFile>,
  violations: StateBoundaryViolation[],
): void {
  const ownerCounts = new Map<string, number>();
  for (const [file, source] of sources) {
    visit(source, (node) => {
      for (const name of declarationNames(node)) {
        const owner = CANONICAL_SYMBOL_OWNERS[name];
        if (owner) {
          if (file === owner) {
            ownerCounts.set(name, (ownerCounts.get(name) ?? 0) + 1);
          } else {
            violations.push(nodeViolation(
              repoRoot,
              source,
              node,
              'CANONICAL_SYMBOL_OWNER',
              `${name} may only be declared by ${owner}; found a competing declaration`,
            ));
          }
          continue;
        }
        if (file.startsWith('src/cli/') && CLI_AUTHORITY_NAME.test(name)) {
          violations.push(nodeViolation(
            repoRoot,
            source,
            node,
            'CLI_AUTHORITY_REDECLARATION',
            `CLI adapter declaration ${name} appears to reimplement workflow, capability, or artifact authority`,
          ));
        }
      }
    });
  }

  for (const [name, owner] of Object.entries(CANONICAL_SYMBOL_OWNERS)) {
    const count = ownerCounts.get(name) ?? 0;
    if (count !== 1) {
      violations.push(violation(
        'CANONICAL_SYMBOL_MISSING',
        owner,
        `${owner} must declare canonical symbol ${name} exactly once; found ${count}`,
      ));
    }
  }
}

function checkCapabilityScript(
  repoRoot: string,
  source: SourceFile | undefined,
  violations: StateBoundaryViolation[],
): void {
  if (!source) return;
  const imported = new Set<string>();
  for (const statement of source.statements) {
    if (!isImportDeclaration(statement) || !isStringLiteralLikeNode(statement.moduleSpecifier)) continue;
    if (statement.moduleSpecifier.text !== '../src/core/capabilities/registry') continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings && isNamespaceImport(bindings)) {
      for (const name of REQUIRED_CAPABILITY_IMPORTS) imported.add(name);
    } else if (bindings && isNamedImports(bindings)) {
      for (const element of bindings.elements) imported.add(element.propertyName?.text ?? element.name.text);
    }
  }
  const missing = [...REQUIRED_CAPABILITY_IMPORTS].filter((name) => !imported.has(name)).sort();
  if (missing.length > 0) {
    violations.push(violation(
      'CAPABILITY_HELPER_NOT_CANONICAL',
      CAPABILITY_SCRIPT,
      `standalone helper source must import canonical registry operations from ${CAPABILITY_SOURCE}; missing ${missing.join(', ')}`,
    ));
  }
}

function checkStateSnapshotAdapter(
  repoRoot: string,
  source: SourceFile | undefined,
  violations: StateBoundaryViolation[],
): void {
  if (!source) return;
  visit(source, (node) => {
    const specifier = importSpecifier(node);
    if (specifier && (forbiddenCoreModule(specifier) || SNAPSHOT_FORBIDDEN_IMPORT.test(specifier))) {
      violations.push(nodeViolation(
        repoRoot,
        source,
        node,
        'STATE_SNAPSHOT_AUTHORITY',
        `state-snapshot adapter cannot import parser, Git, lock, cache, or host-I/O authority: ${specifier}`,
      ));
    }
    if (isRegularExpressionLiteral(node)) {
      violations.push(nodeViolation(
        repoRoot,
        source,
        node,
        'STATE_SNAPSHOT_AUTHORITY',
        'state-snapshot adapter cannot own regular-expression artifact parsing',
      ));
    }
    if (isCallExpression(node)) {
      const name = callName(node.expression);
      if (name && (['match', 'exec', 'test'].includes(name.split('.').at(-1) ?? '') || SNAPSHOT_AUTHORITY_NAME.test(name))) {
        violations.push(nodeViolation(
          repoRoot,
          source,
          node,
          'STATE_SNAPSHOT_AUTHORITY',
          `state-snapshot adapter cannot own parser, Git, lock, or cache behavior: ${name}`,
        ));
      }
    }
    if (isNewExpression(node) && callName(node.expression) === 'RegExp') {
      violations.push(nodeViolation(
        repoRoot,
        source,
        node,
        'STATE_SNAPSHOT_AUTHORITY',
        'state-snapshot adapter cannot construct artifact parsers',
      ));
    }
    for (const name of declarationNames(node)) {
      if (SNAPSHOT_AUTHORITY_NAME.test(name)) {
        violations.push(nodeViolation(
          repoRoot,
          source,
          node,
          'STATE_SNAPSHOT_AUTHORITY',
          `state-snapshot adapter cannot declare parser, Git, lock, or cache authority: ${name}`,
        ));
      }
    }
  });
}

function checkGeneratedCapabilityProjection(
  repoRoot: string,
  violations: StateBoundaryViolation[],
): void {
  const sourcePath = resolve(repoRoot, CAPABILITY_SOURCE);
  const projectionPath = resolve(repoRoot, CAPABILITY_PROJECTION);
  for (const [file, absolutePath] of [
    [CAPABILITY_SOURCE, sourcePath],
    [CAPABILITY_PROJECTION, projectionPath],
  ] as const) {
    if (!existsSync(absolutePath) || !lstatSync(absolutePath).isFile()) {
      violations.push(violation(
        'REQUIRED_PATH_MISSING',
        file,
        `required capability projection path is missing or not a file: ${file}`,
      ));
      return;
    }
  }

  const sourceHash = createHash('sha256').update(readFileSync(sourcePath)).digest('hex');
  const projection = readFileSync(projectionPath, 'utf8');
  const markers = [...projection.matchAll(/^\/\/ @generated-from (\S+) sha256:([0-9a-f]{64})$/gm)];
  if (markers.length !== 1) {
    violations.push(violation(
      'CAPABILITY_PROJECTION_MARKER',
      CAPABILITY_PROJECTION,
      `generated capability helper must contain exactly one @generated-from marker; found ${markers.length}`,
    ));
  } else {
    const [, markerSource, markerHash] = markers[0];
    if (markerSource !== CAPABILITY_SOURCE) {
      violations.push(violation(
        'CAPABILITY_PROJECTION_SOURCE',
        CAPABILITY_PROJECTION,
        `generated capability helper points to ${markerSource}; expected ${CAPABILITY_SOURCE}`,
      ));
    }
    if (markerHash !== sourceHash) {
      violations.push(violation(
        'CAPABILITY_PROJECTION_HASH',
        CAPABILITY_PROJECTION,
        `generated capability helper hash ${markerHash} does not match canonical source sha256:${sourceHash}`,
      ));
    }
  }

  // This arbitrary-root checker treats the target as data and never invokes a
  // target-owned script or bundler macro. Canonical byte-for-byte regeneration
  // remains owned by the separately wired, trusted-root `check:helpers` gate.
  if ((lstatSync(projectionPath).mode & 0o111) === 0) {
    violations.push(violation(
      'HELPER_PROJECTION_MODE',
      CAPABILITY_PROJECTION,
      'generated capability helper must be executable (mode 100755)',
    ));
  }
}

/**
 * Enforces the BossCommandSend.tla single-step atomicity assumptions directly in AST:
 * 1) `runOperatorWrite` (`write-run.ts`) holds `withAuditLock` callbacks synchronously with zero `await`/`yield`.
 * 2) `advisorBossCommandWriteRoute` (`advisor-seat-route.ts`) computes `earlierSends` + `advisorBossCooldownSeconds`
 *    synchronously at the start of `execute` before any `await`.
 */
function checkBossCommandAtomicity(
  repoRoot: string,
  writeRunSource: SourceFile | undefined,
  advisorRouteSource: SourceFile | undefined,
  violations: StateBoundaryViolation[],
): void {
  if (writeRunSource) {
    let lockCalls = 0;
    visit(writeRunSource, (node) => {
      if (!isCallExpression(node) || callName(node.expression) !== 'withAuditLock') return;
      lockCalls += 1;
      const callback = node.arguments[1];
      if (!callback) return;
      visit(callback, (inner) => {
        if (isAwaitExpression(inner) || isYieldExpression(inner)) {
          violations.push(nodeViolation(
            repoRoot,
            writeRunSource,
            inner,
            'BOSS_COMMAND_AWAIT_UNDER_LOCK',
            'withAuditLock critical section in write-run.ts must stay synchronous (BossCommandSend.tla Admit/Record invariant)',
          ));
        }
      });
    });
    if (lockCalls < 2) {
      violations.push(violation(
        'BOSS_COMMAND_LOCK_MISSING',
        BOSS_WRITE_RUN_SOURCE,
        'runOperatorWrite must guard both intent admission and result recording through withAuditLock',
      ));
    }
  }

  if (advisorRouteSource) {
    let checkedExecute = false;
    visit(advisorRouteSource, (node) => {
      if (!isFunctionDeclaration(node) || node.name?.text !== 'advisorBossCommandWriteRoute') return;
      visit(node, (prop) => {
        if (!isPropertyAssignment(prop) || !isIdentifier(prop.name) || prop.name.text !== 'execute') return;
        checkedExecute = true;
        let cooldownPos = -1;
        visit(prop.initializer, (inner) => {
          if (isCallExpression(inner) && callName(inner.expression) === 'advisorBossCooldownSeconds') {
            cooldownPos = inner.getStart(advisorRouteSource);
          }
        });
        if (cooldownPos < 0) {
          violations.push(nodeViolation(
            repoRoot,
            advisorRouteSource,
            prop,
            'BOSS_COMMAND_COOLDOWN_MISSING',
            'advisorBossCommandWriteRoute execute must evaluate advisorBossCooldownSeconds synchronously under the target lock',
          ));
          return;
        }
        visit(prop.initializer, (inner) => {
          // Nested callbacks passed to input.admit(...) run after cooldown evaluation; check only outer execute statements before cooldownPos.
          if ((isAwaitExpression(inner) || isYieldExpression(inner)) && inner.getStart(advisorRouteSource) < cooldownPos) {
            violations.push(nodeViolation(
              repoRoot,
              advisorRouteSource,
              inner,
              'BOSS_COMMAND_AWAIT_UNDER_LOCK',
              'advisorBossCommandWriteRoute must not await before advisorBossCooldownSeconds completes (BossCommandSend.tla Admit invariant)',
            ));
          }
        });
      });
    });
    if (!checkedExecute) {
      violations.push(violation(
        'BOSS_COMMAND_COOLDOWN_MISSING',
        BOSS_ADVISOR_ROUTE_SOURCE,
        'advisorBossCommandWriteRoute execute handler was not found',
      ));
    }
  }
}

function isTierSource(file: string): boolean {
  return !file.endsWith('.d.ts') && !/\.test\.tsx?$/.test(file);
}

interface TierEdge {
  readonly source: SourceFile;
  readonly node: Node;
  readonly specifier: string;
  readonly from: string;
  readonly to: string;
}

function tierEdges(
  repoRoot: string,
  files: ReadonlySet<string>,
  sources: ReadonlyMap<string, SourceFile>,
  references: ReadonlyMap<SourceFile, ModuleReferences>,
): TierEdge[] {
  const edges: TierEdge[] = [];
  for (const from of [...files].sort()) {
    const source = sources.get(from);
    if (!source) continue;
    for (const { node, specifier } of references.get(source)!.resolved) {
      if (!specifier.startsWith('.')) continue;
      const base = relPath(repoRoot, resolve(dirname(source.fileName), specifier)).replace(/\.js$/, '');
      const to = [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`].find((candidate) => files.has(candidate));
      if (to && to !== from) edges.push({ source, node, specifier, from, to });
    }
  }
  return edges;
}

type TierOwner =
  | { readonly kind: 'owned'; readonly nodeId: string; readonly capabilityId: string; readonly candidates: readonly string[] }
  | { readonly kind: 'unowned' }
  | { readonly kind: 'ambiguous'; readonly candidates: readonly string[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The capability resolver keeps only the owning capability. The tier rule
 * also needs the matched node (`stableId`), because a component can carry its
 * own tier. Both come from one package-local `archctx resolve` batch.
 */
function resolveTierOwners(repoRoot: string, paths: readonly string[]): Map<string, TierOwner> {
  const dir = mkdtempSync(join(tmpdir(), 'repo-harness-tier-resolve-'));
  try {
    const listPath = join(dir, 'paths.txt');
    writeFileSync(listPath, `${paths.join('\n')}\n`, { mode: 0o600 });
    // Exit 2 means at least one ambiguous path; the envelope still carries every result.
    const { value } = runPackageLocalArchctxJson(repoRoot, ARCHCTX_REQUIRED_VERSION, ['resolve', '--paths-from', listPath, '--json'], {}, ARCHCTX_RESOLVE_TIMEOUT_MS, true);
    if (!isRecord(value) || value.ok !== true) {
      const error = isRecord(value) && isRecord(value.error) ? `${String(value.error.code)}: ${String(value.error.message)}` : 'invalid envelope';
      throw new Error(`archctx resolve rejected the model: ${error}`);
    }
    const results = isRecord(value.data) ? value.data.results : undefined;
    if (!Array.isArray(results) || results.length !== paths.length) throw new Error('archctx resolve returned a result count that does not match the request');
    return new Map(results.map((result: unknown, index): [string, TierOwner] => {
      const path = paths[index]!;
      if (!isRecord(result) || result.path !== path || typeof result.ambiguous !== 'boolean'
        || (result.candidates !== undefined && (!Array.isArray(result.candidates) || result.candidates.some((entry) => typeof entry !== 'string')))) {
        throw new Error(`archctx resolve returned an invalid result for ${path}`);
      }
      const candidates = (result.candidates ?? []) as string[];
      const capabilityId = result.owningCapabilityId;
      if (capabilityId === null || capabilityId === undefined) {
        return [path, result.ambiguous ? { kind: 'ambiguous', candidates } : { kind: 'unowned' }];
      }
      // An ambiguous result between components of one capability names no matched node.
      const nodeId = result.ambiguous ? capabilityId : result.stableId;
      if (typeof capabilityId !== 'string' || typeof nodeId !== 'string') throw new Error(`archctx resolve returned an invalid owner for ${path}`);
      return [path, { kind: 'owned', nodeId, capabilityId, candidates }];
    }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

interface NodeTier {
  readonly tier: string;
  readonly contract: string | null;
}

/** Tiers come only from `extensions.harnessTier` and `extensions.harnessContract` in the model. */
function readNodeTiers(repoRoot: string, violations: StateBoundaryViolation[]): Map<string, NodeTier> {
  const { model } = readArchitectureNativeContext(repoRoot, { kind: 'worktree' });
  const tiers = new Map<string, NodeTier>();
  for (const node of model.nodes) {
    const id = String(node.id);
    const file = model.sourcePaths.nodes[id] ?? `.archcontext/model/nodes/${id}.yaml`;
    const extensions = isRecord(node.extensions) ? node.extensions : {};
    const tier = extensions.harnessTier;
    if (tier === undefined) {
      if (node.kind === 'capability') violations.push(violation('HARNESS_TIER_MISSING', file, `${id} has no extensions.harnessTier (core, plugin or composition)`));
      continue;
    }
    if (typeof tier !== 'string' || !HARNESS_TIERS.has(tier)) {
      violations.push(violation('HARNESS_TIER_INVALID', file, `${id} has an unknown extensions.harnessTier: ${JSON.stringify(tier)}`));
      continue;
    }
    const contract = extensions.harnessContract;
    if (tier === 'plugin' && (typeof contract !== 'string' || !HARNESS_CONTRACTS.has(contract))) {
      violations.push(violation('HARNESS_CONTRACT_INVALID', file, `plugin ${id} needs extensions.harnessContract (Host, Event, Review, Surface or Check); found ${JSON.stringify(contract ?? null)}`));
      continue;
    }
    tiers.set(id, { tier, contract: tier === 'plugin' ? contract as string : null });
  }
  return tiers;
}

/**
 * Core files may import only core files. The tier of a file is the tier of
 * the node that ArchContext matched, else the tier of its owning capability.
 * Plugins and the composition root may import core.
 */
function checkCoreTierImports(
  repoRoot: string,
  files: ReadonlySet<string>,
  sources: ReadonlyMap<string, SourceFile>,
  references: ReadonlyMap<SourceFile, ModuleReferences>,
  violations: StateBoundaryViolation[],
): void {
  const edges = tierEdges(repoRoot, files, sources, references);
  const endpoints = [...new Set(edges.flatMap((edge) => [edge.from, edge.to]))].sort();
  if (endpoints.length === 0) return;
  let owners: Map<string, TierOwner>;
  let tiers: Map<string, NodeTier>;
  try {
    tiers = readNodeTiers(repoRoot, violations);
    owners = resolveTierOwners(repoRoot, endpoints);
  } catch (error) {
    violations.push(violation(
      'HARNESS_TIER_AUTHORITY_UNAVAILABLE',
      '.archcontext/model/nodes',
      `core/plugin tiers need the ArchContext model: ${error instanceof Error ? error.message : String(error)}${existsSync(join(repoRoot, 'node_modules')) ? '' : '; node_modules is missing, run `bun install` first'}`,
    ));
    return;
  }

  const fileTier = new Map<string, NodeTier & { readonly nodeId: string; readonly capabilityId: string }>();
  for (const path of endpoints) {
    const owner = owners.get(path)!;
    if (owner.kind === 'unowned') {
      violations.push(violation('HARNESS_TIER_OWNER_MISSING', path, 'no ArchContext node owns this file, so its core/plugin tier is unknown'));
    } else if (owner.kind === 'ambiguous' || owner.candidates.some((candidate) => tiers.has(candidate) && candidate !== owner.capabilityId)) {
      violations.push(violation('HARNESS_TIER_OWNER_AMBIGUOUS', path, `ambiguous ArchContext owner, so its core/plugin tier is unknown: ${owner.candidates.join(', ')}`));
    } else {
      // A missing or invalid tier is already reported on its node.
      const tier = tiers.get(owner.nodeId) ?? tiers.get(owner.capabilityId);
      if (tier) fileTier.set(path, { ...tier, nodeId: owner.nodeId, capabilityId: owner.capabilityId });
    }
  }

  for (const edge of edges) {
    if (fileTier.get(edge.from)?.tier !== 'core') continue;
    const target = fileTier.get(edge.to);
    if (!target || target.tier === 'core') continue;
    const owner = target.nodeId === target.capabilityId ? target.capabilityId : `${target.nodeId} in ${target.capabilityId}`;
    violations.push(nodeViolation(
      repoRoot,
      edge.source,
      edge.node,
      target.tier === 'plugin' ? 'CORE_IMPORTS_PLUGIN' : 'CORE_IMPORTS_COMPOSITION',
      target.tier === 'plugin'
        ? `core imports ${edge.to} (plugin ${owner}) through ${edge.specifier}; depend on the core ${target.contract} contract, or move or re-own the code`
        : `core imports the composition root ${edge.to} (${owner}) through ${edge.specifier}; only the composition root may import plugins`,
    ));
  }
}

async function parseSources(
  repoRoot: string,
  relativeFiles: readonly string[],
): Promise<ParsedSources> {
  const configPath = resolve(repoRoot, 'tsconfig.json');
  if (!existsSync(configPath)) {
    return {
      sources: new Map(),
      references: new Map(),
      violations: [violation(
        'TYPESCRIPT_CONFIG_MISSING',
        'tsconfig.json',
        'TypeScript AST boundary analysis requires the repository tsconfig.json',
      )],
    };
  }

  const api = new API();
  let snapshot: Snapshot | undefined;
  try {
    const absoluteFiles = relativeFiles.map((file) => resolve(repoRoot, file));
    // tsconfig.json covers src/**/*.ts; scripts/ and non-.ts sources (.tsx, .mts, .cts, .js, .jsx, .mjs, .cjs) get default projects.
    const extraOpenFiles = absoluteFiles.filter((file) => !relPath(repoRoot, file).startsWith('src/') || !/\.ts$/.test(file));
    snapshot = await api.updateSnapshot({
      openProjects: [configPath],
      openFiles: extraOpenFiles,
    });
    const configuredProject = snapshot.getProjects().find(
      (project) => resolve(project.configFileName) === configPath,
    );
    if (!configuredProject) {
      throw new Error(`TypeScript did not load configured project ${configPath}`);
    }

    const projectsByFile = new Map<string, Project>();
    for (const file of absoluteFiles) projectsByFile.set(file, configuredProject);
    const rootFiles = new Set(configuredProject.rootFiles.map((file) => resolve(file)));
    for (const extraFile of extraOpenFiles) {
      if (rootFiles.has(extraFile)) continue;
      const defaultProject = await snapshot.getDefaultProjectForFile(extraFile);
      if (!defaultProject) throw new Error(`TypeScript did not assign a project to ${relPath(repoRoot, extraFile)}`);
      projectsByFile.set(extraFile, defaultProject);
    }

    const violations: StateBoundaryViolation[] = [];
    const projectFiles = new Map<Project, Set<string>>();
    for (const [file, project] of projectsByFile) {
      const files = projectFiles.get(project) ?? new Set<string>();
      files.add(file);
      projectFiles.set(project, files);
    }
    for (const [project, checkedFiles] of projectFiles) {
      const diagnostics = await project.program.getSyntacticDiagnostics();
      for (const diagnostic of diagnostics) {
        if (!diagnostic.fileName || !checkedFiles.has(resolve(diagnostic.fileName))) continue;
        const file = relPath(repoRoot, diagnostic.fileName);
        const source = await project.program.getSourceFile(diagnostic.fileName);
        const position = source
          ? source.getLineAndCharacterOfPosition(Math.max(0, diagnostic.pos))
          : { line: 0, character: 0 };
        violations.push(violation(
          'TYPESCRIPT_SYNTAX_ERROR',
          file,
          `TypeScript AST parse failed (TS${diagnostic.code}): ${diagnostic.text}`,
          position.line + 1,
          position.character + 1,
        ));
      }
    }

    const sourceEntries = await Promise.all([...projectsByFile].map(async ([absoluteFile, project]) => {
      const source = await project.program.getSourceFile(absoluteFile);
      if (!source) {
        violations.push(violation(
          'TYPESCRIPT_SOURCE_UNAVAILABLE',
          relPath(repoRoot, absoluteFile),
          'TypeScript AST service did not return the requested source file',
        ));
        return null;
      }
      return [relPath(repoRoot, absoluteFile), source] as const;
    }));
    const sources = new Map(sourceEntries.filter((entry) => entry !== null));
    const references = new Map(await Promise.all([...sources.values()].map(async source =>
      [source, await moduleReferences(source, projectsByFile.get(resolve(source.fileName))!.checker)] as const)));
    return {
      sources,
      references,
      violations,
    };
  } finally {
    if (snapshot) await snapshot.dispose();
    await api.close();
  }
}

function sortedViolations(violations: readonly StateBoundaryViolation[]): StateBoundaryViolation[] {
  return [...violations].sort((left, right) =>
    left.file.localeCompare(right.file) ||
    left.line - right.line ||
    left.column - right.column ||
    left.code.localeCompare(right.code) ||
    left.message.localeCompare(right.message));
}

export async function checkStateBoundaries(
  repoInput = '.',
  intraLayerCycleAllowances = INTRA_LAYER_CYCLE_ALLOWANCES,
): Promise<StateBoundaryCheckResult> {
  const repoRoot = resolve(repoInput);
  const violations: StateBoundaryViolation[] = [];
  try {
    const coreFiles = CORE_ROOTS.flatMap((root) => collectTypeScriptFiles(repoRoot, root, violations));
    const cliFiles = collectTypeScriptFiles(repoRoot, 'src/cli', violations);
    const effectsFiles = collectTypeScriptFiles(repoRoot, 'src/effects', violations);
    const requiredFiles = [CAPABILITY_SCRIPT, STATE_SNAPSHOT_ADAPTER];
    for (const file of requiredFiles) {
      const absolutePath = resolve(repoRoot, file);
      if (!existsSync(absolutePath) || !lstatSync(absolutePath).isFile()) {
        violations.push(violation('REQUIRED_PATH_MISSING', file, `required architecture file is missing: ${file}`));
      }
    }
    for (const retiredPath of RETIRED_ADAPTER_PATHS) {
      if (existsSync(resolve(repoRoot, retiredPath))) {
        violations.push(violation(
          'RETIRED_ADAPTER_PATH',
          retiredPath,
          `retired path ${retiredPath} is forbidden`,
        ));
      }
    }

    const sourceFiles = [...new Set([
      ...coreFiles,
      ...cliFiles,
      ...effectsFiles,
      resolve(repoRoot, CAPABILITY_SCRIPT),
    ].filter((file) => existsSync(file)))].map((file) => relPath(repoRoot, file));
    // The layer roots above already report their own path problems.
    const tierScanViolations: StateBoundaryViolation[] = [];
    const tierFiles = new Set(TIER_ROOTS.flatMap((root) => collectTypeScriptFiles(repoRoot, root, tierScanViolations))
      .map((file) => relPath(repoRoot, file)).filter(isTierSource));
    violations.push(...tierScanViolations.filter((item) =>
      !INTRA_LAYER_ROOTS.some((root) => item.file === root || item.file.startsWith(`${root}/`))));
    const hostCliScanViolations: StateBoundaryViolation[] = [];
    const hostCliFiles = [
      ...collectSourceFiles(repoRoot, 'src/cli', isHostCliSourceFile, hostCliScanViolations),
      ...collectSourceFiles(repoRoot, 'src/effects', isHostCliSourceFile, hostCliScanViolations),
    ].map((file) => relPath(repoRoot, file));
    const parsed = await parseSources(repoRoot, [...new Set([...sourceFiles, ...tierFiles, ...hostCliFiles])]);
    violations.push(...parsed.violations);
    const layerSourceFiles = new Set(sourceFiles);
    const layerSources = new Map([...parsed.sources].filter(([file]) => layerSourceFiles.has(file)));

    const coreSet = new Set(coreFiles.map((file) => relPath(repoRoot, file)));
    for (const file of coreSet) {
      const source = parsed.sources.get(file);
      if (!source) continue;
      checkSrcScriptImports(repoRoot, source, parsed.references.get(source)!, violations);
      checkCoreDependencies(repoRoot, source, parsed.references.get(source)!, violations);
    }
    const effectsSet = new Set(effectsFiles.map((file) => relPath(repoRoot, file)));
    for (const file of effectsSet) {
      const source = parsed.sources.get(file);
      if (!source) continue;
      checkSrcScriptImports(repoRoot, source, parsed.references.get(source)!, violations);
      checkEffectDependencies(repoRoot, source, parsed.references.get(source)!, violations);
    }
    const cliSet = new Set(cliFiles.map((file) => relPath(repoRoot, file)));
    for (const file of cliSet) {
      const source = parsed.sources.get(file);
      if (source) checkSrcScriptImports(repoRoot, source, parsed.references.get(source)!, violations);
    }
    checkHostCliDirectSpawns(repoRoot, hostCliFiles, parsed.sources, violations);
    checkIntraLayerCycles(repoRoot, layerSources, parsed.references, intraLayerCycleAllowances, violations);
    checkCanonicalDeclarations(repoRoot, layerSources, violations);
    checkCoreTierImports(repoRoot, tierFiles, parsed.sources, parsed.references, violations);
    checkCapabilityScript(repoRoot, parsed.sources.get(CAPABILITY_SCRIPT), violations);
    checkStateSnapshotAdapter(repoRoot, parsed.sources.get(STATE_SNAPSHOT_ADAPTER), violations);
    checkGeneratedCapabilityProjection(repoRoot, violations);
    checkBossCommandAtomicity(
      repoRoot,
      parsed.sources.get(BOSS_WRITE_RUN_SOURCE),
      parsed.sources.get(BOSS_ADVISOR_ROUTE_SOURCE),
      violations,
    );

    const sorted = sortedViolations(violations);
    return { ok: sorted.length === 0, filesChecked: parsed.sources.size, violations: sorted };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const sorted = sortedViolations([
      ...violations,
      violation('BOUNDARY_CHECKER_FAILURE', '(checker)', `state boundary analysis failed closed: ${message}`),
    ]);
    return { ok: false, filesChecked: 0, violations: sorted };
  }
}

function usage(): never {
  process.stderr.write('Usage: bun scripts/check-state-boundaries.ts [--repo <path>]\n');
  process.exit(2);
}

function parseRepoArg(argv: readonly string[]): string {
  if (argv.length === 0) return '.';
  if (argv.length === 2 && argv[0] === '--repo' && argv[1]) return argv[1];
  return usage();
}

if (import.meta.main) {
  const result = await checkStateBoundaries(parseRepoArg(process.argv.slice(2)));
  if (result.ok) {
    process.stdout.write(
      `[state-boundaries] OK: ${result.filesChecked} TypeScript files checked; canonical helper projection verified\n`,
    );
  } else {
    for (const item of result.violations) {
      process.stderr.write(
        `[state-boundaries] ${item.code} ${item.file}:${item.line}:${item.column} ${item.message}\n`,
      );
    }
    process.stderr.write(`[state-boundaries] failed: ${result.violations.length} violation(s)\n`);
    process.exitCode = 1;
  }
}
